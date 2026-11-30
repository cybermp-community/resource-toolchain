/**
 * The browser (CEF) half of a local addon's build.
 *
 * A source addon may ship a `browser/` directory. Some addons author it as a
 * static page, others compile it (Vue + Vite in the template) with a command of
 * their own. The command is run in `<addon>/browser` with a shell, and the
 * directory it emits (`dist` by default) is copied to `<out>/<name>/browser`.
 * Without a command the authored directory is the artifact and is copied as it
 * is.
 *
 * The command comes from `cybermp.build.browser.build` when declared. When it
 * is not, a `scripts.build` in `<addon>/browser/package.json` is run through the
 * package manager detected for that directory: a browser-local `packageManager`
 * field or lockfile wins, otherwise the enclosing project's declaration or
 * lockfile, otherwise npm. A generated pnpm/npm workspace declares its manager
 * at the root and says nothing in the browser package, so it must still build
 * with the workspace manager. An addon building with another manager declares
 * the command explicitly, since only the addon knows how its dependencies are
 * installed.
 *
 * With `verbose` the command's stdout and stderr are forwarded live to stderr,
 * one whole line at a time (through the reporter's `trace` hook when it has
 * one), while the captured tail still feeds a failure message. UTF-8 chunks
 * are decoded as a stream, so a multi-byte character split across chunks is
 * not mangled.
 *
 * The command is bounded: `cybermp.build.browser.timeout` (milliseconds,
 * default 600000) caps how long it may run, so a build command that is really a
 * watch server cannot hang the CLI. On expiry the whole process tree is
 * signalled, and the call waits until the tree is gone or SIGKILL has been
 * sent, so no part of the command survives the build.
 *
 * Errors: a command that exits non-zero, cannot start or times out is
 * `build.browser-failed`, a command that exits zero but leaves no `dist`
 * directory is `build.browser-dist` (otherwise the failure would present as a
 * missing UI at runtime), a `dist` that leaves the browser directory or a
 * malformed `browser` block is `build.bad-config`, an uninspectable browser
 * directory is `build.browser-read`, and a failed copy is `build.copy`.
 */
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { cp, mkdir, readFile, rm, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { BrowserBuildConfig } from '@cybermp-community/addon';
import { hasNodeModulesSegment } from '../addons/files.js';
import { findPackageManager } from '../addons/sources/npm.js';
import { BuilderError } from '../errors.js';
import { lineWriter } from '../lines.js';
import type { ProgressReporter } from '../progress.js';

/** The authored browser app, relative to the addon root. */
export const BROWSER_DIR = 'browser';

/** Directory the browser build emits when `browser.dist` is not set. */
export const DEFAULT_BROWSER_DIST = 'dist';

/** How long a browser build command may run when `browser.timeout` is not set. */
export const DEFAULT_BROWSER_TIMEOUT = 600_000;

/** How long a timed-out command gets to exit after SIGTERM before SIGKILL. */
const KILL_GRACE_MS = 5000;

/** How often a timed-out command's process group is checked for survivors. */
const KILL_POLL_MS = 100;

/** Cap on captured build output; a minifier can be chatty. */
const MAX_OUTPUT = 10 * 1024 * 1024;

/** How much of a failed command's output ends up in the error message. */
const MAX_DETAIL = 2000;

/** Options for {@link runBrowserBuild}. */
export interface BrowserBuildOptions {
  /** Stream the build command's stdout and stderr to stderr as it runs. */
  verbose?: boolean;
  /** Reporter whose `trace` receives streamed lines without breaking a live line. */
  progress?: ProgressReporter;
  /**
   * Project root used when the browser package declares no manager of its own.
   * Omitted by embedders that only know the addon directory; the npm default
   * then applies.
   */
  projectRoot?: string;
}

/**
 * Produce `<resourceDir>/browser` from the `browser/` directory of `addonDir`.
 *
 * `resourceDir` is the addon's own output directory (`<out>/<name>`), not the
 * resources directory. A missing `browser/` directory is not an error: the
 * addon simply has no browser UI and `<resourceDir>/browser` is left untouched,
 * since materialization never writes one for a source addon.
 */
export async function runBrowserBuild(
  addonDir: string,
  resourceDir: string,
  browser: BrowserBuildConfig | undefined,
  options: BrowserBuildOptions = {},
): Promise<void> {
  const root = resolve(addonDir);
  const browserDir = join(root, BROWSER_DIR);
  if (!(await isDirectory(browserDir))) return;

  const target = join(resolve(resourceDir), BROWSER_DIR);
  const command = browser?.build ?? (await packageBuildScript(browserDir, options.projectRoot));

  if (command === undefined) {
    await copyDirectory(browserDir, target);
    return;
  }

  await runCommand(
    command,
    browserDir,
    root,
    browser?.timeout ?? DEFAULT_BROWSER_TIMEOUT,
    options,
  );

  const dist = distDirectory(browserDir, browser?.dist);
  if (!(await isDirectory(dist))) {
    throw new BuilderError(
      'build.browser-dist',
      `browser build command \`${command}\` in \`${browserDir}\` succeeded ` +
        `but did not create \`${dist}\``,
    );
  }
  await copyDirectory(dist, target);
}

/**
 * The `scripts.build` of the browser app, rendered as a command, or undefined
 * when the app has no package.json or no build script (the static case).
 *
 * The script is run through the package manager the browser app itself
 * declares — `<pm> run build` — because that is the manager whose lockfile and
 * node_modules layout the app was installed with. A generated browser package
 * declares nothing: the manager lives at the project root, so that declaration
 * or lockfile is the next source, and npm is the last default. The validation
 * is unchanged: a build script that is not a non-empty string is still
 * `build.bad-config`.
 */
async function packageBuildScript(
  browserDir: string,
  projectRoot: string | undefined,
): Promise<string | undefined> {
  const file = join(browserDir, 'package.json');
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return undefined;
    throw new BuilderError('build.bad-config', `cannot read \`${file}\`: ${message(error)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new BuilderError('build.bad-config', `invalid JSON in \`${file}\`: ${message(error)}`);
  }

  const scripts = isRecord(parsed) ? parsed['scripts'] : undefined;
  const build = isRecord(scripts) ? scripts['build'] : undefined;
  if (build === undefined) return undefined;
  if (typeof build !== 'string' || build.trim() === '') {
    throw new BuilderError(
      'build.bad-config',
      `\`scripts.build\` in \`${file}\` must be a non-empty string`,
    );
  }
  const manager =
    findPackageManager(browserDir) ??
    (projectRoot === undefined ? undefined : findPackageManager(projectRoot)) ??
    'npm';
  return `${manager} run build`;
}

/** Resolve `browser.dist`, refusing a path that leaves the browser directory. */
function distDirectory(browserDir: string, dist: string | undefined): string {
  const configured = dist ?? DEFAULT_BROWSER_DIST;
  const resolved = resolve(browserDir, configured);
  const path = relative(browserDir, resolved);
  if (path !== '' && (isAbsolute(path) || path === '..' || path.startsWith(`..${sep}`))) {
    throw new BuilderError(
      'build.bad-config',
      `\`cybermp.build.browser.dist\` must stay inside \`browser/\`, ` +
        `got ${JSON.stringify(configured)}`,
    );
  }
  return resolved;
}

/**
 * Run `command` in `browserDir` through a shell, the way a package manager runs
 * a script. Output is captured so a failure can quote the command's own message
 * and, with `options.verbose`, forwarded live to stderr one whole line at a
 * time. The reporter's `trace` is preferred when it has one, so a live progress
 * frame is ended and restored around the line; without it (and without a
 * reporter) the line goes straight to stderr.
 *
 * The command is bounded by `timeoutMs`; on expiry the whole process tree is
 * signalled (SIGTERM, then SIGKILL after {@link KILL_GRACE_MS}). The promise
 * settles only once the tree is gone or SIGKILL has been sent, and the
 * escalation timer stays referenced, so a build that ignores SIGTERM cannot
 * outlive the call and Node cannot exit before the escalation is delivered.
 * A line the command left without a trailing newline is flushed when the
 * stream closes, including after a timeout.
 */
function runCommand(
  command: string,
  browserDir: string,
  addonDir: string,
  timeoutMs: number,
  options: BrowserBuildOptions,
): Promise<void> {
  const verbose = options.verbose === true;
  const writeLine = (line: string): void => {
    if (options.progress?.trace !== undefined) options.progress.trace(line);
    else process.stderr.write(`${line}\n`);
  };

  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(command, {
      cwd: browserDir,
      shell: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      // Its own process group, so a timeout takes down the shell and whatever it
      // started (package manager, compiler, dev server), not just the shell.
      detached: process.platform !== 'win32',
    });
    const { pid } = child;

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut: BuilderError | undefined;
    let timeout: NodeJS.Timeout | undefined;
    let escalation: NodeJS.Timeout | undefined;
    let poll: NodeJS.Timeout | undefined;
    const outLines = verbose ? lineWriter(writeLine) : undefined;
    const errLines = verbose ? lineWriter(writeLine) : undefined;

    const flushLines = (): void => {
      outLines?.flush();
      errLines?.flush();
    };

    const finish = (error?: BuilderError): void => {
      if (settled) return;
      settled = true;
      flushLines();
      clearTimeout(timeout);
      clearTimeout(escalation);
      clearInterval(poll);
      if (error === undefined) resolveRun();
      else rejectRun(error);
    };

    timeout = setTimeout(() => {
      timedOut = new BuilderError(
        'build.browser-failed',
        `browser build command \`${command}\` in \`${browserDir}\` (addon \`${addonDir}\`) ` +
          `timed out after ${timeoutMs} ms`,
      );
      signalTree(child, pid, 'SIGTERM');

      escalation = setTimeout(() => {
        signalTree(child, pid, 'SIGKILL');
        finish(timedOut);
      }, KILL_GRACE_MS);

      // Most trees die on SIGTERM: settle as soon as the group is empty instead
      // of always waiting out the grace period. The poll is unref'd so the
      // escalation timer is what keeps the loop alive while a kill is pending.
      poll = setInterval(() => {
        if (!isTreeAlive(child, pid)) finish(timedOut);
      }, KILL_POLL_MS);
      poll.unref();
    }, timeoutMs);

    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      stdout = tail(stdout + chunk, MAX_OUTPUT);
      outLines?.write(chunk);
    });
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = tail(stderr + chunk, MAX_OUTPUT);
      errLines?.write(chunk);
    });

    child.on('error', (error) => {
      finish(
        new BuilderError(
          'build.browser-failed',
          `browser build command \`${command}\` in \`${browserDir}\` could not start: ` +
            error.message,
        ),
      );
    });

    child.on('close', (code, signal) => {
      // A command that ended without a trailing newline still wrote a line.
      flushLines();
      if (settled) return;
      if (timedOut !== undefined) {
        // The shell is gone; a grandchild that ignored SIGTERM keeps the group
        // alive, and the poll / SIGKILL escalation settles the call instead.
        if (!isTreeAlive(child, pid)) finish(timedOut);
        return;
      }
      if (code === 0) {
        finish();
        return;
      }
      const how = code === null ? `signal ${signal ?? 'unknown'}` : `exit code ${code}`;
      finish(
        new BuilderError(
          'build.browser-failed',
          `browser build command \`${command}\` in \`${browserDir}\` failed (${how}): ` +
            `${commandOutput(stderr, stdout)}`,
        ),
      );
    });
  });
}

/** True while the command — on POSIX, its whole process group — still exists. */
function isTreeAlive(child: ChildProcess, pid: number | undefined): boolean {
  if (process.platform === 'win32' || pid === undefined) {
    return child.exitCode === null && child.signalCode === null;
  }
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

function signalTree(
  child: ChildProcess,
  pid: number | undefined,
  signal: NodeJS.Signals,
): void {
  if (process.platform === 'win32') {
    // Windows has no process groups. `child.kill` stops the shell but leaves
    // the package manager and its children holding the browser directory, so a
    // timed-out build cannot be cleaned up. `taskkill /T` takes the whole tree.
    if (pid !== undefined) {
      const result = spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      if (result.error === undefined && result.status === 0) return;
    }
    try {
      child.kill(signal);
    } catch {
      // Already gone.
    }
    return;
  }
  try {
    // `detached` made the child a group leader, so -pid is its tree.
    if (pid === undefined) child.kill(signal);
    else process.kill(-pid, signal);
  } catch {
    // Already gone, or the group was never created: nothing left to signal.
  }
}

async function copyDirectory(from: string, to: string): Promise<void> {
  try {
    await rm(to, { recursive: true, force: true });
    await mkdir(dirname(to), { recursive: true });
    // A static `browser/` is copied as it is, but an installed dependency tree
    // is not part of the artifact: `node_modules` holds a pnpm store symlink
    // (or a whole dependency tree) that must not end up in the resources dir.
    await cp(from, to, {
      recursive: true,
      filter: (source) => !hasNodeModulesSegment(relative(from, source)),
    });
  } catch (error) {
    throw new BuilderError('build.copy', `cannot copy \`${from}\` to \`${to}\`: ${message(error)}`);
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch (error) {
    if (isErrno(error, 'ENOENT') || isErrno(error, 'ENOTDIR')) return false;
    throw new BuilderError('build.browser-read', `cannot inspect \`${path}\`: ${message(error)}`);
  }
}

/** Keep the end of captured output: that is where the failure is reported. */
function tail(text: string, limit: number): string {
  return text.length > limit ? text.slice(-limit) : text;
}

/** stderr when the command wrote any, else stdout, else a placeholder. */
function commandOutput(stderr: string, stdout: string): string {
  const detail = nonEmpty(stderr) ?? nonEmpty(stdout) ?? '';
  return detail === '' ? 'no output' : tail(detail, MAX_DETAIL);
}

function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text === '' ? undefined : text;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === code
  );
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
