/**
 * Watch filtering: which project paths a change notification can affect.
 *
 * The watcher sees everything under the project, including directories that
 * are never build inputs and change constantly while a build runs. Rebuilding
 * for a `node_modules` write or our own `dist` output turns watch mode into a
 * loop, so filtering happens before the change reaches the coalescer.
 *
 * The comparison is deliberately structural rather than a substring test: a
 * directory named `distribution` is a normal source folder, while a `dist`
 * segment at any depth is generated output. Separators are normalized first so
 * the same rule holds for watcher output on Windows and POSIX.
 */
const IGNORED_SEGMENTS = new Set(['node_modules', '.git', 'browser', 'dist', '.cybermp']);

/**
 * True when a project-relative path is generated, vendored or outside the
 * addon sources.
 *
 * A path is ignored when any segment is a dependency, repository, browser
 * realm, build-output or tool-metadata directory, and when a `types` directory
 * is directly followed by `generated` (the generated declaration output).
 * Redscript sources (`.reds`) and every other asset stay watched.
 */
export function isIgnoredWatchPath(relativePath: string): boolean {
  const segments = relativePath
    .replace(/\\/g, '/')
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.');

  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!.toLowerCase();
    if (IGNORED_SEGMENTS.has(segment)) return true;
    if (segment === 'types' && segments[index + 1]?.toLowerCase() === 'generated') {
      return true;
    }
  }

  return false;
}
