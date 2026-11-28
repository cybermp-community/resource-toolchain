/**
 * `validateAddon` — the aggregate validator, and the one entry point every
 * consumer uses: the `cybermp-addon` CLI for authors, the builder before it
 * installs an addon, and the whole-project check.
 *
 * One pass answers every question the toolchain asks of an addon directory, in
 * the order the answers become usable:
 *
 * 1. the `cybermp` package marker (`package.missing`, `package.bad-json`, …);
 * 2. `resource.toml` (`manifest.missing`, `manifest.parse`, `manifest.bad-type`);
 * 3. the type of the scalar fields `smol-toml` hands through unchecked
 *    (`use_game_natives`, `hotreload`, `author`, `version` — `manifest.bad-type`);
 * 4. every path and glob in the manifest (`path.*`, `file.*`);
 * 5. whether the addon materializes anything at all (`addon.empty`, warning);
 * 6. compiled redscript caches shipped in the package
 *    (`redscripts.cache-present`, error);
 * 7. optionally, the files the npm tarball would actually contain
 *    (`pack.missing-file`, error).
 *
 * For a `'source'` addon (`options.kind`), step 4 checks the scripts only
 * lexically and a further check requires each build entry to exist
 * (`build.entry-missing`), since the scripts are produced by the build.
 *
 * The pass is deliberately not fail-fast: an author fixes every reported issue
 * in one round instead of rediscovering the list one error at a time. Only the
 * first two steps can end it early, because without a marker or a manifest
 * there is nothing left to check. Every failure of the composed modules is an
 * {@link AddonError} and becomes an error-level {@link Issue} carrying the same
 * `code`; anything else is a bug and is rethrown.
 *
 * `ok` is true when no issue is at error level, so warnings (an empty resource,
 * a glob that matches nothing) never fail a build.
 */
import { globSync, statSync, type Dirent } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { AddonError } from './errors.js';
import {
  SCRIPT_KEYS,
  filePatterns,
  isRemoteCefUrl,
  parseManifest,
  scriptList,
  type ResourceManifest,
} from './manifest.js';
import { readAddonPackage, type AddonPackage } from './package.js';
import { checkManifestPaths, type Issue } from './paths.js';
import { listPackedFiles } from './pack.js';

/** `resource.toml` is absent or unreadable. */
export const MANIFEST_MISSING = 'manifest.missing';
/** A manifest field has the wrong TOML type. */
export const MANIFEST_BAD_TYPE = 'manifest.bad-type';
/** The manifest is valid but materializes nothing. */
export const ADDON_EMPTY = 'addon.empty';
/** The package ships a compiled redscript cache. */
export const REDSCRIPTS_CACHE_PRESENT = 'redscripts.cache-present';
/** A file the manifest references is not in the npm tarball. */
export const PACK_MISSING_FILE = 'pack.missing-file';
/** A source addon's build entry (the source a `*_script` output is built from) does not exist. */
export const BUILD_ENTRY_MISSING = 'build.entry-missing';
/** A source addon declares `shared_script`, which its build cannot produce. */
export const BUILD_SHARED_UNSUPPORTED = 'build.shared-unsupported';

/**
 * The message every `build.shared-unsupported` report carries.
 *
 * Shared by the validator and by the builder's source build, so an author sees
 * the same explanation from `cybermp-addon check`, `cybermp check` and
 * `cybermp build`.
 */
export const SHARED_SCRIPT_UNSUPPORTED =
  '`shared_script` is not supported for a source addon: its build produces only ' +
  '`client.js` and `server.js`, so the declared shared script would never exist; remove it, ' +
  'or mark the addon as prebuilt with `cybermp.build: false`';

/** What one validation pass found. */
export interface ValidationResult {
  /** True when no issue is at error level; warnings never fail the result. */
  ok: boolean;
  /** Every issue, in the order of the pass. */
  issues: Issue[];
}

/** Options of {@link validateAddon}. */
export interface ValidateOptions {
  /**
   * Also ask `npm pack` what the tarball would contain and flag manifest
   * entries it omits. Off by default: spawning npm costs ~0.3 s, and the
   * in-place checks do not need it.
   */
  pack?: boolean;
  /**
   * How the addon is installed. `'source'` relaxes the script existence check:
   * the manifest's `*_script` entries are build outputs, so instead of
   * requiring them to exist, the validator requires the build entry that
   * produces each side to exist (see `build.entry-missing`). Absent or
   * `'prebuilt'` behaves as before — scripts must exist and be regular files.
   */
  kind?: 'source' | 'prebuilt';
}

/** Compiled redscript caches are built on install, so shipping one is an error. */
const CACHE_SUFFIXES = ['.redscript', '.redscripts'];

/** Directories never walked for caches: dependencies and VCS metadata. */
const SKIPPED_DIRECTORIES = new Set(['node_modules', '.git']);

/** Manifest keys that are booleans in the schema but reach us untyped. */
const BOOLEAN_KEYS = ['use_game_natives', 'hotreload'] as const;

/**
 * Manifest keys that are documented strings but reach us untyped.
 *
 * They are metadata — nothing reads their value — but a number or an array
 * where the schema promises a string is still a broken manifest, and the JSON
 * Schema the CLI ships must not be stricter than this validator.
 */
const STRING_KEYS = ['author', 'version'] as const;

/**
 * Validate the addon package rooted at `dir`.
 *
 * The directory, `package.json` and `resource.toml` must exist; a missing or
 * malformed one is reported (`package.*`, `manifest.missing`, `manifest.parse`)
 * and ends the pass. Otherwise every check runs and the whole issue list comes
 * back, so one run tells an author everything that is wrong.
 *
 * Pass `{ pack: true }` to additionally compare `resource.toml` against the
 * file list `npm pack` reports; that is the only step that needs npm.
 */
export async function validateAddon(
  dir: string,
  options: ValidateOptions = {},
): Promise<ValidationResult> {
  const { pack = false, kind } = options;

  let addonPackage: AddonPackage;
  try {
    addonPackage = readAddonPackage(dir);
  } catch (error) {
    // No marker: nothing tells us where the addon even is.
    return result([issueFor(error)]);
  }
  const addonDir = addonPackage.dir;

  let manifest: ResourceManifest;
  try {
    manifest = await readManifest(addonDir);
  } catch (error) {
    // No manifest: there is nothing left to validate against.
    return result([issueFor(error, 'resource.toml')]);
  }

  const issues: Issue[] = [
    ...checkScalarFields(manifest),
    ...checkManifestPaths(addonDir, manifest, kind),
  ];
  if (kind === 'source') {
    issues.push(...checkBuildEntries(addonDir, addonPackage, manifest));
  }
  if (!holdsContent(manifest)) issues.push(emptyIssue());
  issues.push(...(await findRedscriptCaches(addonDir)));

  if (pack) {
    try {
      issues.push(...(await checkPacked(addonDir, manifest)));
    } catch (error) {
      // npm missing or misbehaving: a pack check that cannot run is an error,
      // never a silently clean result.
      issues.push(issueFor(error));
    }
  }

  return result(issues);
}

/** `resource.toml` of `dir` parsed, or the `AddonError` that stopped it. */
async function readManifest(dir: string): Promise<ResourceManifest> {
  let text: string;
  try {
    text = await readFile(join(dir, 'resource.toml'), 'utf8');
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new AddonError(MANIFEST_MISSING, `cannot read \`resource.toml\`: ${detail}`);
  }
  return parseManifest(text);
}

/**
 * Type-check the fields `parseManifest` casts instead of validating.
 *
 * `use_game_natives`/`hotreload` are booleans and `author`/`version` are
 * strings in the schema, but the parser hands the parsed table over as a
 * `ResourceManifest`, so a string, a number or a table reaches this validator
 * looking like the declared type. Read them through `Record<string, unknown>`
 * to keep the check honest at runtime, and report every offending key so one
 * run names them all.
 */
function checkScalarFields(manifest: ResourceManifest): Issue[] {
  const fields = manifest as Record<string, unknown>;
  const issues: Issue[] = [];

  for (const key of BOOLEAN_KEYS) {
    const value = fields[key];
    if (value === undefined || typeof value === 'boolean') continue;
    issues.push({
      code: MANIFEST_BAD_TYPE,
      level: 'error',
      message: `\`${key}\` must be a boolean, got ${describe(value)}`,
    });
  }

  for (const key of STRING_KEYS) {
    const value = fields[key];
    if (value === undefined || typeof value === 'string') continue;
    issues.push({
      code: MANIFEST_BAD_TYPE,
      level: 'error',
      message: `\`${key}\` must be a string, got ${describe(value)}`,
    });
  }

  return issues;
}

/** True when the manifest names at least one script, asset pattern or page. */
function holdsContent(manifest: ResourceManifest): boolean {
  if (SCRIPT_KEYS.some((key) => scriptList(manifest, key).length > 0)) return true;
  if (filePatterns(manifest).length > 0) return true;
  return manifest.cef_url !== undefined && manifest.cef_url !== '';
}

function emptyIssue(): Issue {
  return {
    code: ADDON_EMPTY,
    level: 'warning',
    message:
      'the manifest has no `*_script`, no `file` pattern and no `cef_url`, ' +
      'so the resource materializes nothing',
  };
}

/**
 * True when the manifest declares a `shared_script`.
 *
 * A source addon's build has no shared entry, so the file the line names can
 * never exist; the validator and the builder's source build both use this one
 * predicate to refuse it.
 */
export function hasUnsupportedSharedScript(manifest: ResourceManifest): boolean {
  return scriptList(manifest, 'shared_script').length > 0;
}

/**
 * For a source addon, the manifest's `client_script`/`server_script` entries
 * are build outputs, so their existence cannot be checked; instead the build
 * entry that produces each side must exist. The entry is
 * `cybermp.build.<side>.entry`, defaulting to the convention
 * (`client/src/index.ts`, `server/src/index.ts`). A missing entry is reported
 * as `build.entry-missing`, naming the entry.
 *
 * `shared_script` has no build step of its own: the build produces only
 * `client.js` and `server.js`, so a declared shared script would ship a
 * manifest line pointing at a file that does not exist. It is refused
 * (`build.shared-unsupported`) instead of validated; a prebuilt addon, which
 * ships its own files, still supports it.
 */
function checkBuildEntries(
  dir: string,
  pkg: AddonPackage,
  manifest: ResourceManifest,
): Issue[] {
  const build = pkg.build === false || pkg.build === undefined ? undefined : pkg.build;
  const sides = [
    {
      side: 'client',
      entry: build?.client?.entry ?? 'client/src/index.ts',
      declared: scriptList(manifest, 'client_script').length > 0,
    },
    {
      side: 'server',
      entry: build?.server?.entry ?? 'server/src/index.ts',
      declared: scriptList(manifest, 'server_script').length > 0,
    },
  ];

  const issues: Issue[] = [];
  if (hasUnsupportedSharedScript(manifest)) {
    issues.push({
      code: BUILD_SHARED_UNSUPPORTED,
      level: 'error',
      message: SHARED_SCRIPT_UNSUPPORTED,
      path: scriptList(manifest, 'shared_script')[0],
    });
  }
  for (const { side, entry, declared } of sides) {
    if (!declared) continue;
    if (isRegularFile(join(dir, entry))) continue;
    issues.push({
      code: BUILD_ENTRY_MISSING,
      level: 'error',
      message:
        `${side} build entry \`${entry}\` does not exist; ` +
        `the \`${side}_script\` it produces cannot be built`,
      path: entry,
    });
  }
  return issues;
}

/**
 * Every compiled redscript cache under the package, at any depth, sorted by
 * path so the report is stable.
 *
 * `node_modules` and `.git` are skipped: dependencies are not the author's to
 * clean and walking them costs more than the check is worth. Symbolic links are
 * not followed — the path checks already refuse the ones that escape.
 */
async function findRedscriptCaches(dir: string): Promise<Issue[]> {
  const issues: Issue[] = [];
  const pending: string[] = [''];

  for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
    for (const entry of await listDirectory(dir, current)) {
      const path = current === '' ? entry.name : `${current}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) pending.push(path);
        continue;
      }
      if (!entry.isFile()) continue;
      if (CACHE_SUFFIXES.some((suffix) => entry.name.endsWith(suffix))) {
        issues.push({
          code: REDSCRIPTS_CACHE_PRESENT,
          level: 'error',
          message: `the addon ships the compiled redscript cache \`${path}\`; caches are rebuilt from source on install, so delete it and ignore \`*.redscript*\``,
          path,
        });
      }
    }
  }

  return issues.sort((a, b) => (a.path ?? '').localeCompare(b.path ?? ''));
}

/** `dir/relative` as dirents; an unreadable directory reads as empty. */
async function listDirectory(dir: string, relative: string): Promise<Dirent[]> {
  try {
    return await readdir(join(dir, relative), { withFileTypes: true });
  } catch {
    return [];
  }
}

/** One file the manifest requires, and how to name it in an issue. */
interface ExpectedFile {
  /** `path` of the issue: the authored value where there is one. */
  path: string;
  /** The claim half of `pack.missing-file`, naming the manifest entry. */
  subject: string;
}

/**
 * Compare the manifest against the tarball `npm pack` reports.
 *
 * Membership, not equality: the packlist always carries `package.json` and
 * whatever else the package ships, so only entries the manifest names are
 * checked — a missing one is `pack.missing-file`. `file` globs are expanded
 * against the package, because a pattern has no packed path of its own; each
 * match is then checked individually, which is the file a broken publish would
 * actually lose. Entries are deduplicated by normalized path, so a script also
 * matched by a broad glob reports once.
 */
async function checkPacked(dir: string, manifest: ResourceManifest): Promise<Issue[]> {
  const packed = new Set(await listPackedFiles(dir));
  const expected = new Map<string, ExpectedFile>();

  for (const key of SCRIPT_KEYS) {
    for (const value of scriptList(manifest, key)) {
      expected.set(normalize(value), {
        path: value,
        subject: `\`${key}\` \`${value}\` is not in the npm tarball`,
      });
    }
  }

  const cefUrl = manifest.cef_url;
  if (cefUrl !== undefined && !isRemoteCefUrl(cefUrl)) {
    expected.set(normalize(cefUrl), {
      path: cefUrl,
      subject: `\`cef_url\` \`${cefUrl}\` is not in the npm tarball`,
    });
  }

  for (const pattern of filePatterns(manifest)) {
    for (const match of expandPattern(dir, pattern)) {
      const key = normalize(match);
      if (!expected.has(key)) {
        expected.set(key, {
          path: match,
          subject:
            `\`file\` pattern \`${pattern}\` matches \`${match}\`, ` +
            'which the npm tarball omits',
        });
      }
    }
  }

  const issues: Issue[] = [];
  for (const [path, entry] of expected) {
    if (packed.has(path)) continue;
    issues.push({
      code: PACK_MISSING_FILE,
      level: 'error',
      message: `${entry.subject}; add it to \`files\` in \`package.json\` or drop the reference`,
      path: entry.path,
    });
  }
  return issues;
}

/**
 * Regular files `pattern` matches inside `dir`, relative and `/`-separated.
 *
 * A pattern that cannot be interpreted or escapes the package is already an
 * error from the path checks, so it contributes nothing here; a match that is
 * not a regular file is skipped for the same reason the path checks only warn
 * about it — a directory can never be in a tarball's file list.
 */
function expandPattern(dir: string, pattern: string): string[] {
  if (isUnsafePattern(pattern)) return [];
  let matches: string[];
  try {
    matches = globSync(pattern.replace(/\\/g, '/'), { cwd: dir });
  } catch {
    return [];
  }

  const files: string[] = [];
  for (const match of matches) {
    const relative = normalize(match);
    if (relative === '' || relative.startsWith('../')) continue;
    if (isRegularFile(join(dir, relative))) files.push(relative);
  }
  return files;
}

/** Absolute paths and `..` segments are the path checks' business, not ours. */
function isUnsafePattern(pattern: string): boolean {
  if (isAbsolute(pattern) || /^[a-zA-Z]:[\\/]/.test(pattern) || /^\\\\/.test(pattern)) return true;
  return pattern.split(/[\\/]+/).includes('..');
}

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** A manifest path as npm's packlist spells it: `/`-separated, no `./` prefix. */
function normalize(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\.\//, '');
}

/** An `AddonError` as an issue; anything else is a bug and is rethrown. */
function issueFor(error: unknown, path?: string): Issue {
  if (!(error instanceof AddonError)) throw error;
  const prefix = `${error.code}: `;
  const message = error.message.startsWith(prefix) ? error.message.slice(prefix.length) : error.message;
  return { code: error.code, level: 'error', message, ...(path === undefined ? {} : { path }) };
}

function result(issues: Issue[]): ValidationResult {
  return { ok: issues.every((issue) => issue.level !== 'error'), issues };
}

/** Same vocabulary as `parseManifest`, so the messages read alike. */
function describe(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'object') return 'a table';
  return `a ${typeof value}`;
}
