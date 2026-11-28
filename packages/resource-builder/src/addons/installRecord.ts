/**
 * The install record of a release addon: which archive it was unpacked from and
 * what its files hashed to at that moment.
 *
 * The lock pins the sha256 of the *archive* (`LockEntry.integrity`), and that
 * digest cannot be recomputed from an unpacked tree: compression and archive
 * metadata do not survive extraction. A build therefore cannot compare an
 * installed directory against the lock entry directly. `installRelease` writes
 * this record into the unpacked tree instead, binding the two together:
 *
 * - `integrity` is the archive digest the lock entry carries, so a build can
 *   tell that the tree belongs to the locked release and not to another one;
 * - `digest` is {@link hashAddonDirectory} over the unpacked files, so a build
 *   can tell whether the files changed after installation.
 *
 * The record is builder state, not addon content. It lives inside the addon
 * directory so it appears and disappears with the installation — it is written
 * into the staging tree, so the rename that installs the addon publishes it
 * atomically — and it is skipped by the directory hash and never materialized
 * (only the files the manifest names are copied into the resources dir).
 *
 * The trust it provides is the trust of an index: it detects drift and edits
 * that do not also rewrite the record. Anything that can rewrite files under
 * the work directory can forge it, exactly as it can edit `cybermp.lock.json`;
 * the archive digest remains the authority `cybermp install` re-verifies
 * against the download.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** File name of the record, relative to an installed addon's root. */
export const INSTALL_RECORD_FILENAME = '.cybermp-install.json';

/** The only record format this version of the builder writes and reads. */
const INSTALL_RECORD_VERSION = 1;

/** What a release installation was unpacked from, and what it hashed to. */
export interface InstallRecord {
  /** `sha256-<hex>` digest of the downloaded archive, as the lock records it. */
  integrity: string;
  /** `sha256-<hex>` digest of the installed tree (see `hashAddonDirectory`). */
  digest: string;
}

/**
 * Write the record of the installation at `dir`.
 *
 * Deterministic (two-space indent, trailing newline), so a reinstalled addon
 * that produced the same tree writes the same bytes.
 */
export function writeInstallRecord(dir: string, record: InstallRecord): void {
  const body = {
    version: INSTALL_RECORD_VERSION,
    integrity: record.integrity,
    digest: record.digest,
  };
  writeFileSync(join(dir, INSTALL_RECORD_FILENAME), `${JSON.stringify(body, null, 2)}\n`);
}

/**
 * The record of the installation at `dir`, or `undefined` when there is none
 * this builder can use: absent, unreadable, invalid JSON, another version, or a
 * field that is not a non-empty string. The caller reports an unusable tree as
 * unverifiable either way — it cannot be trusted just because it is quiet.
 */
export function readInstallRecord(dir: string): InstallRecord | undefined {
  let text: string;
  try {
    text = readFileSync(join(dir, INSTALL_RECORD_FILENAME), 'utf8');
  } catch {
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;

  const record = parsed as Record<string, unknown>;
  if (record['version'] !== INSTALL_RECORD_VERSION) return undefined;
  const integrity = record['integrity'];
  const digest = record['digest'];
  if (typeof integrity !== 'string' || integrity === '') return undefined;
  if (typeof digest !== 'string' || digest === '') return undefined;

  return { integrity, digest };
}
