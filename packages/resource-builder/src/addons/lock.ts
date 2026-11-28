/**
 * `cybermp.lock.json` — the committed record of addons that did not come from
 * npm (release archives and local paths).
 *
 * npm addons are pinned by the package manager's own lockfile, so duplicating
 * them here would only create two sources of truth that can disagree. This file
 * therefore never records npm-sourced addons, and this module never reads or
 * writes npm resolution — that belongs entirely to the package manager lockfile.
 * Every other source is recorded with the exact resolved version plus the
 * evidence needed to reinstall it: the archive URL and integrity hash for a
 * release, the path for a local addon, the tag when the source was a moving
 * reference.
 *
 * The file is committed, so it is serialized deterministically — addon keys
 * sorted, two-space indent, trailing newline — and a missing file reads as an
 * empty lock, which is what a project with only npm addons has.
 */
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  isValidResourceName,
  RESERVED_RESOURCE_NAMES,
  RESOURCE_NAME_PATTERN,
} from '@cybermp-community/addon';
import { BuilderError } from '../errors.js';

/** Name of the lock file, relative to the project root. */
export const LOCK_FILENAME = 'cybermp.lock.json';

/** The only lock format this version of the builder understands. */
export const LOCK_VERSION = 1;

/**
 * Where a locked addon came from.
 *
 * The contract's entry shape admits `npm`, but npm addons are pinned by the
 * package manager and are never recorded here: installers write only `release`
 * and `path` entries, and nothing in this module resolves npm packages.
 */
export type LockSource = 'release' | 'path' | 'npm';

/**
 * One locked addon, keyed by resource name — deliberately not by package name:
 * one package may ship a differently named resource, and the lock follows the
 * resource the project loads.
 */
export interface LockEntry {
  /** How the addon was installed. */
  source: LockSource;
  /** Exact installed version. */
  resolved: string;
  /** `sha256-…` digest of the downloaded archive, for `release` entries. */
  integrity?: string;
  /** Archive URL the addon was downloaded from, for `release` entries. */
  url?: string;
  /** Project-relative path the addon was installed from, for `path` entries. */
  path?: string;
  /** Release tag requested at install time, when it was not a fixed version. */
  tag?: string;
  /** Whether the entry asked for a pinned tag instead of the latest release. */
  pinned?: boolean;
}

/** The parsed contents of `cybermp.lock.json`. */
export interface AddonLock {
  version: typeof LOCK_VERSION;
  addons: Record<string, LockEntry>;
}

const SOURCES: ReadonlySet<string> = new Set<LockSource>(['release', 'path', 'npm']);

const STRING_FIELDS = ['integrity', 'url', 'path', 'tag'] as const;

const ROOT_KEYS: ReadonlySet<string> = new Set(['version', 'addons']);

const ENTRY_KEYS: ReadonlySet<string> = new Set([
  'source',
  'resolved',
  'integrity',
  'url',
  'path',
  'tag',
  'pinned',
]);

/**
 * Read `<root>/cybermp.lock.json`.
 *
 * A missing file is an empty lock (a project may have no non-npm addons).
 * Malformed JSON or an entry of the wrong shape is `lock.parse`; both the root
 * key set (`version`, `addons`) and the entry key set are closed, so a hand-edit
 * typo is reported instead of being dropped on the next write — a misspelled
 * `addons` must not read as an empty lock. Every `addons` key must be a
 * non-reserved resource name (`lock.parse` otherwise): the key becomes a
 * directory under the work dir and `ResolvedAddon.name`, so it is validated
 * like one. A `version` other than `1` is
 * `lock.unsupported-version`, so an older builder refuses a newer lock instead
 * of silently reading it partially; the version is checked before the root keys
 * so a future format reports its version, not its new fields.
 */
export function readLock(root: string): AddonLock {
  const file = join(root, LOCK_FILENAME);
  const text = readLockText(file);
  if (text === undefined) return { version: LOCK_VERSION, addons: {} };

  const table = requireTable(parseJson(text, file), LOCK_FILENAME);
  if (table.version !== LOCK_VERSION) {
    throw new BuilderError(
      'lock.unsupported-version',
      `${LOCK_FILENAME} has version ${describe(table.version)}; ` +
        `this builder supports version ${LOCK_VERSION}`,
    );
  }

  for (const key of Object.keys(table)) {
    if (ROOT_KEYS.has(key)) continue;
    throw new BuilderError('lock.parse', `unknown key \`${key}\` in ${LOCK_FILENAME}`);
  }

  return { version: LOCK_VERSION, addons: parseAddons(table.addons) };
}

/**
 * Write `<root>/cybermp.lock.json` deterministically.
 *
 * Entries are sorted by resource name and the file is replaced atomically, so a
 * crashed write cannot leave a half-written lock behind for the next build to
 * parse.
 */
export function writeLock(root: string, lock: AddonLock): void {
  const file = join(root, LOCK_FILENAME);
  const addons: Record<string, LockEntry> = {};

  for (const name of Object.keys(lock.addons).sort(compareStrings)) {
    const entry = lock.addons[name];
    if (entry === undefined) continue;
    addons[name] = serializeEntry(entry);
  }

  const text = `${JSON.stringify({ version: LOCK_VERSION, addons }, null, 2)}\n`;
  const temporary = `${file}.${process.pid}.tmp`;

  try {
    writeFileSync(temporary, text);
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw new BuilderError(
      'lock.write',
      `cannot write ${LOCK_FILENAME}: ${errorMessage(error)}`,
    );
  }
}

/**
 * Field order in the file is canonical rather than whatever order the caller
 * happened to build the object in, so writing an entry read back from disk (or
 * merged from two sources) never reorders a committed line.
 */
function serializeEntry(entry: LockEntry): LockEntry {
  const serialized: LockEntry = { source: entry.source, resolved: entry.resolved };
  for (const field of STRING_FIELDS) {
    const value = entry[field];
    if (value !== undefined) serialized[field] = value;
  }
  if (entry.pinned !== undefined) serialized.pinned = entry.pinned;
  return serialized;
}

function readLockText(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return undefined;
    throw new BuilderError('lock.read', `cannot read ${LOCK_FILENAME}: ${errorMessage(error)}`);
  }
}

function parseJson(text: string, file: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new BuilderError('lock.parse', `invalid JSON in ${file}: ${errorMessage(error)}`);
  }
}

function parseAddons(value: unknown): Record<string, LockEntry> {
  if (value === undefined) return {};
  const table = requireTable(value, 'addons');
  const addons: Record<string, LockEntry> = {};

  for (const [name, raw] of Object.entries(table)) {
    validateKey(name);
    addons[name] = parseEntry(name, raw);
  }

  return addons;
}

/**
 * A lock key is a resource name, not free text: `resolveReleaseAddons` uses it
 * as the resource directory under the work dir and as `ResolvedAddon.name`, so
 * `../x`, `a/b` or a name the toolchain reserves (`final_redscripts`, `core`,
 * …) would write somewhere the builder does not own. A malformed key is
 * `lock.parse`, the same code as any other hand-edit the reader refuses.
 */
function validateKey(name: string): void {
  if (!isValidResourceName(name)) {
    throw new BuilderError(
      'lock.parse',
      `invalid \`addons\` key ${JSON.stringify(name)} in ${LOCK_FILENAME}: ` +
        `a key must be a resource name matching \`${RESOURCE_NAME_PATTERN.source}\``,
    );
  }
  if (RESERVED_RESOURCE_NAMES.includes(name)) {
    throw new BuilderError(
      'lock.parse',
      `invalid \`addons\` key \`${name}\` in ${LOCK_FILENAME}: ` +
        'that name is reserved by the toolchain',
    );
  }
}

function parseEntry(name: string, value: unknown): LockEntry {
  const path = `addons.${name}`;
  const table = requireTable(value, path);

  for (const key of Object.keys(table)) {
    if (ENTRY_KEYS.has(key)) continue;
    throw badEntry(path, `unknown key \`${key}\``);
  }

  const source = table.source;
  if (typeof source !== 'string' || !SOURCES.has(source)) {
    throw badEntry(
      path,
      `\`source\` must be \`release\`, \`path\` or \`npm\`, got ${describe(source)}`,
    );
  }

  const resolved = table.resolved;
  if (typeof resolved !== 'string' || resolved === '') {
    throw badEntry(
      path,
      `\`resolved\` must be a non-empty string, got ${describe(resolved)}`,
    );
  }

  const entry: LockEntry = { source: source as LockSource, resolved };
  for (const field of STRING_FIELDS) {
    const fieldValue = table[field];
    if (fieldValue === undefined) continue;
    if (typeof fieldValue !== 'string') {
      throw badEntry(path, `\`${field}\` must be a string, got ${describe(fieldValue)}`);
    }
    entry[field] = fieldValue;
  }

  const pinned = table.pinned;
  if (pinned !== undefined) {
    if (typeof pinned !== 'boolean') {
      throw badEntry(path, `\`pinned\` must be a boolean, got ${describe(pinned)}`);
    }
    entry.pinned = pinned;
  }

  return entry;
}

function requireTable(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw badEntry(path, `must be an object, got ${describe(value)}`);
  }
  return value as Record<string, unknown>;
}

function badEntry(path: string, problem: string): BuilderError {
  return new BuilderError('lock.parse', `invalid \`${path}\` in ${LOCK_FILENAME}: ${problem}`);
}

function describe(value: unknown): string {
  if (value === undefined) return 'nothing';
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  if (typeof value === 'object') return 'an object';
  if (typeof value === 'string') return `a string (${JSON.stringify(value)})`;
  return `a ${typeof value}`;
}

function compareStrings(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === code
  );
}
