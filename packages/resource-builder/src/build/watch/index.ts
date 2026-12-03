/**
 * Watch mode: rebuild the local addons whose sources change.
 *
 * The watcher is a thin layer over {@link buildProject}: it resolves the
 * project once, validates which addons it can watch, runs one immediate
 * rebuild and then arms one recursive `fs.watch` per target directory. Every
 * change burst goes through the coalescer (Task 3), which debounces it and
 * keeps rebuilds serial, so a save during a build becomes exactly one
 * follow-up.
 *
 * A rebuild always runs the filtered, partial build shape: `noBrowser` keeps
 * an already-built UI, `keepRedscripts` skips the stage without claiming,
 * writing or dropping its output, and `writeProjectFiles: false` leaves
 * `server.toml` and `.addons.json` exactly as the last full build wrote them.
 * Watch therefore never changes the resource set, only the resource contents.
 *
 * Only local addons can be watched: an npm or release addon has no source
 * directory in the project. With an explicit filter such a target is refused
 * (`build.watch-target`); without one it is simply not watched. A selection
 * that leaves no local target at all is refused with the same code.
 */
import { existsSync, realpathSync, watch, type FSWatcher } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ResolvedAddon } from '../../addons/types.js';
import { BuilderError } from '../../errors.js';
import type { ProgressReporter } from '../../progress.js';
import { resolveProject } from '../../project.js';
import { buildProject } from '../index.js';
import { normalizeFilter, selectAddons } from '../filter.js';
import { createCoalescer } from './coalesce.js';
import { isIgnoredWatchPath } from './ignore.js';

/** Name of the project's server configuration file, relative to the root. */
const SERVERTOML_FILENAME = 'server.toml';

/** Quiet period a burst of changes gets before it becomes one rebuild. */
const DEFAULT_DEBOUNCE_MS = 150;

/** Settings for {@link watchProject}. */
export interface WatchOptions {
  /** Watch only the named addons — one name or a comma-separated list. */
  filter?: string | string[];
  /** Optional reporter for resolution, per-addon stages and rebuild progress. */
  progress?: ProgressReporter;
  /** Forwarded to {@link buildProject} for the stages a rebuild runs. */
  verbose?: boolean;
  /** Quiet period in milliseconds before a burst becomes a rebuild. Default: 150. */
  debounceMs?: number;
  /** Called once the watchers are armed, with the watched resource names. */
  onWatching?(names: string[]): void;
  /** Called after each successful rebuild, with the resource names it rebuilt. */
  onRebuilt?(names: string[]): void;
  /** Receives a failed rebuild or a watcher error; watching continues. */
  onBuildError?(error: unknown): void;
}

/** A running watcher. */
export interface WatchHandle {
  /** Resolves once {@link close} has completed. */
  closed: Promise<void>;
  /** Stop watching and await the in-flight rebuild. Idempotent. */
  close(): Promise<void>;
}

/**
 * Watch the local addons of `root` and rebuild them on source changes.
 *
 * Start-up validates `server.toml`, resolves the project, applies the filter
 * and selects the targets before anything runs. The initial rebuild happens
 * before the watchers are armed; its failure is reported through
 * `onBuildError` and does not stop watch mode, because resolution already
 * proved the directories exist and the next save is a valid retry.
 *
 * The returned handle's `close()` is idempotent: the first call closes every
 * watcher, awaits the coalescer's in-flight rebuild and resolves `closed`.
 *
 * Errors: `serverToml.missing` for a project with no server.toml,
 * `build.unknown-filter` from {@link selectAddons}, and `build.watch-target`
 * when a filtered target is not local or no local target remains. A failure
 * while arming the watchers closes the ones already created before it is
 * rethrown.
 */
export async function watchProject(
  root: string,
  options: WatchOptions = {},
): Promise<WatchHandle> {
  const rootDir = resolve(root);
  requireServerToml(rootDir);

  const { config, addons, ordered } = await resolveProject(rootDir);
  const selected = selectAddons(addons, ordered, options.filter);
  const explicitFilter = normalizeFilter(options.filter).length > 0;
  const targets = selectWatchTargets(selected, explicitFilter);

  const rebuild = async (names: readonly string[]): Promise<void> => {
    const report = await buildProject(config.root, {
      filter: [...names],
      noBrowser: true,
      keepRedscripts: true,
      writeProjectFiles: false,
      progress: options.progress,
      verbose: options.verbose,
    });
    options.onRebuilt?.(report.addons.map((addon) => addon.name));
  };

  const coalescer = createCoalescer({
    debounceMs: options.debounceMs ?? DEFAULT_DEBOUNCE_MS,
    build: rebuild,
    onError: (error) => options.onBuildError?.(error),
  });

  try {
    await rebuild(targets.map((addon) => addon.name));
  } catch (error) {
    // Resolution already proved the directories exist; a failed first build is
    // a retryable project error, not a reason to refuse to watch.
    options.onBuildError?.(error);
  }

  const watchers: FSWatcher[] = [];
  try {
    for (const addon of targets) {
      const watcher = watch(addon.dir, { recursive: true }, (_event, filename) => {
        // A null/undefined (or, defensively, non-string) filename is an
        // unknown change under this target — it cannot be filtered, so it
        // counts as a change.
        if (typeof filename === 'string' && isIgnoredWatchPath(filename)) return;
        coalescer.add(addon.name);
      });
      // One watcher's error must not take the others down with it.
      watcher.on('error', (error) => options.onBuildError?.(error));
      watchers.push(watcher);
    }
    options.onWatching?.(targets.map((addon) => addon.name));
  } catch (error) {
    closeWatchers(watchers);
    await coalescer.stop();
    throw error;
  }

  let closing: Promise<void> | undefined;
  let resolveClosed: () => void = () => {};
  const closed = new Promise<void>((resolveClosedPromise) => {
    resolveClosed = resolveClosedPromise;
  });

  const close = (): Promise<void> => {
    if (closing !== undefined) return closing;
    closing = (async () => {
      try {
        closeWatchers(watchers);
        await coalescer.stop();
      } finally {
        resolveClosed();
      }
    })();
    return closing;
  };

  return { closed, close };
}

/**
 * Pick the addons watch mode can watch.
 *
 * With an explicit filter every selected addon must be local: naming an npm or
 * release addon is a request watch cannot honour, because there is no source
 * directory in the project to observe (`build.watch-target`). Without one,
 * non-local addons are simply dropped — the caller asked for the project, not
 * for an impossible target. A selection that leaves no target is refused with
 * the same code.
 *
 * Exported for the unit test only; `src/index.ts` does not re-export it.
 */
export function selectWatchTargets(
  selected: readonly ResolvedAddon[],
  explicitFilter: boolean,
): ResolvedAddon[] {
  const local = selected.filter((addon) => addon.source === 'local');

  if (explicitFilter) {
    const foreign = selected.filter((addon) => addon.source !== 'local');
    if (foreign.length > 0) {
      throw new BuilderError(
        'build.watch-target',
        `${listNames(foreign)} ${foreign.length === 1 ? 'is' : 'are'} not a local addon; ` +
          'watch mode can only watch addons whose sources live in the project',
      );
    }
  }

  if (local.length === 0) {
    throw new BuilderError(
      'build.watch-target',
      selected.length === 0
        ? 'the filter selects no addon, so there is nothing to watch'
        : 'the selection has no local addon to watch; watch mode cannot observe npm or release addons',
    );
  }

  return local;
}

/** Refuse a project watch cannot write a resource list for; same message as the build. */
function requireServerToml(root: string): void {
  const realRoot = realProjectRoot(root);
  if (existsSync(join(realRoot, SERVERTOML_FILENAME))) return;
  throw new BuilderError(
    'serverToml.missing',
    `missing \`${SERVERTOML_FILENAME}\` in \`${realRoot}\``,
  );
}

/**
 * Resolve symlinks in a project root, so a message names the same path a build
 * resolves. An unresolvable root (it does not exist yet) keeps the lexical
 * path; `existsSync` reports the missing file anyway.
 */
function realProjectRoot(root: string): string {
  const resolved = resolve(root);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/** Close every watcher; teardown must not fail because one was already closed. */
function closeWatchers(watchers: readonly FSWatcher[]): void {
  for (const watcher of watchers) watcher.close();
}

/** `` `a`, `b` ``, for a refusal message. */
function listNames(addons: readonly ResolvedAddon[]): string {
  return addons.map((addon) => `\`${addon.name}\``).join(', ');
}
