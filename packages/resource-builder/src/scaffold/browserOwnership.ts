/**
 * Browser ownership — the record `init` keeps of the page files it generated.
 *
 * A refresh may only overwrite or retire a file it can prove it wrote. The
 * record stores the relative path of every generated browser file together
 * with the sha256 of the bytes that were written, so a later run can tell an
 * untouched generated file from one the user edited. A scaffold created before
 * this record existed has no inventory; for it the only accepted evidence is
 * an exact byte-for-byte match with the same path in a known flavor template.
 *
 * The record lives beside the generated package as `.cybermp-browser.json` and
 * is deliberately not part of the template tree, so rendering never treats it
 * as a page file. Paths are `/`-separated and relative to the browser package.
 *
 * Parsing is total and conservative: a malformed record yields `undefined`
 * rather than a partial inventory, because a half-understood record must not
 * authorize deleting a user file.
 */
import { createHash } from 'node:crypto';
import { BROWSER_FLAVORS, type BrowserFlavor } from './browser.js';

/** File holding the generated-file inventory, inside the browser package. */
export const BROWSER_OWNERSHIP_FILE = '.cybermp-browser.json';

/** Schema version written into the record. */
export const BROWSER_OWNERSHIP_VERSION = 1;

/** Browser files a scaffold generated, keyed by browser-relative path. */
export interface BrowserOwnership {
  /** Flavor the recorded files were rendered from. */
  flavor: BrowserFlavor;
  /** Relative path → sha256 of the bytes written for that path. */
  files: ReadonlyMap<string, string>;
}

/** sha256 of rendered text or of on-disk bytes, lowercase hex. */
export function browserFileDigest(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex');
}

/**
 * Serialize an inventory: `{ version, flavor, files: { path: sha256 } }`.
 *
 * The file map is sorted so the record is stable across platforms and a diff
 * shows only real ownership changes.
 */
export function browserOwnershipText(
  flavor: BrowserFlavor,
  files: ReadonlyMap<string, string>,
): string {
  const entries = Object.fromEntries([...files].sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  ));
  return `${JSON.stringify(
    { version: BROWSER_OWNERSHIP_VERSION, flavor, files: entries },
    null,
    2,
  )}\n`;
}

/** A parsed inventory, or `undefined` when the text is not a usable record. */
export function parseBrowserOwnership(text: string): BrowserOwnership | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  if (parsed['version'] !== BROWSER_OWNERSHIP_VERSION) return undefined;
  if (!isFlavor(parsed['flavor'])) return undefined;

  const files = parsed['files'];
  if (!isRecord(files)) return undefined;

  const inventory = new Map<string, string>();
  for (const [path, digest] of Object.entries(files)) {
    if (!isOwnedPath(path) || typeof digest !== 'string' || !SHA256.test(digest)) {
      return undefined;
    }
    inventory.set(path, digest);
  }
  return { flavor: parsed['flavor'], files: inventory };
}

/** A sha256 as this module writes it. */
const SHA256 = /^[0-9a-f]{64}$/;

/** True when `value` is a plain object (not an array or null). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True when `value` names a flavor this package can render. */
function isFlavor(value: unknown): value is BrowserFlavor {
  return typeof value === 'string' && (BROWSER_FLAVORS as readonly string[]).includes(value);
}

/**
 * True when `path` is a safe browser-relative template path.
 *
 * The record is only ever read, never used to construct a write, but rejecting
 * absolute paths, backslashes, empty/`.`/`..` segments and the record's own
 * name keeps a hand-edited inventory from claiming files outside the package.
 */
function isOwnedPath(path: string): boolean {
  if (path === '' || path.startsWith('/') || /[\\:\0]/.test(path)) {
    return false;
  }
  if (path === BROWSER_OWNERSHIP_FILE) return false;
  return path
    .split('/')
    .every((part) => part !== '' && part !== '.' && part !== '..');
}
