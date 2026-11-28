/**
 * Materialization: copy one resolved addon into the resources directory the
 * server loads with `-rdir`.
 *
 * The copy is exactly what the addon declares — `resource.toml`, every `file`
 * glob match, every script and a local `cef_url` target — never the whole
 * package, so sources, tests and build leftovers cannot leak into a client's
 * resources. Relative paths are preserved. A `source` addon never ships its
 * `browser/` subtree nor its scripts: the build step writes the browser
 * directory and the `client.js`/`server.js`/`shared.js` bundles into the copy
 * in a later stage, and copying the authored versions over them would ship
 * stale assets.
 *
 * Project overrides (`cef_url`, `hotreload`, `use_game_natives`) rewrite the
 * copied TOML text only; the addon package is read-only input and is never
 * modified. Rewriting the text rather than re-serializing the manifest keeps
 * comments and formatting of the copy intact.
 *
 * The builder deletes only directories it created. Ownership lives in the work
 * directory (`<workDir>/built.json`, `join(config.workDir, REGISTRY_FILENAME)`),
 * outside `-rdir` so the server never loads it and `readdir` of the resources
 * dir lists resources only. The registry is a sorted array of `{ name, owner }`
 * claims — `addon` for a materialized copy, `redscripts` for the generated
 * scripts — so a directory each stage legitimately names twice is only removed
 * once the last claim is gone. A directory in the resources dir that the
 * registry does not name is refused (`materialize.not-owned`) rather than
 * overwritten. Cleanup prunes an entry only once its directory is really gone,
 * so a half-finished build keeps its leftovers attributed to the builder and
 * the next build replaces them.
 *
 * The generated redscripts directory is owned the same way: {@link
 * claimOwnedDir} and {@link dropOwnedDir} are the claim-and-release pair this
 * module uses internally, and the redscripts stage calls them with its own
 * `redscripts.*` codes. A hand-written `resources/final_redscripts/` is
 * therefore refused exactly like a hand-written addon copy, and a build that
 * turns the stage off cannot leave the previous compile behind.
 *
 * Every manifest path is relative to the addon root and must stay inside it,
 * lexically and through symlinks; anything that escapes is `path-outside`
 * rather than copied.
 */
import {
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  type Stats,
  writeFileSync,
} from 'node:fs';
import { copyFile, mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  filePatterns,
  isRemoteCefUrl,
  parseManifest,
  type ResourceManifest,
  SCRIPT_KEYS,
  scriptList,
} from '@cybermp-community/addon';
import { BuilderError } from '../errors.js';
import { expandFilePattern, manifestPath } from './files.js';
import type { AddonKind, ResolvedAddon } from './types.js';

/** The manifest every addon carries; always part of a materialized copy. */
export const MANIFEST_FILENAME = 'resource.toml';

/** File name of the ownership registry, for `join(config.workDir, …)`. */
export const REGISTRY_FILENAME = 'built.json';

/**
 * Who owns a resource directory: an addon copy (`materializeAddon`) or the
 * generated scripts (the redscripts stage). The registry records the owner of
 * every claim, because two stages can name one directory and a stage may only
 * delete what nobody else still claims.
 */
export type Owner = 'addon' | 'redscripts';

/** One claim in the registry, as written to `built.json`. */
export interface RegistryEntry {
  /** Resource name — the directory under the resources dir. */
  name: string;
  /** The stage that owns it. */
  owner: Owner;
}

/**
 * The error area each owner reports under, so a collision names the stage the
 * user has to fix: an addon copy is `materialize.*`, the generated scripts
 * `redscripts.*`.
 */
const OWNER_AREA: Record<Owner, string> = {
  addon: 'materialize',
  redscripts: 'redscripts',
};

/** What to tell the user when a directory belongs to someone else. */
const NOT_OWNED_REMEDY: Record<Owner, string> = {
  addon: 'move or delete it by hand',
  redscripts: 'remove it, or set `redscripts.output` to another name',
};

/** Manifest fields a project may override on the materialized copy. */
export type Overrides = Partial<
  Pick<ResourceManifest, 'cef_url' | 'hotreload' | 'use_game_natives'>
>;

/** Top-level manifest keys an override may touch, in rewrite order. */
const OVERRIDE_KEYS = ['cef_url', 'hotreload', 'use_game_natives'] as const;

/** The directory only the browser build supplies, for `source` addons. */
const BROWSER_DIR = 'browser';

/**
 * Materialize `addon` into `<outRoot>/<addon.name>` and return the copied
 * paths, relative to the resource directory, with `resource.toml` first.
 *
 * The target directory is replaced when the registry already owns it, which is
 * what makes a rebuild remove files the addon no longer ships. `overrides`
 * rewrites the copied manifest only.
 *
 * `registryPath` is the ownership list (`<workDir>/built.json`) and is required:
 * it is not derivable from `outRoot`, since the resources dir and the work dir
 * are configured independently. Build it as
 * `join(config.workDir, REGISTRY_FILENAME)` and pass the same path to
 * {@link cleanOwnedDirs}; both read and write it.
 *
 * Precondition: resource names are already unique. Duplicate detection lives in
 * `orderAddons`, which rejects two addons claiming one name; calling this twice
 * for the same name overwrites the earlier copy instead of reporting a clash.
 *
 * Errors: a target directory the registry does not own is
 * `materialize.not-owned`, a resource name that is not a single path segment is
 * `materialize.bad-name`, an unreadable or malformed addon root is
 * `materialize.addon-missing`, a missing manifest is `materialize.no-manifest`,
 * a declared script or `cef_url` that does not exist is `materialize.missing`,
 * a path that leaves the addon root is `materialize.path-outside`, an
 * unreadable glob is `materialize.bad-pattern`, and a malformed registry is
 * `materialize.registry`. A manifest that does not parse keeps the addon
 * package's `manifest.*` code.
 */
export async function materializeAddon(
  addon: ResolvedAddon,
  outRoot: string,
  registryPath: string,
  overrides: Overrides = {},
): Promise<string[]> {
  // Claim the directory before writing into it: a copy that fails halfway
  // leaves an owned directory the next build replaces instead of refusing, and
  // a directory someone else created is refused here, before anything is lost.
  const dest = await claimOwnedDir(registryPath, outRoot, addon.name);
  if (await exists(dest)) await rm(dest, { recursive: true, force: true });

  const root = await addonRoot(addon);
  const text = await readManifestText(root, addon.name);
  const manifest = parseManifest(text);
  const candidates = collectCandidates(root, manifest, addon.kind);

  await mkdir(dest, { recursive: true });
  const copied: string[] = [];
  for (const candidate of candidates) {
    if (await copyCandidate(root, dest, candidate)) copied.push(candidate.path);
  }
  await writeFile(join(dest, MANIFEST_FILENAME), rewriteManifest(text, overrides));

  return [MANIFEST_FILENAME, ...copied.sort(compareStrings)];
}

/**
 * Claim `<outRoot>/<name>` for `owner` in the ownership registry and return the
 * directory's path.
 *
 * Materialization and the redscripts stage both write a resource directory the
 * builder owns; this is the shared step. A directory that already exists but
 * has no registry entry belongs to someone else and is refused
 * (`<area>.not-owned`) instead of taken over. The entry is written before the
 * caller writes anything, so a stage that fails halfway leaves an owned
 * directory that the next build replaces and `cleanOwnedDirs` still finds.
 *
 * `owner` is recorded with the claim and picks both the error code and the
 * remedy: an addon copy reports `materialize.not-owned` and tells the user to
 * move or delete the directory, the generated scripts `redscripts.not-owned`
 * and points at `redscripts.output`.
 *
 * Errors: a name that is not one path segment is `<area>.bad-name`; registry
 * read and write failures are `materialize.registry`.
 */
export async function claimOwnedDir(
  registryPath: string,
  outRoot: string,
  name: string,
  owner: Owner = 'addon',
): Promise<string> {
  const dest = join(resolve(outRoot), safeResourceName(name, owner));
  const registry = await readRegistry(registryPath);

  if ((await exists(dest)) && !registry.some((entry) => entry.name === name)) {
    throw new BuilderError(
      `${OWNER_AREA[owner]}.not-owned`,
      `resources directory \`${dest}\` is not owned by the builder (no entry in ` +
        `\`${registryPath}\`); ${NOT_OWNED_REMEDY[owner]}`,
    );
  }

  await writeRegistry(registryPath, [...registry, { name, owner }]);
  return dest;
}

/**
 * Give up `owner`'s claim on `<outRoot>/<name>`.
 *
 * A stage that is skipped or turned off must not leave the output a previous
 * build wrote, or the server keeps loading resources the build no longer
 * produces. The directory is removed only once the claim being dropped was the
 * last one: while another owner still names it — an addon copy that happens to
 * share the generated name — the directory is that owner's and only our entry
 * goes. A directory nobody claims is left untouched (the builder deletes only
 * what it created), and a directory that is already gone is not an error: the
 * claim is pruned either way.
 *
 * Errors: `<area>.clean` when the last claim's directory cannot be removed (the
 * entry stays, so the next build still owns the leftovers), and
 * `materialize.registry` for registry read and write failures.
 */
export async function dropOwnedDir(
  registryPath: string,
  outRoot: string,
  name: string,
  owner: Owner = 'addon',
): Promise<void> {
  const registry = await readRegistry(registryPath);
  // A hand-edited registry must not be able to delete outside `outRoot`.
  if (!isSafeResourceName(name)) return;

  const remaining = registry.filter((entry) => entry.name !== name || entry.owner !== owner);
  // We hold no claim: nothing to drop, and nothing of ours to delete.
  if (remaining.length === registry.length) return;

  // Another owner still names this directory: release the claim, keep the copy.
  if (remaining.some((entry) => entry.name === name)) {
    await writeRegistry(registryPath, remaining);
    return;
  }

  const dir = join(resolve(outRoot), name);
  try {
    await rm(dir, { recursive: true, force: true });
  } catch (error) {
    throw new BuilderError(
      `${OWNER_AREA[owner]}.clean`,
      `cannot remove the generated resource directory \`${dir}\`: ${errorMessage(error)}`,
    );
  }

  await writeRegistry(registryPath, remaining);
}

/**
 * Remove the resource directories named by the registry — and nothing else.
 *
 * A hand-managed resource next to the generated ones is never touched: it has
 * no registry entry, so `materializeAddon` would have refused to take it over
 * as well. A missing registry is a no-op.
 *
 * `names`, when given, limits the sweep to that subset of the registry. A
 * filtered build (`--filter`) rebuilds only the named addons, so it must clean
 * only their directories; an entry outside the subset is left in the registry
 * and its directory is left in place, so a partial build never deletes the
 * output of the addons it did not rebuild.
 *
 * An entry is pruned once its directory has been removed, so a directory the
 * user creates later under that name is foreign: the next build refuses it with
 * `materialize.not-owned` instead of silently deleting it. An entry whose
 * directory is already gone — or whose removal failed — is kept, because the
 * builder may still own that path and a half-finished build must not turn its
 * leftovers into foreign directories. The registry is rewritten atomically, and
 * only when an entry was actually pruned.
 *
 * Errors: a registry that cannot be read, parsed or rewritten is
 * `materialize.registry`.
 */
export function cleanOwnedDirs(
  registryPath: string,
  outRoot: string,
  names?: ReadonlySet<string>,
): void {
  let text: string;
  try {
    text = readFileSync(registryPath, 'utf8');
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return;
    throw new BuilderError(
      'materialize.registry',
      `cannot read the ownership registry \`${registryPath}\`: ${errorMessage(error)}`,
    );
  }

  const out = resolve(outRoot);
  const remaining: RegistryEntry[] = [];
  let pruned = false;

  // Grouped by name: every claim on one directory is answered together, and
  // removing the directory prunes all of them.
  const claims = new Map<string, RegistryEntry[]>();
  for (const entry of parseRegistry(text, registryPath)) {
    const group = claims.get(entry.name);
    if (group === undefined) claims.set(entry.name, [entry]);
    else group.push(entry);
  }

  for (const [name, group] of claims) {
    // Outside the requested subset, the directory stays owned and untouched.
    if (names !== undefined && !names.has(name)) {
      remaining.push(...group);
      continue;
    }
    // A hand-edited registry must not be able to delete outside `outRoot`.
    if (!isSafeResourceName(name)) {
      remaining.push(...group);
      continue;
    }

    const dir = join(out, name);
    if (!existsSync(dir)) {
      remaining.push(...group);
      continue;
    }

    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      remaining.push(...group);
      continue;
    }
    pruned = true;
  }

  if (pruned) writeRegistrySync(registryPath, remaining);
}

/** One file the manifest asks for; `required` entries must exist. */
interface Candidate {
  path: string;
  required: boolean;
}

/**
 * Every path the manifest references, in a deterministic order.
 *
 * `file` glob matches are optional: a broad glob legitimately sweeps up
 * directories, which are skipped. Scripts and a local `cef_url` name one file
 * each, so a match that is missing or not a file is an error. The manifest
 * itself is always copied separately and is filtered out here, since `file`
 * may name it.
 */
function collectCandidates(root: string, manifest: ResourceManifest, kind: AddonKind): Candidate[] {
  const candidates = new Map<string, Candidate>();

  const add = (path: string, required: boolean): void => {
    if (kind === 'source' && isBrowserPath(path)) return;
    if (path === MANIFEST_FILENAME) return;
    const existing = candidates.get(path);
    if (existing !== undefined) existing.required ||= required;
    else candidates.set(path, { path, required });
  };

  for (const pattern of filePatterns(manifest)) {
    for (const match of expandFilePattern(root, pattern, 'materialize')) add(match.path, false);
  }

  // A `source` addon's scripts are build outputs, not shipped files: the build
  // step writes them into the copy. Copying them from the addon root would both
  // fail (they do not exist yet) and clobber the freshly built bundle, so they
  // are skipped for source addons exactly like the `browser/` subtree above.
  if (kind !== 'source') {
    for (const key of SCRIPT_KEYS) {
      for (const value of scriptList(manifest, key)) {
        add(manifestPath(value, key, 'materialize'), true);
      }
    }
  }

  const cefUrl = manifest.cef_url;
  if (cefUrl !== undefined && !isRemoteCefUrl(cefUrl)) {
    add(manifestPath(cefUrl, 'cef_url', 'materialize'), true);
  }

  return [...candidates.values()].sort((left, right) => compareStrings(left.path, right.path));
}

/** Copy one candidate; returns false when an optional match is not a file. */
async function copyCandidate(root: string, dest: string, candidate: Candidate): Promise<boolean> {
  const source = await realSource(root, candidate);
  if (source === undefined) return false;

  let info: Stats;
  try {
    info = await stat(source);
  } catch {
    if (candidate.required) {
      throw new BuilderError(
        'materialize.missing',
        `\`${candidate.path}\` does not exist in addon \`${root}\``,
      );
    }
    return false;
  }

  if (!info.isFile()) {
    if (candidate.required) {
      throw new BuilderError(
        'materialize.missing',
        `\`${candidate.path}\` is not a regular file in addon \`${root}\``,
      );
    }
    return false;
  }

  const target = join(dest, candidate.path);
  await mkdir(dirname(target), { recursive: true });
  await copyFile(source, target);
  return true;
}

/** Real path of a candidate, refusing one that resolves outside the addon. */
async function realSource(root: string, candidate: Candidate): Promise<string | undefined> {
  let real: string;
  try {
    real = await realpath(join(root, candidate.path));
  } catch {
    if (candidate.required) {
      throw new BuilderError(
        'materialize.missing',
        `\`${candidate.path}\` does not exist in addon \`${root}\``,
      );
    }
    return undefined;
  }

  if (!isInside(root, real)) {
    throw new BuilderError(
      'materialize.path-outside',
      `\`${candidate.path}\` resolves outside the addon directory \`${root}\``,
    );
  }
  return real;
}

/** The addon's real root, or `materialize.addon-missing`. */
async function addonRoot(addon: ResolvedAddon): Promise<string> {
  try {
    return await realpath(addon.dir);
  } catch (error) {
    throw new BuilderError(
      'materialize.addon-missing',
      `cannot resolve addon directory \`${addon.dir}\`: ${errorMessage(error)}`,
    );
  }
}

async function readManifestText(root: string, name: string): Promise<string> {
  try {
    return await readFile(join(root, MANIFEST_FILENAME), 'utf8');
  } catch (error) {
    if (isErrno(error, 'ENOENT')) {
      throw new BuilderError(
        'materialize.no-manifest',
        `addon \`${name}\` has no ${MANIFEST_FILENAME} in \`${root}\``,
      );
    }
    throw new BuilderError(
      'materialize.read',
      `cannot read ${MANIFEST_FILENAME} of addon \`${name}\`: ${errorMessage(error)}`,
    );
  }
}

/** Rewrite the three overridable keys of a manifest text, keeping its layout. */
function rewriteManifest(text: string, overrides: Overrides): string {
  let out = text;
  for (const key of OVERRIDE_KEYS) {
    const value = overrides[key];
    if (value === undefined) continue;
    out = setManifestValue(out, key, renderValue(value));
  }
  return out;
}

/** A TOML scalar for an override: a basic string or a boolean. */
function renderValue(value: string | boolean): string {
  return typeof value === 'boolean' ? String(value) : JSON.stringify(value);
}

/**
 * Set a top-level key, replacing its assignment when present and inserting it
 * before the first table otherwise — the key must stay top-level to have any
 * effect. Values are single-line scalars here, so nothing else is touched.
 */
function setManifestValue(text: string, key: string, rendered: string): string {
  const lines = text.split('\n');
  const assignment = new RegExp(`^\\s*${key}\\s*=`);
  const firstTable = lines.findIndex((line) => /^\s*\[/.test(line));

  for (let index = 0; index < lines.length; index += 1) {
    if (firstTable !== -1 && index >= firstTable) break;
    if (!assignment.test(lines[index] ?? '')) continue;
    lines[index] = `${key} = ${rendered}`;
    return lines.join('\n');
  }

  return insertKey(lines, firstTable, `${key} = ${rendered}`);
}

/** Insert a top-level assignment, keeping one blank line before a table. */
function insertKey(lines: string[], firstTable: number, assignment: string): string {
  if (firstTable === -1) {
    const body = lines.join('\n').replace(/\s*$/, '');
    return body === '' ? `${assignment}\n` : `${body}\n${assignment}\n`;
  }

  const before = lines.slice(0, firstTable);
  while (before.length > 0 && (before[before.length - 1] ?? '').trim() === '') before.pop();
  const table = lines.slice(firstTable);
  return [...before, assignment, '', ...table].join('\n');
}

/** Registry claims in file order, sorted by name then owner, deduplicated. */
async function readRegistry(registryPath: string): Promise<RegistryEntry[]> {
  let text: string;
  try {
    text = await readFile(registryPath, 'utf8');
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return [];
    throw new BuilderError(
      'materialize.registry',
      `cannot read the ownership registry \`${registryPath}\`: ${errorMessage(error)}`,
    );
  }
  return parseRegistry(text, registryPath);
}

function parseRegistry(text: string, registryPath: string): RegistryEntry[] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new BuilderError(
      'materialize.registry',
      `invalid JSON in the ownership registry \`${registryPath}\`: ${errorMessage(error)}`,
    );
  }
  if (!Array.isArray(value)) {
    throw new BuilderError(
      'materialize.registry',
      `\`${registryPath}\` must be an array of ownership entries`,
    );
  }
  return sortEntries(value.map((entry, index) => parseRegistryEntry(entry, index, registryPath)));
}

/**
 * One registry entry. A bare name is the format older builders wrote, and every
 * entry they could write was an addon copy (the generated scripts had no entry
 * at all), so it reads as `addon` — a work directory from an older build keeps
 * working instead of failing the next one.
 */
function parseRegistryEntry(entry: unknown, index: number, registryPath: string): RegistryEntry {
  if (typeof entry === 'string') return { name: entry, owner: 'addon' };

  if (typeof entry === 'object' && entry !== null && !Array.isArray(entry)) {
    const { name, owner } = entry as Record<string, unknown>;
    if (typeof name === 'string' && (owner === 'addon' || owner === 'redscripts')) {
      return { name, owner };
    }
  }

  throw new BuilderError(
    'materialize.registry',
    `\`${registryPath}\` entry ${index} must be a resource name or { name, owner } with ` +
      'owner `addon` or `redscripts`',
  );
}

/** Sort by name then owner, dropping duplicates: one claim per name and owner. */
function sortEntries(entries: RegistryEntry[]): RegistryEntry[] {
  const seen = new Set<string>();
  return [...entries]
    .sort(
      (left, right) =>
        compareStrings(left.name, right.name) || compareStrings(left.owner, right.owner),
    )
    .filter((entry) => {
      const key = `${entry.owner}:${entry.name}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
}

/** Write the registry atomically: a torn file would read as an unknown owner. */
async function writeRegistry(registryPath: string, entries: RegistryEntry[]): Promise<void> {
  const body = registryText(entries);
  const temporary = `${registryPath}.${process.pid}.tmp`;

  try {
    await mkdir(dirname(registryPath), { recursive: true });
    await writeFile(temporary, body);
    await rename(temporary, registryPath);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw new BuilderError(
      'materialize.registry',
      `cannot write the ownership registry \`${registryPath}\`: ${errorMessage(error)}`,
    );
  }
}

/** Synchronous twin of {@link writeRegistry}, for the sync cleanup pass. */
function writeRegistrySync(registryPath: string, entries: RegistryEntry[]): void {
  const body = registryText(entries);
  const temporary = `${registryPath}.${process.pid}.tmp`;

  try {
    writeFileSync(temporary, body);
    renameSync(temporary, registryPath);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw new BuilderError(
      'materialize.registry',
      `cannot write the ownership registry \`${registryPath}\`: ${errorMessage(error)}`,
    );
  }
}

/** The on-disk form: a sorted array of `{ name, owner }`, one per line. */
function registryText(entries: RegistryEntry[]): string {
  return `${JSON.stringify(
    sortEntries(entries).map((entry) => ({ name: entry.name, owner: entry.owner })),
    null,
    2,
  )}\n`;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return false;
    throw new BuilderError(
      'materialize.stat',
      `cannot inspect \`${path}\`: ${errorMessage(error)}`,
    );
  }
}

/** True when `path` is exactly the `browser` directory or lies inside it. */
function isBrowserPath(path: string): boolean {
  return path === BROWSER_DIR || path.startsWith(`${BROWSER_DIR}/`);
}

/** A resource name is the directory's own name, never a path. */
function safeResourceName(name: string, owner: Owner = 'addon'): string {
  if (!isSafeResourceName(name)) {
    throw new BuilderError(
      `${OWNER_AREA[owner]}.bad-name`,
      `\`${name}\` is not a usable resource name: it must be one path segment`,
    );
  }
  return name;
}

function isSafeResourceName(name: string): boolean {
  return (
    name !== '' &&
    name !== '.' &&
    name !== '..' &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !isAbsolute(name)
  );
}

/**
 * True when `target` is `root` or a descendant of it. `path.relative` returns
 * an absolute path for a different Windows drive, hence both checks.
 */
function isInside(root: string, target: string): boolean {
  const path = relative(root, target);
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`));
}

/** Code-unit comparison: the same answer on every host and locale. */
function compareStrings(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === code;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
