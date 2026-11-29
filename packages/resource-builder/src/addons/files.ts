/**
 * Expansion of a manifest's `file` patterns, shared by materialization and
 * redscript collection.
 *
 * Both stages have to agree on what a manifest ships: if materialization
 * expands globs while the collector treats them as literals, an addon with
 * `file = ["scripts/*.reds"]` ships scripts that never get compiled. This is
 * the one place a `file` pattern is resolved, so the two cannot drift.
 *
 * The screen is the same for every pattern, whatever the area: an absolute
 * path or a `..` segment would reach outside the addon and is refused before
 * anything is read from disk, and every match is resolved through
 * `realpath` so a symlink cannot smuggle a file from outside the package.
 * Matches below a `node_modules` directory are skipped rather than refused:
 * that subtree is an installed dependency tree (pnpm links it to a store
 * outside the package), never content the addon ships.
 * Broken symlinks are skipped — a glob legitimately matches them, and there is
 * nothing to copy or compile.
 *
 * Errors are reported under the caller's area: `<area>.path-outside` for a
 * pattern or match that leaves the addon, `<area>.bad-pattern` for a glob the
 * platform rejects, `<area>.addon-missing` for an addon root that cannot be
 * resolved, and `<area>.read` for a match that exists but cannot be inspected.
 */
import { globSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { BuilderError } from '../errors.js';

/** One file matched by a `file` pattern. */
export interface ExpandedFile {
  /** Path relative to the addon root, as matched by the glob. */
  path: string;
  /** Real path, verified to be inside the addon root. */
  real: string;
}

/**
 * Expand one `file` pattern inside `addonRoot`, returning every match that
 * stays inside it, sorted for a deterministic order.
 *
 * `area` prefixes the error codes (`materialize`, `redscripts`), so each stage
 * keeps its own stable namespace while sharing the rules.
 */
export function expandFilePattern(
  addonRoot: string,
  pattern: string,
  area: string,
): ExpandedFile[] {
  const safe = manifestPath(pattern, 'file', area);
  const root = realRoot(addonRoot, area);

  let matches: string[];
  try {
    matches = globSync(safe, { cwd: root }).sort(compareStrings);
  } catch (error) {
    throw new BuilderError(
      `${area}.bad-pattern`,
      `\`file\` pattern \`${pattern}\` is not a valid glob: ${errorMessage(error)}`,
    );
  }

  const files: ExpandedFile[] = [];
  const seen = new Set<string>();
  for (const match of matches) {
    // `globSync` returns the platform separator; every consumer compares these
    // paths against `/`-separated manifest strings, so normalize once here —
    // on Windows `browser\index.html` must read as `browser/index.html`.
    const path = match.split(sep).join('/');
    // `node_modules` is installation state, never shipped content: a pnpm
    // install links every dependency to a store outside the package, so the
    // template glob `./browser/**/*` matches links that resolve outside the
    // addon and would fail the stage with `path-outside`. Skipping the subtree
    // here fixes materialization, redscript collection and pack at once.
    if (hasNodeModulesSegment(path)) continue;
    if (seen.has(path)) continue;
    seen.add(path);

    const real = realMatch(root, path, area);
    if (real === undefined) continue;
    if (!isInside(root, real)) {
      throw new BuilderError(
        `${area}.path-outside`,
        `\`file\` pattern \`${pattern}\` matches \`${path}\`, which resolves outside the addon ` +
          `directory \`${root}\`; paths must stay inside the addon package`,
      );
    }
    files.push({ path, real });
  }
  return files;
}

/**
 * Normalize one manifest path to a relative POSIX path.
 *
 * The screen is lexical and runs before anything is read from disk: an
 * absolute path or a `..` segment would let a manifest copy an arbitrary file
 * into the resources dir. A Windows-authored `\` is a separator on any host, so
 * the same manifest behaves identically everywhere.
 */
export function manifestPath(value: string, key: string, area: string): string {
  const posix = value.replace(/\\/g, '/');
  if (isAbsolute(value) || /^[a-zA-Z]:\//.test(posix) || posix.startsWith('//')) {
    throw pathOutside(area, key, value, 'is absolute');
  }

  const segments = posix.split('/').filter((segment) => segment !== '' && segment !== '.');
  if (segments.length === 0) {
    throw pathOutside(area, key, value, 'names no file');
  }
  if (segments.includes('..')) {
    throw pathOutside(area, key, value, 'escapes the addon');
  }
  return segments.join('/');
}

/**
 * True when `value` has a `node_modules` path segment.
 *
 * Manifest paths are compared with `/`, so a Windows separator is normalized
 * first. A dependency tree is installed, not authored: nothing below
 * `node_modules` is content a package ships.
 */
export function hasNodeModulesSegment(value: string): boolean {
  return value.replace(/\\/g, '/').split('/').includes('node_modules');
}

/** Real path of the addon root, shared by every pattern of that addon. */
function realRoot(addonRoot: string, area: string): string {
  try {
    return realpathSync(addonRoot);
  } catch (error) {
    throw new BuilderError(
      `${area}.addon-missing`,
      `cannot resolve addon directory \`${addonRoot}\`: ${errorMessage(error)}`,
    );
  }
}

/**
 * Real path of one match, or undefined when it is a broken symlink. Glob
 * matches are optional by nature — a directory or a dangling link is simply
 * not a file the addon ships.
 */
function realMatch(root: string, match: string, area: string): string | undefined {
  try {
    return realpathSync(join(root, match));
  } catch (error) {
    if (isErrno(error, 'ENOENT') || isErrno(error, 'ENOTDIR')) return undefined;
    throw new BuilderError(
      `${area}.read`,
      `cannot resolve \`file\` match \`${match}\` in addon \`${root}\`: ${errorMessage(error)}`,
    );
  }
}

/** True when `match` names an existing regular file, not a directory. */
export function isFileMatch(file: ExpandedFile): boolean {
  try {
    return statSync(file.real).isFile();
  } catch {
    return false;
  }
}

function pathOutside(area: string, key: string, value: string, reason: string): BuilderError {
  return new BuilderError(
    `${area}.path-outside`,
    `\`${key}\` \`${value}\` ${reason}; paths must stay inside the addon package`,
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
