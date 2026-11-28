/**
 * Local addon discovery: expand `addons.local` globs and read each directory's
 * `cybermp` package marker.
 *
 * A glob may match files as well as directories (`addons/*` also sees a README),
 * so anything that is not a directory is ignored. Every directory that is kept
 * must be a valid addon: a directory without a `cybermp.resource` marker, or
 * with a malformed marker, fails with the addon package's own error code rather
 * than being skipped, because a silently missing addon is much harder to debug
 * than a failed build.
 *
 * Returned directories are absolute real paths, so symlinked addons and
 * overlapping globs collapse to one entry.
 */
import { globSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { AddonError, type AddonPackage, readAddonPackage } from '@cybermp-community/addon';
import { BuilderError } from '../errors.js';
import type { ResolvedAddon } from './types.js';

/**
 * Resolve every local addon matching `patterns`.
 *
 * Globs are expanded relative to `root`. Non-directory matches are skipped,
 * duplicates (the same directory matched twice, directly or through a symlink)
 * are returned once, and the result is sorted by real path for a deterministic
 * order independent of the filesystem.
 *
 * Errors: glob expansion failures are `addons.glob`, stat/realpath failures are
 * `addons.stat` / `addons.realpath`, a matched directory whose real path leaves
 * the project root is `addons.outside-root`, and a matched directory that is not
 * a valid addon rethrows the addon package's error (`package.missing`,
 * `package.bad-json`, `package.missing-marker`, …) with the directory named in
 * the message.
 */
export async function resolveLocalAddons(
  root: string,
  patterns: string[],
): Promise<ResolvedAddon[]> {
  const projectRoot = resolve(root);
  if (patterns.length === 0) return [];

  const matches = globAddons(patterns, projectRoot);
  if (matches.length === 0) return [];

  const projectRealRoot = realDirectory(projectRoot);
  const seen = new Set<string>();
  const addons: ResolvedAddon[] = [];

  for (const match of matches) {
    const candidate = isAbsolute(match) ? match : join(projectRoot, match);
    if (!isDirectory(candidate)) continue;

    const dir = realDirectory(candidate);
    if (!isInside(projectRealRoot, dir)) {
      throw new BuilderError(
        'addons.outside-root',
        `addon directory \`${dir}\` resolves outside the project root \`${projectRealRoot}\``,
      );
    }
    if (seen.has(dir)) continue;
    seen.add(dir);

    const addon = readPackage(dir);
    addons.push({
      name: addon.resource,
      dir,
      version: addon.version,
      source: 'local',
      requires: addon.requires,
      kind: addon.build === false ? 'prebuilt' : 'source',
    });
  }

  return addons.sort((left, right) => (left.dir < right.dir ? -1 : left.dir > right.dir ? 1 : 0));
}

function globAddons(patterns: string[], cwd: string): string[] {
  try {
    // Sorted before stat/read so a broken addon fails the same way on every run.
    return [...new Set(globSync(patterns, { cwd }))].sort();
  } catch (error) {
    throw new BuilderError(
      'addons.glob',
      `cannot expand addon globs in \`${cwd}\`: ${errorMessage(error)}`,
    );
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
  } catch (error) {
    throw new BuilderError('addons.stat', `cannot inspect \`${path}\`: ${errorMessage(error)}`);
  }
}

function realDirectory(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    throw new BuilderError('addons.realpath', `cannot resolve \`${path}\`: ${errorMessage(error)}`);
  }
}

/**
 * True when `target` is `root` or a descendant of it. `path.relative` returns
 * an absolute path for a different Windows drive, hence both checks.
 */
function isInside(root: string, target: string): boolean {
  const path = relative(root, target);
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`));
}

function readPackage(dir: string): AddonPackage {
  try {
    return readAddonPackage(dir);
  } catch (error) {
    if (error instanceof AddonError) {
      // Keep the addon package's code but add the directory: the raw message
      // describes the marker, not which addon carries it.
      throw new AddonError(error.code, `in \`${dir}\`: ${errorDetail(error)}`);
    }
    throw error;
  }
}

/** Message without the `<code>: ` prefix the error type already adds. */
function errorDetail(error: AddonError): string {
  const prefix = `${error.code}: `;
  return error.message.startsWith(prefix) ? error.message.slice(prefix.length) : error.message;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
