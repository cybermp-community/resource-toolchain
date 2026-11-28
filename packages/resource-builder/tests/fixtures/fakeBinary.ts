/**
 * Stand-ins for external programs: a Node script plus a launcher the host
 * platform can execute.
 *
 * A test that puts a POSIX shell script on `PATH` — or points an environment
 * variable such as `CYBERMP_REDSCRIPT_COMPILER` at one — passes on Linux and
 * macOS and fails on Windows, where nothing executes a shebang file: `spawn`
 * reports `EFTYPE` before the fake runs a single line. The launcher is therefore
 * per platform (an executable `#!/bin/sh` wrapper on POSIX, a `.cmd` shim on
 * Windows) and always runs the same `name.cjs` through the `node` on `PATH`.
 *
 * Both launchers forward the caller's arguments and inherit its environment, so
 * a fake can still assert on `process.argv`, `process.cwd()` and `process.env`.
 */
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';

const WINDOWS = process.platform === 'win32';

/**
 * Write `jsSource` as `<dir>/<name>.cjs` and return the launcher for this
 * platform: `<dir>/<name>` (mode 0o755) on POSIX, `<dir>/<name>.cmd` on Windows.
 *
 * The returned path is what a test puts on `PATH` (by its directory) or in the
 * variable the product reads. The script keeps its own name — the fake in
 * `fixtures/fake-redscript-cli.cjs` selects its behaviour from `argv[1]`'s
 * basename — so deriving the mode from the name still works after the wrapper.
 */
export function writeFakeBinary(dir: string, name: string, jsSource: string): string {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.cjs`), jsSource);

  if (WINDOWS) {
    // `%~dp0` is the shim's own directory (with a trailing separator), so the
    // .cjs is found next to the .cmd wherever the directory lives.
    const launcher = join(dir, `${name}.cmd`);
    writeFileSync(launcher, `@echo off\r\nnode "%~dp0${name}.cjs" %*\r\n`);
    return launcher;
  }

  const launcher = join(dir, name);
  writeFileSync(launcher, `#!/bin/sh\nexec node "$(dirname "$0")/${name}.cjs" "$@"\n`);
  chmodSync(launcher, 0o755);
  return launcher;
}

/**
 * Prepend `dir` to `PATH` and return the function that restores it.
 *
 * `path.delimiter` is `;` on Windows and `:` elsewhere — a hard-coded `:`
 * builds a single unusable entry on Windows. The restore puts back the exact
 * string that was there before, including an absent `PATH`.
 */
export function prependToPath(dir: string): () => void {
  const previous = process.env.PATH;
  process.env.PATH = previous === undefined ? dir : `${dir}${delimiter}${previous}`;
  return () => {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  };
}
