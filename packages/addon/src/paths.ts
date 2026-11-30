/**
 * Path and glob validation for a manifest that lives inside an addon package.
 *
 * Every path in `resource.toml` is relative to the package root
 * (`dir`). A path may never be absolute and may never escape the package,
 * neither lexically (`..`) nor through a symlink; scripts and a local
 * `cef_url` must exist and be regular files. A remote `cef_url`
 * (`http://`/`https://`) names no file and is never touched on disk.
 *
 * `file` entries are glob patterns: they must stay inside the package, but a
 * pattern that simply matches nothing is a warning — the builder decides
 * whether a resource may ship without assets. A match that is a directory (or
 * any other non-regular file) is likewise only a warning, since a broad glob
 * legitimately sweeps up directories. A pattern that names the package root
 * itself (`.`, `./`) names no file the package can ship and is an error, the
 * same answer the builder gives. Every problem is reported as an
 * {@link Issue} with a stable `area.reason` code so the aggregate validator and
 * `cybermp check` can print and classify it without parsing prose.
 *
 * The function is total: a missing package root or a malformed glob comes back
 * as an issue, never as a throw, so a caller can always render the whole list.
 */
import { globSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import {
  SCRIPT_KEYS,
  filePatterns,
  isRemoteCefUrl,
  scriptList,
  type ResourceManifest,
} from './manifest.js';

/** One problem found by a validation pass. */
export interface Issue {
  /** Stable code of the form `area.reason`, e.g. `path.missing`. */
  code: string;
  level: 'error' | 'warning';
  /** Human-readable description; the code is not repeated here. */
  message: string;
  /** The manifest value the issue is about, verbatim. */
  path?: string;
}

/** A path outside the package root, either lexically or through a symlink. */
export const PATH_OUTSIDE_PACKAGE = 'path.outside-package';
/** A path that does not exist, is not a regular file, or is a broken link. */
export const PATH_MISSING = 'path.missing';
/** A `file` glob that matched nothing. */
export const FILE_PATTERN_EMPTY = 'file.pattern-empty';
/** A `file` glob match that is a directory, a socket, or another non-file. */
export const FILE_PATTERN_NOT_FILE = 'file.pattern-not-file';
/** A `file` glob the globber refused to interpret. */
export const PATH_BAD_PATTERN = 'path.bad-pattern';

/**
 * Validate every path of `manifest` against the package rooted at `dir`.
 *
 * Returns one issue per offending value, in manifest order: scripts
 * (`client_script`, `server_script`, `shared_script`), then `cef_url`, then the
 * `file` patterns. An issue never stops the pass, so a caller sees the whole
 * list at once.
 *
 * A missing `dir` yields a single `path.missing` issue and nothing else — there
 * is nothing to validate against.
 *
 * `kind` is `'source'` when the addon is built from sources: its scripts are
 * build outputs and are therefore screened only lexically (relative, inside the
 * package), never checked for existence — the build entry is checked by the
 * aggregate validator instead. For a `'prebuilt'` addon (or when `kind` is
 * absent) scripts must exist and be regular files, as today.
 */
export function checkManifestPaths(
  dir: string,
  manifest: ResourceManifest,
  kind?: 'source' | 'prebuilt',
): Issue[] {
  const root = resolvePackageRoot(dir);
  if (typeof root !== 'string') return [root];

  const issues: Issue[] = [];

  for (const key of SCRIPT_KEYS) {
    for (const value of scriptList(manifest, key)) {
      if (kind === 'source') {
        issues.push(...checkScriptReference(value, key));
      } else {
        issues.push(...checkFile(root, value, key));
      }
    }
  }

  const cefUrl = manifest.cef_url;
  if (cefUrl !== undefined && !isRemoteCefUrl(cefUrl)) {
    issues.push(...checkFile(root, cefUrl, 'cef_url'));
  }

  for (const pattern of filePatterns(manifest)) {
    issues.push(...checkPattern(root, pattern));
  }

  return issues;
}

/** `realpathSync` of the package root, or the `path.missing` issue for it. */
function resolvePackageRoot(dir: string): string | Issue {
  try {
    return realpathSync(dir);
  } catch {
    return {
      code: PATH_MISSING,
      level: 'error',
      message: `addon directory \`${dir}\` does not exist`,
      path: dir,
    };
  }
}

/** Validate one script or local `cef_url` value. */
function checkFile(root: string, value: string, key: string): Issue[] {
  const rejection = rejectOutside(value, key);
  if (rejection !== undefined) return [rejection];

  const real = resolveReal(root, toPosix(value));
  if (real === undefined) {
    return [missing(key, value, 'does not exist')];
  }
  if (!isInside(root, real)) {
    return [outside(key, value, 'resolves outside the package')];
  }
  if (!isFile(real)) {
    return [missing(key, value, 'is not a file')];
  }
  return [];
}

/**
 * Lexical screen for a source addon's script: the file is produced by the
 * build, so it is not expected to exist in the package, but it must still be a
 * relative path that stays inside it. Existence is checked against the build
 * entry by the aggregate validator instead of here.
 */
function checkScriptReference(value: string, key: string): Issue[] {
  const rejection = rejectOutside(value, key);
  return rejection === undefined ? [] : [rejection];
}

/** Validate one `file` glob: stay inside the package, then match at least once. */
function checkPattern(root: string, pattern: string): Issue[] {
  const key = 'file';
  const rejection = rejectOutside(pattern, key);
  if (rejection !== undefined) return [rejection];

  // `.` (or `./`, or an empty pattern) names the package root itself, not a
  // file the package can ship. The builder refuses it too, so it is an error
  // here rather than a `file.pattern-not-file` warning that lets a broken
  // manifest pass the author's own check.
  const segments = toPosix(pattern)
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.');
  if (segments.length === 0) {
    return [
      {
        code: PATH_OUTSIDE_PACKAGE,
        level: 'error',
        message: `\`${key}\` \`${pattern}\` names the package root, not a file; name a file or a glob below it`,
        path: pattern,
      },
    ];
  }

  let matches: string[];
  try {
    matches = globSync(toPosix(pattern), { cwd: root }).map(toPosix);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return [
      {
        code: PATH_BAD_PATTERN,
        level: 'error',
        message: `\`file\` pattern \`${pattern}\` is not a valid glob: ${detail}`,
        path: pattern,
      },
    ];
  }

  // `node_modules` is installation state, never shippable content. A browser or
  // asset package legitimately has one next to its sources, and pnpm lays it out
  // with symlinks that resolve outside the package.
  const candidates = matches.filter((match) => !hasNodeModulesSegment(match));

  if (candidates.length === 0) {
    return [
      {
        code: FILE_PATTERN_EMPTY,
        level: 'warning',
        message: `\`file\` pattern \`${pattern}\` matches no files`,
        path: pattern,
      },
    ];
  }

  const issues: Issue[] = [];
  let files = 0;
  let firstDirectory: string | undefined;

  for (const match of candidates) {
    const real = resolveReal(root, match);
    if (real === undefined) {
      issues.push(missing(key, match, 'is a broken link'));
    } else if (!isInside(root, real)) {
      issues.push(outside(key, match, 'resolves outside the package'));
    } else if (isFile(real)) {
      files += 1;
    } else {
      firstDirectory ??= match;
    }
  }

  // A broad glob legitimately sweeps up directories; they are containers, not
  // shippable files. Warn once, and only when the pattern ships no regular file
  // at all, so a typo that makes the package carry nothing stays visible while
  // nested asset trees do not produce one warning per directory.
  if (files === 0 && firstDirectory !== undefined) {
    issues.push({
      code: FILE_PATTERN_NOT_FILE,
      level: 'warning',
      message: `\`file\` pattern \`${pattern}\` matches no regular files, only directories`,
      path: firstDirectory,
    });
  }
  return issues;
}

/** True when `value` carries a `node_modules` segment: installation state. */
function hasNodeModulesSegment(value: string): boolean {
  return toPosix(value)
    .split('/')
    .some((segment) => segment === 'node_modules');
}

/**
 * Lexical screen shared by files and patterns: an absolute path or a `..`
 * segment is rejected before anything is read from disk.
 */
function rejectOutside(value: string, key: string): Issue | undefined {
  if (isAbsolutePath(value)) {
    return outside(key, value, 'is absolute');
  }
  if (hasParentSegment(value)) {
    return outside(key, value, 'escapes the package');
  }
  return undefined;
}

/**
 * True when `value` is absolute on either platform: a Windows manifest may
 * arrive with a drive letter or a UNC prefix even on a POSIX host.
 */
function isAbsolutePath(value: string): boolean {
  return isAbsolute(value) || /^[a-zA-Z]:[\\/]/.test(value) || /^\\\\/.test(value);
}

/** True when any segment of `value` is exactly `..`. */
function hasParentSegment(value: string): boolean {
  return value.split(/[\\/]+/).includes('..');
}

/**
 * A manifest may be authored on Windows, so `\` is a separator even on a POSIX
 * host; `node:path` would otherwise treat `browser\index.html` as one literal
 * filename. Reported messages keep the value exactly as authored.
 */
function toPosix(value: string): string {
  return value.replace(/\\/g, '/');
}

/**
 * `realpathSync` of `value` under `root`, or `undefined` when the path or its
 * link target does not exist.
 */
function resolveReal(root: string, value: string): string | undefined {
  try {
    return realpathSync(resolve(root, value));
  } catch {
    return undefined;
  }
}

/** True when `target` is `root` itself or lies underneath it. */
function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  if (rel === '') return true;
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** True when the already-resolved path is a regular file. */
function isFile(real: string): boolean {
  try {
    return statSync(real).isFile();
  } catch {
    return false;
  }
}

function outside(key: string, value: string, reason: string): Issue {
  return {
    code: PATH_OUTSIDE_PACKAGE,
    level: 'error',
    message: `\`${key}\` \`${value}\` ${reason}; paths must stay inside the addon package`,
    path: value,
  };
}

function missing(key: string, value: string, reason: string): Issue {
  return {
    code: PATH_MISSING,
    level: 'error',
    message: `\`${key}\` \`${value}\` ${reason}`,
    path: value,
  };
}
