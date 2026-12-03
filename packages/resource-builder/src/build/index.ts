/**
 * The build pipeline (spec §9.3): resolve the project, materialize and build
 * every addon into the resources directory, then rewrite `server.toml` and
 * record the result in `.addons.json`.
 *
 * The stages run in the order the design fixes:
 *
 * 0. state check — npm dependencies and the locked release installations are
 *    resolved so a missing or unverifiable one fails early with a `cybermp
 *    install` hint;
 * 1. resolution — local, npm and release addons, ordered by `requires`; a
 *    `--filter` entry that names no resolved addon is refused
 *    (`build.unknown-filter`), and one that names a resolved-but-disabled addon
 *    is refused with the same code and a message that says it is disabled;
 * 2. cleanup — only the directories the ownership registry names are removed;
 *    with `--no-browser` a built `browser/` is moved aside first and restored
 *    after the build, so a server-only iteration keeps the UI;
 * 3. local builds — `source` addons are bundled with esbuild and their browser
 *    directory is produced (or skipped with `noBrowser`);
 * 4. materialization — every addon's `resource.toml` and referenced files are
 *    copied into the resources dir; a `source` addon's scripts and `browser/`
 *    come from the build, so materialization leaves them alone;
 * 5. builtins — the `hotreload` builtin is not implemented yet (no-op);
 * 6. redscripts — the core baseline is resolved, every addon's `.reds` are
 *    compiled into `final_redscripts` (or the configured output name) after the
 *    directory is claimed in the ownership registry, and a missing baseline, a
 *    disabled-but-present source, a foreign directory and a compile failure all
 *    fail the build with their own stable code; a stage that is skipped or
 *    disabled gives the directory back instead of leaving a stale copy, while
 *    `keepRedscripts` skips without claiming, writing or dropping anything;
 * 7. `server.toml` — the `resources` array is replaced with `final_redscripts`
 *    first (when that stage ran) followed by the ordered addons and then
 *    `addons.extraResources`; `writeProjectFiles: false` skips this stage and
 *    the next one;
 * 8. `.addons.json` — the resolved addons (name, version, source, requires)
 *    are written into the work directory.
 */
import { existsSync, readdirSync } from 'node:fs';
import { chmod, cp, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { assertRealmPackages } from '../addons/layout.js';
import {
  claimOwnedDir,
  cleanOwnedDirs,
  dropOwnedDir,
  materializeAddon,
  REGISTRY_FILENAME,
} from '../addons/materialize.js';
import type { ResolvedAddon } from '../addons/types.js';
import type { ProjectConfig } from '../config.js';
import { BuilderError } from '../errors.js';
import type { ProgressReporter } from '../progress.js';
import { resolveProject } from '../project.js';
import {
  buildRedscripts,
  collectRedscripts,
  type RedscriptSource,
} from '../redscripts/build.js';
import { type CompilerPlatform, resolveCompiler } from '../redscripts/compiler.js';
import { writeResourceList } from '../serverToml.js';
import { normalizeFilter, selectAddons } from './filter.js';
import { assertSourceManifestSupported, buildLocalAddon } from './local.js';

/** Name of the project's server configuration file, relative to the root. */
const SERVERTOML_FILENAME = 'server.toml';

/** Name of the build record written into the work directory. */
const ADDONS_JSON_FILENAME = '.addons.json';

/**
 * Core layout under `<workDir>/mp/<platform>/` (spec §9.4, §9.7): the compiled
 * baseline the addons compile against, and the core's own `.reds` sources that
 * `baseline: 'none'` compiles together with them.
 */
const CORE_BASELINE_PATH = ['data', 'cybermp_core', 'files', 'final.redscripts'];
const CORE_SOURCES_PATH = ['data', 'cybermp_core', 'files', 'src_scripts'];

/** The addon name the core's `.reds` sources are attributed to. */
const CORE_ADDON_NAME = 'core';

/** Flags accepted by `buildProject`. */
export interface BuildOptions {
  /** Build only the named addons — one name or a comma-separated list. */
  filter?: string | string[];
  /** Skip the browser (CEF) build of local addons; an existing `browser/` is kept. */
  noBrowser?: boolean;
  /** Skip the redscripts stage — no compile, no `final_redscripts` in the list. */
  noRedscripts?: boolean;
  /**
   * Skip the redscripts stage without claiming, writing or dropping anything:
   * a previous `final_redscripts` and its registry claim survive untouched.
   * `noRedscripts` wins over this flag for library callers.
   */
  keepRedscripts?: boolean;
  /**
   * `false` skips stages 7 (`server.toml`) and 8 (`.addons.json`), leaving both
   * files exactly as the last full build wrote them.
   */
  writeProjectFiles?: boolean;
  /** Optional reporter for resolution, per-addon stages, redscripts and server.toml. */
  progress?: ProgressReporter;
  /** Stream local addons' browser build command output to stderr. */
  verbose?: boolean;
}

/** What one build did, for the CLI to print and for callers to inspect. */
export interface BuildReport {
  /** Real path of the project root. */
  root: string;
  /**
   * Resource names in load order, exactly as written to `server.toml` — the
   * full resolved list even on a filtered build.
   */
  resources: string[];
  /** The addons this run built or materialized, in load order (a filtered build lists only the selected subset). */
  addons: ResolvedAddon[];
}

/**
 * Build `root` end to end (spec §9.3) and report what was written.
 *
 * Errors keep the stable `area.reason` codes of the modules they come from:
 * resolution and ordering failures, `materialize.*`, `build.*`, `serverToml.*`
 * and `redscripts.*` all surface unchanged, so a caller can match them the same
 * way it matches any other builder error.
 */
export async function buildProject(
  root: string,
  options: BuildOptions = {},
): Promise<BuildReport> {
  try {
    return await runBuildProject(root, options);
  } catch (error) {
    // A library embedder may hold a live line open; end it before the error is
    // printed. The CLI's own fail() is a no-op after this one.
    options.progress?.fail();
    throw error;
  }
}

/** The build itself; {@link buildProject} frames a failure for the reporter. */
async function runBuildProject(root: string, options: BuildOptions): Promise<BuildReport> {
  const progress = options.progress;
  progress?.stage('resolving project');
  const { config, addons, ordered } = await resolveProject(root);
  progress?.stage(`resolved ${ordered.length} addons`);

  // Resolve the requested subset before anything is deleted or written: an
  // unknown or disabled name is a bad invocation, not a build that quietly did
  // nothing (`selectAddons` reports `build.unknown-filter`).
  const selected = selectAddons(addons, ordered, options.filter);

  // Validate what this run will act on before anything is deleted or written:
  // a settings clash is a project error, not a broken tree to clean up after.
  validateProjectSettings(config, ordered, options);

  // A source manifest the build cannot honour — today a `shared_script`, which
  // no bundle produces — must fail before the cleanup stage, not after the
  // dangling line has been materialized. The realm layout is checked first:
  // a legacy single-package addon has no package to build into.
  for (const addon of selected) {
    if (addon.kind !== 'source') continue;
    assertRealmPackages(addon);
    await assertSourceManifestSupported(addon);
  }

  const registryPath = join(config.workDir, REGISTRY_FILENAME);

  // `--no-browser` skips the build of the browser directory, but the resources
  // dir is cleaned first and materialization never writes one for a source
  // addon. Move any built `browser/` aside before the cleanup and put it back
  // afterwards, so a server-only iteration keeps the UI the last full build
  // produced (resource.toml and a local cef_url still point at it).
  //
  // The move itself happens inside the `try`, with the same `finally` that
  // cleans up: a failure part-way through the phase (the second of two moves,
  // say) must put back the directories already moved, or the resources dir
  // stays missing a UI and the backup is orphaned in the work dir.
  const preserved: PreservedBrowsers | undefined =
    options.noBrowser === true
      ? { root: join(config.workDir, `.browser-preserve-${process.pid}`), entries: [] }
      : undefined;

  try {
    if (preserved !== undefined) await preserveBrowserDirs(selected, config, preserved);

    // Stage 2: remove only the directories the builder owns — and, on a filtered
    // build, only the ones it is about to rebuild, so a partial build never
    // deletes the output of an addon it left alone. An empty filter is no
    // filter, and `keepRedscripts` additionally preserves the generated name so
    // the skipped stage can leave the previous compile in place.
    //
    // With `keepRedscripts` and no filter, cleanup is limited to the selected
    // addons so the generated redscripts directory survives. The trade-off is
    // that a removed addon's stale directory is not cleaned here either; it is
    // left for a normal build, which cleans everything it owns.
    cleanOwnedDirs(
      registryPath,
      config.resourcesDir,
      normalizeFilter(options.filter).length === 0 && options.keepRedscripts !== true
        ? undefined
        : new Set(selected.map((addon) => addon.name)),
    );

    // Stages 3 and 4: materialize every selected addon, then build the source
    // ones. The materialized copy owns the directory (so a rebuild replaces it),
    // and the build writes the client/server/browser artifacts into it afterwards.
    const overrides = config.addons.overrides;
    const total = selected.length;
    for (const [index, addon] of selected.entries()) {
      const label = `[${index + 1}/${total}] ${addon.name}`;
      progress?.stage(`${label}: materialize`);
      await materializeAddon(addon, config.resourcesDir, registryPath, overrides[addon.name]);
      if (addon.kind === 'source') {
        await buildLocalAddon(addon, config.resourcesDir, config, {
          noBrowser: options.noBrowser,
          progress,
          verbose: options.verbose,
          label,
        });
      }
    }
  } finally {
    if (preserved !== undefined) await restoreBrowserDirs(preserved, config);
  }

  // Stage 5: builtins — the `hotreload` builtin is not implemented yet.
  // Stage 6: redscripts — compile every addon's `.reds` into the output resource.
  await buildFinalRedscripts(config, ordered, options, registryPath);

  // Stage 7: rewrite the `resources` array with the FULL ordered list, led by
  // `final_redscripts` when this run produced it. A filtered build rebuilds
  // only a subset; it must not drop the addons it left alone from the server's
  // load order. `writeProjectFiles: false` (watch) leaves the last full
  // build's file untouched — the computed list still goes into the report.
  const resources = plannedResources(config, ordered, options);
  if (options.writeProjectFiles !== false) {
    progress?.stage('writing server.toml');
    await writeServerToml(config.root, resources);
  }

  // Stage 8: record the resolved addons for reproducibility and diagnostics —
  // the whole ordered list, not just the subset this run rebuilt.
  if (options.writeProjectFiles !== false) await writeAddonsJson(config.workDir, ordered);

  progress?.done(`built ${selected.length} resource${selected.length === 1 ? '' : 's'}`);

  return { root: config.root, resources, addons: selected };
}

/**
 * True when this run builds the generated scripts rather than skipping them.
 *
 * The one place the decision is made: the stage, the `resources` list and
 * `checkProject` all ask this question, so a build and a check of the same
 * project can never disagree about whether the resource belongs in
 * `server.toml`. `keepRedscripts` is a skip like `noRedscripts`: the stage does
 * not run, so a `redscripts.output` clash is irrelevant to this build.
 */
export function redscriptsStageRuns(
  config: ProjectConfig,
  options: Pick<BuildOptions, 'noRedscripts' | 'keepRedscripts'> = {},
): boolean {
  if (options.noRedscripts === true || options.keepRedscripts === true) return false;
  return config.redscripts.enabled;
}

/**
 * The resource names a build writes to `server.toml`, in load order: the
 * generated scripts when the stage runs, then every addon, then
 * `addons.extraResources`.
 *
 * Both skip flags omit the generated name; `keepRedscripts` skips the stage
 * without dropping its output, so the previous compile stays on disk.
 *
 * Pure — no compile, no compiler resolution, no filesystem access — so
 * `checkProject` can compute the same list the build would write without
 * building anything.
 */
export function plannedResources(
  config: ProjectConfig,
  addons: ResolvedAddon[],
  options: Pick<BuildOptions, 'noRedscripts' | 'keepRedscripts'> = {},
): string[] {
  return [
    ...(redscriptsStageRuns(config, options) ? [config.redscripts.output] : []),
    ...addons.map((addon) => addon.name),
    ...config.addons.extraResources,
  ];
}

/**
 * Refuse settings a run cannot honour, before anything is written.
 *
 * The one check today is the generated resource's name: `redscripts.output`
 * may not be a name the project already uses as an addon or a hand-managed
 * resource, because the stage would write the compiled scripts over it
 * (`config.bad-value`).
 *
 * Shared by `buildProject` and `checkProject` so both report the same code and
 * message for the same project, and gated by {@link redscriptsStageRuns}: a run
 * that skips the stage — `--no-redscripts`, `redscripts.enabled: false` — never
 * acts on the name, so a project whose redscripts are broken must still build
 * with the stage switched off. The flag is the escape hatch, not a config
 * repair. `keepRedscripts` skips the stage without dropping its output, so a
 * clash is not checked either.
 *
 * Errors: `config.bad-value`.
 */
export function validateProjectSettings(
  config: ProjectConfig,
  addons: ResolvedAddon[],
  options: Pick<BuildOptions, 'noRedscripts' | 'keepRedscripts'> = {},
): void {
  if (!redscriptsStageRuns(config, options)) return;
  rejectOutputNameClash(config.redscripts.output, addons, config.addons.extraResources);
}

/**
 * Which baseline and source files the redscripts stage compiles (spec §9.4).
 *
 * `baseline` is absent only for `'none'`, where the core sources replace it.
 */
interface BaselinePlan {
  /** The `REDS` bundle to compile against, if there is one. */
  baseline?: string;
  /** Extra sources to compile: the core's own `.reds` for `'none'`. */
  sources: RedscriptSource[];
}

/**
 * Stage 6: build the `final_redscripts` resource.
 *
 * The generated directory is owned like any materialized addon: it is claimed
 * in the registry (`claimOwnedDir`, `redscripts.not-owned` for a directory the
 * builder did not create) before anything is written, so cleanup can find it
 * and a hand-written `resources/final_redscripts/` is never overwritten.
 *
 * Every run that does not produce the resource gives its claim back
 * (`dropOwnedDir`) — except a `keepRedscripts` run, which never touches the
 * registry and leaves the previous compile exactly as it was. The registry
 * records the owner, so a drop never deletes a
 * directory another stage owns — an addon copy that happens to carry the same
 * name survives. A skipped stage therefore never refuses the project: with
 * `--no-redscripts` (or `redscripts.enabled: false`) the name's clash with an
 * addon is irrelevant, because nothing is written under it. The clash is
 * refused up front by {@link validateProjectSettings}, which only runs when
 * this stage will write.
 *
 * `--no-redscripts` skips the stage outright, before the disabled check, so a
 * project that can only be built with the stage off is still buildable with
 * the flag. With `redscripts.enabled` false the stage runs only its check: a
 * project that ships `.reds` sources cannot be built while the compiler is
 * off, because the server would silently keep the core's cache and the
 * addons' scripts would never load (`redscripts.disabled-with-sources`).
 *
 * The compiler is resolved only when there is something to compile: with no
 * sources the baseline is copied as-is, and resolving a binary that is never
 * run would make an offline baseline-only build download one just to fail.
 *
 * The baseline is `'core'` (the platform's shipped cache), `'none'` (the core
 * `src_scripts` compiled together with the addons, no precompiled bundle) or a
 * path used as configured (a relative path resolves against the project root).
 * A missing baseline is `redscripts.baseline-missing`, with the `cybermp
 * download` hint when the missing file is the core one.
 *
 * Errors from the compile itself (`redscripts.collision`, `.compile-failed`,
 * `.output`, …) surface unchanged.
 */
async function buildFinalRedscripts(
  config: ProjectConfig,
  addons: ResolvedAddon[],
  options: BuildOptions,
  registryPath: string,
): Promise<void> {
  const settings = config.redscripts;
  const progress = options.progress;

  if (options.noRedscripts === true) {
    progress?.stage('redscripts: skipped');
    await dropOwnedDir(registryPath, config.resourcesDir, settings.output, 'redscripts');
    return;
  }

  // `keepRedscripts` is watch's skip: no collection, no compiler resolution, no
  // claim and no drop — the previous build's output and registry entry stay.
  // `noRedscripts` runs first, so the destructive flag still wins.
  if (options.keepRedscripts === true) {
    progress?.stage('redscripts: kept');
    return;
  }

  const sources = collectRedscripts(addons);
  progress?.stage(
    `redscripts: ${sources.length} ${sources.length === 1 ? 'source' : 'sources'}`,
  );

  if (!settings.enabled) {
    if (sources.length > 0) {
      throw new BuilderError(
        'redscripts.disabled-with-sources',
        `the project declares ${describeSources(sources)}, but \`redscripts.enabled\` is ` +
          'false in cybermp.config.json; set it to true, or remove the .reds sources from ' +
          'the addon manifests',
      );
    }
    await dropOwnedDir(registryPath, config.resourcesDir, settings.output, 'redscripts');
    return;
  }

  const outputDir = await claimOwnedDir(
    registryPath,
    config.resourcesDir,
    settings.output,
    'redscripts',
  );

  const platform = redscriptsPlatform(settings.platform, config.server.platforms);
  const plan = baselinePlan(config, platform);
  const compiled = [...plan.sources, ...sources];

  // No sources at all: the stage publishes the baseline. Resolving a compiler
  // for that would download one on a cold work dir and fail offline for a
  // binary that is never run, so it is only resolved when there is work.
  const compiler =
    compiled.length === 0
      ? undefined
      : await resolveCompiler({
          workDir: config.workDir,
          version: settings.compilerVersion,
          platform,
          progress,
        });

  await buildRedscripts({
    sources: compiled,
    baseline: plan.baseline,
    outputDir,
    compiler,
    workDir: config.workDir,
  });

  progress?.done(
    `compiled ${compiled.length} ${compiled.length === 1 ? 'redscript source' : 'redscript sources'}`,
  );
}

/**
 * Refuse an output name the project already uses.
 *
 * The stage claims `resources/<output>/` and compiles into it, so a name that
 * belongs to an addon copy or a hand-managed resource would be overwritten —
 * the registry can record both claims but one directory cannot hold two
 * resources. Renaming the resource or `redscripts.output` is the fix, so the
 * error says both.
 */
function rejectOutputNameClash(
  output: string,
  addons: ResolvedAddon[],
  extraResources: string[],
): void {
  const clash =
    addons.find((addon) => addon.name === output)?.name ??
    extraResources.find((name) => name === output);
  if (clash === undefined) return;

  throw new BuilderError(
    'config.bad-value',
    `\`redscripts.output\` is \`${output}\`, which the project also uses as a resource; ` +
      'the compiled scripts would overwrite it — rename that resource, or set ' +
      '`redscripts.output` to another name',
  );
}

/**
 * The platform whose core baseline is used: `redscripts.platform`, then the
 * first `server.platforms` entry, then the host (win32 is `win`, anything else
 * `linux` — the only targets CyberMP ships).
 */
function redscriptsPlatform(
  configured: CompilerPlatform | undefined,
  platforms: CompilerPlatform[],
): CompilerPlatform {
  if (configured !== undefined) return configured;
  const [first] = platforms;
  if (first !== undefined) return first;
  return process.platform === 'win32' ? 'win' : 'linux';
}

/** Resolve the configured baseline to a file, or to the core sources. */
function baselinePlan(config: ProjectConfig, platform: CompilerPlatform): BaselinePlan {
  const { baseline } = config.redscripts;

  if (baseline === 'none') {
    return { sources: coreSources(config.workDir, platform) };
  }

  const core = baseline === 'core';
  const path = core
    ? join(config.workDir, 'mp', platform, ...CORE_BASELINE_PATH)
    : resolve(config.root, baseline);

  if (!existsSync(path)) {
    throw new BuilderError(
      'redscripts.baseline-missing',
      core
        ? `the core redscript baseline for ${platform} is missing at \`${path}\`; ` +
            'run `cybermp download` to fetch the server binaries, or point ' +
            '`redscripts.baseline` at a baseline of your own'
        : `the redscript baseline \`${baseline}\` is missing at \`${path}\`; ` +
            'check `redscripts.baseline` in cybermp.config.json',
    );
  }

  return { baseline: path, sources: [] };
}

/**
 * The core's own `.reds` sources, for `baseline: 'none'`.
 *
 * They live in the downloaded server build next to the core cache
 * (`<workDir>/mp/<platform>/data/cybermp_core/files/src_scripts`), so their
 * absence is the same download problem as a missing baseline. Sorted by name
 * so staging — and therefore the compiler's input — is deterministic.
 */
function coreSources(workDir: string, platform: CompilerPlatform): RedscriptSource[] {
  const dir = join(workDir, 'mp', platform, ...CORE_SOURCES_PATH);
  const missing = new BuilderError(
    'redscripts.baseline-missing',
    `the core redscript sources for ${platform} are missing at \`${dir}\`; ` +
      'run `cybermp download` to fetch the server binaries',
  );

  let names: string[];
  try {
    names = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.reds'))
      .map((entry) => entry.name)
      .sort();
  } catch {
    throw missing;
  }

  if (names.length === 0) throw missing;

  return names.map((name) => ({ addon: CORE_ADDON_NAME, file: join(dir, name) }));
}

/** `3 redscript sources (`a/x.reds`, `b/y.reds`, and 1 more)`, for messages. */
function describeSources(sources: RedscriptSource[]): string {
  const shown = sources
    .slice(0, 3)
    .map((source) => `\`${source.addon}/${basename(source.file)}\``);
  const rest = sources.length - shown.length;
  const suffix = rest > 0 ? `, and ${rest} more` : '';
  const noun = sources.length === 1 ? 'redscript source' : 'redscript sources';
  return `${sources.length} ${noun} (${shown.join(', ')}${suffix})`;
}

/** The browser directory a source addon's build produces. */
const BROWSER_DIR = 'browser';

/** Browser directories moved aside for a `--no-browser` build. */
interface PreservedBrowsers {
  /** Scratch root under the work dir holding the moved directories. */
  root: string;
  /** Backup path per resource name, in the order they were moved. */
  entries: Array<{ name: string; backup: string }>;
}

/**
 * Move every built `browser/` of `addons` into the scratch root `preserved`
 * carries.
 *
 * Runs before the cleanup stage: the resources dir is about to be emptied, and
 * `--no-browser` will not produce a new one. A directory that is absent is
 * simply not preserved — the addon has no UI yet, and the next full build
 * creates it.
 *
 * Each entry is recorded as soon as its move succeeds and the caller runs this
 * inside the `try` whose `finally` calls {@link restoreBrowserDirs}, so a move
 * that fails half-way restores the directories already moved instead of
 * leaving them in scratch.
 */
async function preserveBrowserDirs(
  addons: readonly ResolvedAddon[],
  config: ProjectConfig,
  preserved: PreservedBrowsers,
): Promise<void> {
  for (const addon of addons) {
    const built = join(config.resourcesDir, addon.name, BROWSER_DIR);
    if (!existsSync(built)) continue;
    const backup = join(preserved.root, addon.name);
    await mkdir(dirname(backup), { recursive: true });
    await moveDirectory(built, backup);
    preserved.entries.push({ name: addon.name, backup });
  }
}

/**
 * Put the preserved directories back and remove the scratch root.
 *
 * A directory the build did produce wins over the backup (a source addon with a
 * `browser/` still builds when `--no-browser` is not set, and this function is
 * only reached for runs that moved something). A resource dir that is gone —
 * the addon was filtered out or materialization failed — is left alone; the
 * backup is discarded with the scratch root rather than recreating a tree the
 * build did not write.
 */
async function restoreBrowserDirs(
  preserved: PreservedBrowsers,
  config: ProjectConfig,
): Promise<void> {
  try {
    for (const { name, backup } of preserved.entries) {
      const resourceDir = join(config.resourcesDir, name);
      if (!existsSync(resourceDir)) continue;
      const target = join(resourceDir, BROWSER_DIR);
      if (existsSync(target)) continue;
      await moveDirectory(backup, target);
    }
  } finally {
    await rm(preserved.root, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Rename a directory, falling back to copy-and-delete across filesystems. */
async function moveDirectory(from: string, to: string): Promise<void> {
  try {
    await rename(from, to);
  } catch (error) {
    if (!isErrno(error, 'EXDEV')) throw error;
    await cp(from, to, { recursive: true });
    await rm(from, { recursive: true, force: true });
  }
}

/**
 * Rewrite the `resources` array of `<root>/server.toml`, preserving the rest.
 *
 * The read is wrapped so a missing file is the same `serverToml.missing`
 * finding `cybermp check` reports, and the write is atomic like every other
 * generated file: a sibling temp file renamed into place, removed on failure,
 * so a crash can never leave a half-written `server.toml`. The temp file is
 * created with the process umask, so an existing file's mode is applied to it
 * before the rename — a `server.toml` that was `0600` must not come back
 * group- or world-readable.
 */
async function writeServerToml(root: string, resources: string[]): Promise<void> {
  const path = join(root, SERVERTOML_FILENAME);

  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (isErrno(error, 'ENOENT')) {
      throw new BuilderError(
        'serverToml.missing',
        `missing \`${SERVERTOML_FILENAME}\` in \`${root}\``,
      );
    }
    throw new BuilderError(
      'serverToml.read',
      `cannot read \`${path}\`: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, writeResourceList(text, resources));
    // Keep the file's own permissions when it already exists; a new file keeps
    // the default the umask gave the temp file.
    const mode = (await stat(path, { throwIfNoEntry: false }))?.mode;
    if (mode !== undefined) await chmod(temporary, mode & 0o777);
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Write the build record: one entry per addon, in load order. */
async function writeAddonsJson(workDir: string, addons: ResolvedAddon[]): Promise<void> {
  const entries = addons.map((addon) => ({
    name: addon.name,
    version: addon.version,
    source: addon.source,
    requires: addon.requires,
  }));
  const path = join(workDir, ADDONS_JSON_FILENAME);
  // Atomic, like the ownership registry: a torn `.addons.json` must not read as
  // a valid record, so write a sibling temp file and rename it into place.
  const temporary = `${path}.${process.pid}.tmp`;
  await mkdir(workDir, { recursive: true });
  try {
    await writeFile(temporary, `${JSON.stringify(entries, null, 2)}\n`);
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === code
  );
}

