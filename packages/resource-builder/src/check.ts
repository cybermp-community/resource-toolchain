/**
 * `checkProject` — validate a whole project without writing anything.
 *
 * The check re-resolves the project exactly the way {@link buildProject} does
 * and compares the result against what is on disk, so a clean `cybermp check`
 * is the guarantee CI needs that the next `cybermp build` would not rewrite
 * `server.toml`.
 *
 * Two checks run:
 *
 * 1. the top-level `resources` array of `server.toml` must equal the planned
 *    order — {@link plannedResources}, the same function the build writes from:
 *    the generated scripts when the stage would run, then the ordered addons
 *    and `addons.extraResources`; a mismatch is `serverToml.stale`;
 * 2. every addon must pass the addon package's `validateAddon`, so a broken
 *    manifest or a path that escapes the package is reported with its own
 *    `path.*` / `manifest.*` / `package.*` code.
 *
 * Nothing is compiled and no compiler is resolved, so a check never downloads a
 * compiler; `--no-redscripts` and `redscripts.enabled` are honoured through the
 * same predicate the build uses.
 *
 * The result is total: a missing or malformed `server.toml` becomes an issue
 * instead of a throw, the same way the addon validator reports rather than
 * throws, so one run lists everything that is wrong. A project the resolver
 * cannot resolve at all — a missing npm dependency, or a release addon whose
 * locked installation is gone or no longer verifies — is a `BuilderError` out of
 * the shared resolution, so `check` exits 1 with the same code `build` reports.
 * Settings a build could not honour are reported the same way and with the same
 * code, because both commands run the same validation: a `redscripts.output`
 * that collides with an addon is `config.bad-value` here too.
 */
import { validateAddon, type Issue } from '@cybermp-community/addon';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hasNodeModulesSegment } from './addons/files.js';
import { collectLayoutIssues } from './addons/layout.js';
import { plannedResources, validateProjectSettings } from './build/index.js';
import { BuilderError } from './errors.js';
import { resolveProject } from './project.js';
import { readResourceList } from './serverToml.js';

/** Name of the project's server configuration file, relative to the root. */
const SERVERTOML_FILENAME = 'server.toml';

/** The result of one project check. */
export interface CheckResult {
  /** True when no issue is at error level; warnings never fail the check. */
  ok: boolean;
  /** Every issue, in discovery order: server.toml first, then per addon. */
  issues: Issue[];
}

/** Build flags that change what the next build would write. */
export interface CheckOptions {
  /** Expect the list `build --no-redscripts` writes: no generated resource. */
  noRedscripts?: boolean;
}

/**
 * Re-resolve `root` and compare it against the on-disk state.
 *
 * See the module comment for the two checks and the error contract.
 */
export async function checkProject(
  root: string,
  options: CheckOptions = {},
): Promise<CheckResult> {
  const { config, ordered } = await resolveProject(root);
  const issues: Issue[] = [];

  // The same settings validation the build runs, before comparing anything:
  // a colliding `redscripts.output` is a config error in both commands, not a
  // stale list in one and a config error in the other.
  validateProjectSettings(config, ordered, options);

  const expected = plannedResources(config, ordered, options);
  const onDisk = await readServerTomlNames(config.root, issues);
  if (onDisk !== undefined && !sameOrder(onDisk, expected)) {
    issues.push({
      code: 'serverToml.stale',
      level: 'error',
      message:
        `server.toml \`resources\` does not match the resolved order: ` +
        `on disk ${JSON.stringify(onDisk)}, expected ${JSON.stringify(expected)}; ` +
        'run `cybermp build` to refresh it',
    });
  }

  for (const addon of ordered) {
    const result = await validateAddon(addon.dir, { kind: addon.kind });
    // A source addon's realm packages have their own `node_modules`. The
    // validator resolves a pnpm symlink there to the store outside the addon
    // and reports `path.outside-package`; that is installation state, not a
    // shipping defect — the builder ignores the subtree as well — so those
    // issues are dropped. A prebuilt addon ships no install tree and is left
    // unfiltered.
    issues.push(
      ...(addon.kind === 'source'
        ? result.issues.filter((issue) => !hasNodeModulesSegment(issue.path ?? ''))
        : result.issues),
    );
    // A source addon that still uses the single-package layout would build a
    // tree without realm packages; report it here with the same code `build`
    // refuses with, so `check` is the CI gate for the migration too.
    if (addon.kind === 'source') issues.push(...collectLayoutIssues(addon));
  }

  return { ok: issues.every((issue) => issue.level !== 'error'), issues };
}

/**
 * The `resources` names of `<root>/server.toml`, or `undefined` when the file
 * cannot be read or parsed (in which case an issue has been recorded).
 */
async function readServerTomlNames(root: string, issues: Issue[]): Promise<string[] | undefined> {
  const path = join(root, SERVERTOML_FILENAME);

  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    if (isErrno(error, 'ENOENT')) {
      issues.push({
        code: 'serverToml.missing',
        level: 'error',
        message: `missing \`${SERVERTOML_FILENAME}\` in \`${root}\``,
      });
      return undefined;
    }
    throw error;
  }

  try {
    return readResourceList(text).names;
  } catch (error) {
    if (error instanceof BuilderError) {
      issues.push({ code: error.code, level: 'error', message: error.message });
      return undefined;
    }
    throw error;
  }
}

/** Load order is significant: the arrays must be equal element by element. */
function sameOrder(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((name, index) => name === right[index]);
}

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === code
  );
}
