/**
 * Release addon discovery: lock entries of `source: 'release'` become
 * `ResolvedAddon`s read from `<workDir>/addons/<resource>`.
 *
 * Release addons are installed by `cybermp add` / `cybermp install` and pinned
 * in `cybermp.lock.json`; resolution never downloads anything. A lock entry the
 * builder cannot see, or cannot trust, fails the build rather than being
 * skipped — a silently missing addon changes what the server loads, and building
 * files nobody verified is worse. Both failures name `cybermp install`, which
 * restores the locked archive (and replaces content that no longer verifies).
 *
 * Verification has two halves, because the lock pins the archive and the
 * installation is a directory:
 *
 * 1. the install record written by `installRelease` (see `installRecord.ts`)
 *    must name the archive digest the lock entry carries;
 * 2. every file under the addon must still hash to the digest the record stored.
 *
 * The result is `kind: 'prebuilt'` (`source: 'release'`): an archive ships the
 * files to copy. `version` and `requires` come from the installed package's own
 * marker; `name` is the resource name the lock entry is keyed by — the name the
 * addon was installed as. That key must equal the package's `cybermp.resource`
 * too: a hand-edited lock key that names another resource is
 * `addons.name-mismatch`, because the installation no longer matches what the
 * lock records.
 *
 * Errors: `addons.missing-release` when the directory is absent, `addons.stat`
 * when it cannot be inspected, `addons.outside-root` when it resolves outside
 * the work directory, `addons.integrity` when the record is missing,
 * names another archive or the files changed, `addons.name-mismatch` when the
 * marker names another resource, `lock.incomplete` when the entry
 * has no `integrity` to verify against, and the addon package's own error
 * (`package.bad-json`, `package.missing-marker`, …) with the directory named for
 * a malformed marker.
 */
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { AddonError, type AddonPackage, readAddonPackage } from '@cybermp-community/addon';
import { BuilderError } from '../errors.js';
import { readInstallRecord } from './installRecord.js';
import { readLock, type LockEntry } from './lock.js';
import { hashAddonDirectory } from './sources/path.js';
import type { ResolvedAddon } from './types.js';

/** The hint every release-state error carries: restore it from the lock. */
const INSTALL_HINT = 'run `cybermp install` to restore it from cybermp.lock.json';

/**
 * Resolve every `release` entry of the project's lock, sorted by resource name
 * for a deterministic order independent of the lock file's key order.
 *
 * `workDir` is the project's build work directory (absolute, as
 * `ProjectConfig.workDir` provides it); addons live under `<workDir>/addons/`.
 */
export async function resolveReleaseAddons(
  root: string,
  workDir: string,
): Promise<ResolvedAddon[]> {
  const lock = readLock(root);
  const addons: ResolvedAddon[] = [];

  for (const name of Object.keys(lock.addons).sort()) {
    const entry = lock.addons[name];
    if (entry === undefined || entry.source !== 'release') continue;
    addons.push(await resolveReleaseAddon(name, entry, join(workDir, 'addons', name), workDir));
  }

  return addons;
}

/**
 * Verify the installation at `dir` against `entry` and return the archive
 * digest it proves. Throws the `addons.*` / `lock.*` codes of the module
 * comment, so the build can fail on it and `install` can repair on it.
 *
 * `workDir` is the project's build work directory. The installation's real path
 * must stay inside it, exactly as a local addon must stay inside the project
 * root (`addons.outside-root`): an installation replaced by a symlink to some
 * other tree must not be able to make the build copy files from outside the
 * project.
 */
export async function verifyReleaseInstall(
  name: string,
  dir: string,
  entry: LockEntry,
  workDir: string,
): Promise<string> {
  if (!isDirectory(dir)) {
    throw new BuilderError(
      'addons.missing-release',
      `the release addon \`${name}\` is not installed at \`${dir}\`; ${INSTALL_HINT}`,
    );
  }

  const installedDir = containedDirectory(name, dir, workDir);

  if (entry.integrity === undefined) {
    throw new BuilderError(
      'lock.incomplete',
      `the release lock entry \`${name}\` has no \`integrity\`; re-add it with \`cybermp add\``,
    );
  }

  const record = readInstallRecord(dir);
  if (record === undefined) {
    throw new BuilderError(
      'addons.integrity',
      `the installation of \`${name}\` at \`${dir}\` carries no usable install record; ` +
        INSTALL_HINT,
    );
  }

  if (record.integrity !== entry.integrity) {
    throw new BuilderError(
      'addons.integrity',
      `\`${name}\` was installed from ${record.integrity}, but cybermp.lock.json records ` +
        `${entry.integrity}; ${INSTALL_HINT}`,
    );
  }

  const digest = await hashAddonDirectory(installedDir);
  if (digest !== record.digest) {
    throw new BuilderError(
      'addons.integrity',
      `the files installed for \`${name}\` at \`${dir}\` hash to ${digest}, but the ` +
        `installation recorded ${record.digest}; ${INSTALL_HINT}`,
    );
  }

  return entry.integrity;
}

/** One verified release addon, with its package marker read from the tree. */
async function resolveReleaseAddon(
  name: string,
  entry: LockEntry,
  dir: string,
  workDir: string,
): Promise<ResolvedAddon> {
  const integrity = await verifyReleaseInstall(name, dir, entry, workDir);
  const addon = readPackage(dir);

  // The lock key is the resource name the project loads, and it is also the
  // directory the install lives in; the package's own marker is the authority
  // on what the addon materializes as. If the two disagree, rendering would
  // write `resources/<key>` while the manifest describes another resource, so
  // the mismatch is refused as `addons.name-mismatch` — the lock and the
  // package disagree about the name, which is not a hash problem.
  if (addon.resource !== name) {
    throw new BuilderError(
      'addons.name-mismatch',
      `the release addon locked as \`${name}\` is installed from a package whose ` +
        `\`cybermp.resource\` is \`${addon.resource}\`; the lock and the installation disagree — ` +
        INSTALL_HINT,
    );
  }

  return {
    name,
    dir,
    version: addon.version,
    source: 'release',
    requires: addon.requires,
    kind: 'prebuilt',
    integrity,
    resolved: entry.resolved,
  };
}

/** True when `path` is a directory (a broken symlink is not). */
function isDirectory(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
  } catch (error) {
    throw new BuilderError('addons.stat', `cannot inspect \`${path}\`: ${errorMessage(error)}`);
  }
}

/**
 * `dir`'s real path, refused with `addons.outside-root` when it leaves
 * `workDir`.
 *
 * `statSync` follows a symlinked directory, so an installation swapped for a
 * link to `/somewhere/else` would otherwise verify and hash a tree the project
 * does not own. The check is the release counterpart of the local addon
 * screen's realpath containment.
 */
function containedDirectory(name: string, dir: string, workDir: string): string {
  let realWorkDir: string;
  let realDir: string;
  try {
    realWorkDir = realpathSync(workDir);
    realDir = realpathSync(dir);
  } catch (error) {
    throw new BuilderError('addons.stat', `cannot inspect \`${dir}\`: ${errorMessage(error)}`);
  }

  if (!isInside(realWorkDir, realDir)) {
    throw new BuilderError(
      'addons.outside-root',
      `the release addon \`${name}\` at \`${dir}\` resolves outside the work directory ` +
        `\`${realWorkDir}\`; reinstall it with \`cybermp install\``,
    );
  }
  return realDir;
}

/**
 * True when `target` is `root` or a descendant of it. `path.relative` returns
 * an absolute path for a different Windows drive, hence both checks.
 */
function isInside(root: string, target: string): boolean {
  const path = relative(root, target);
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`));
}

/** The addon package of `dir`, with the addon's own code and the directory named. */
function readPackage(dir: string): AddonPackage {
  try {
    return readAddonPackage(dir);
  } catch (error) {
    if (error instanceof AddonError) {
      // Keep the addon package's code but add the directory: the raw message
      // describes the marker, not which addon carries it.
      const prefix = `${error.code}: `;
      const detail = error.message.startsWith(prefix)
        ? error.message.slice(prefix.length)
        : error.message;
      throw new AddonError(error.code, `in \`${dir}\`: ${detail}`);
    }
    throw error;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
