/**
 * REDscript compilation: collect the `.reds` sources every addon ships, stage
 * them into one directory and compile them against the core baseline.
 *
 * `redscript-cli` stages its inputs into a single flat directory, so two
 * sources with the same file name cannot both be compiled — and which one won
 * would silently depend on addon order. Collection therefore refuses a name
 * that two sources share (`redscripts.collision`, naming both addons and both
 * original file names) instead of letting one shadow the other. The comparison
 * is case-insensitive: the compiler's module namespace and Windows filesystems
 * do not distinguish `Shared.reds` from `shared.reds`.
 *
 * Manifest `file` patterns are expanded by the shared `expandFilePattern`
 * helper — the same one materialization uses — so a glob such as
 * `scripts/*.reds` compiles exactly the files it ships, and a pattern or match
 * that escapes the addon is refused rather than resolved.
 *
 * Staging copies each source under a numeric name (`000000.reds`, `000001.reds`,
 * …) in a fresh `mkdtemp` directory under `<workDir>/redscripts`, which keeps
 * the compiler's input free of names that could carry characters it treats
 * specially, and keeps the addon packages untouched. The staged directory is
 * removed afterwards; only the log survives.
 *
 * The compiler is invoked as
 * `redscript-cli compile -s <staged> -b <baseline> -o <out>`. Its combined
 * output is always logged to `<workDir>/redscripts/compile.log` when there is
 * something to compile, so a failed build leaves the compiler's own diagnosis
 * behind. The exit code is authoritative; a zero exit is still a failure when
 * the output carries an explicit `error:` diagnostic, and never merely because
 * it contains the word "error" (a successful run may print "0 errors"). The run
 * is bounded by `timeoutMs` (ten minutes by default): on expiry the whole
 * process tree is signalled, escalated to SIGKILL, and the captured output is
 * written to the log before the call rejects — a hung compiler can neither
 * block the build nor leave no evidence.
 *
 * On success the output is checked for the `REDS` magic before it is copied
 * into `<outputDir>/final.redscripts`; anything else is `redscripts.output` and
 * is never published.
 *
 * `<outputDir>` is created only once there is something to write, and a run
 * that created it and then failed removes it again: a failed compile must not
 * leave an empty resource directory behind. A directory that already existed —
 * a rebuild — is left as it was, since the caller owns it.
 *
 * With no sources there is nothing to compile: the baseline is copied as-is
 * and no log is written. Whether the baseline exists at all is checked by the
 * caller (the build pipeline), not here. `baseline` is optional only for the
 * `baseline: 'none'` setting: then the invocation carries no `-b` and the
 * compiler decides whether it can compile without one.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, open, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { filePatterns, parseManifest } from '@cybermp-community/addon';
import { expandFilePattern, isFileMatch } from '../addons/files.js';
import { MANIFEST_FILENAME } from '../addons/materialize.js';
import type { ResolvedAddon } from '../addons/types.js';
import { BuilderError } from '../errors.js';

/** One `.reds` source: the addon that ships it and the absolute file path. */
export interface RedscriptSource {
  /** Resource name of the addon that owns the file. */
  addon: string;
  /** Absolute path of the `.reds` file. */
  file: string;
}

/** Options for {@link buildRedscripts}. */
export interface BuildRedscriptsOptions {
  /** Sources collected by {@link collectRedscripts}; empty copies the baseline. */
  sources: RedscriptSource[];
  /**
   * Compiled baseline (a `REDS` cache) the sources are compiled against.
   *
   * Omitted only for the `baseline: 'none'` project setting, where the core
   * sources are compiled without a precompiled bundle. `redscript-cli` 0.5.31
   * requires `-b`, so that mode needs a compiler that accepts a baseline-less
   * compile; the pinned compiler reports the missing bundle itself.
   */
  baseline?: string;
  /** Directory that receives `final.redscripts` and `resource.toml`. */
  outputDir: string;
  /**
   * Path of the `redscript-cli` binary to run. Required as soon as `sources` is
   * non-empty; a source-free run only copies the baseline, so the caller that
   * skips compiler resolution passes nothing.
   */
  compiler?: string;
  /** Build work directory; staging and the compile log live under `redscripts/`. */
  workDir: string;
  /** How long the compiler may run, in milliseconds; defaults to ten minutes. */
  timeoutMs?: number;
}

/** File name of the compiled cache inside the resource directory. */
export const REDSCRIPTS_FILENAME = 'final.redscripts';

/** How long a compiler run may take when `timeoutMs` is not given. */
export const DEFAULT_COMPILE_TIMEOUT = 600_000;

/** Subdirectory of the work directory that holds staging and the log. */
const WORK_SUBDIR = 'redscripts';

/** Name of the compiler log, relative to {@link WORK_SUBDIR}. */
export const LOG_FILENAME = 'compile.log';

/** Magic every compiled redscripts cache starts with. */
const MAGIC = 'REDS';

/** How long a timed-out compiler gets to exit after SIGTERM before SIGKILL. */
const KILL_GRACE_MS = 5000;

/** How often a timed-out compiler's process group is checked for survivors. */
const KILL_POLL_MS = 100;

/** Cap on captured compiler output; a diagnostic-heavy run is still bounded. */
const MAX_OUTPUT = 10 * 1024 * 1024;

/**
 * A textual failure marker for a compiler that exits zero but reports a
 * diagnostic. Deliberately narrow (`error:`), never a bare `error`: output such
 * as "0 errors" is success.
 */
const DIAGNOSTIC = /\berror\s*:/i;

/**
 * Collect every `.reds` file the addons' manifests reference, in addon order.
 *
 * Patterns are expanded by {@link expandFilePattern}, so globs and literal
 * paths behave exactly as they do during materialization, and a pattern or
 * match that resolves outside the addon is `redscripts.path-outside`.
 *
 * A name shared by two different files — compared case-insensitively — is
 * `redscripts.collision`; the compiler's flat staging directory would drop one
 * of them otherwise.
 *
 * Errors: an unreadable manifest is `redscripts.no-manifest`; manifest syntax
 * and shape errors keep the addon package's `manifest.*` codes; pattern and
 * containment failures are `redscripts.path-outside`, `redscripts.bad-pattern`,
 * `redscripts.addon-missing` and `redscripts.read`.
 */
export function collectRedscripts(addons: ResolvedAddon[]): RedscriptSource[] {
  const sources: RedscriptSource[] = [];
  const byName = new Map<string, Collected>();

  for (const addon of addons) {
    const manifest = readManifest(addon);
    for (const pattern of filePatterns(manifest)) {
      for (const match of expandFilePattern(addon.dir, pattern, 'redscripts')) {
        if (!match.path.endsWith('.reds')) continue;
        if (!isFileMatch(match)) continue;

        const name = basename(match.path);
        // Case-insensitive: the compiler's module namespace and Windows file
        // systems fold case, so `Shared.reds` and `shared.reds` are one name.
        const key = name.toLowerCase();
        const existing = byName.get(key);
        if (existing !== undefined) {
          // The same physical file reached twice (two patterns, or a symlink)
          // is one source, not a collision.
          if (existing.file === match.real) continue;
          throw collisionError(existing, addon.name, name, match.real);
        }

        byName.set(key, { addon: addon.name, name, file: match.real });
        sources.push({ addon: addon.name, file: match.real });
      }
    }
  }

  return sources;
}

/** A collected source plus the manifest name it was matched under. */
interface Collected {
  addon: string;
  name: string;
  file: string;
}

/** `redscripts.collision`, naming both addons, both file names and both paths. */
function collisionError(
  existing: Collected,
  addon: string,
  name: string,
  file: string,
): BuilderError {
  const detail =
    existing.name === name
      ? `both ship a redscript named \`${name}\``
      : `ship redscripts \`${existing.name}\` and \`${name}\`, whose names differ only by case`;
  return new BuilderError(
    'redscripts.collision',
    `addons \`${existing.addon}\` and \`${addon}\` ${detail} ` +
      `(${existing.file} and ${file}); redscript-cli stages every source in one directory, ` +
      'so rename one of them',
  );
}

/**
 * Compile `sources` against `baseline` into `outputDir`.
 *
 * Writes `<outputDir>/final.redscripts` and a `resource.toml` that lists it,
 * with `hotreload = false` (the cache is a build artifact, not something the
 * game reloads in place). The compile log is written under
 * `<workDir>/redscripts/compile.log` whenever sources were compiled.
 *
 * Errors: `redscripts.compile-failed` (non-zero exit, timeout, spawn failure,
 * or an explicit `error:` diagnostic) with the log path in the message,
 * `redscripts.output` (missing or non-`REDS` output), `redscripts.missing`
 * (a collected source that is no longer on disk), and `compiler.missing`
 * (sources to compile but no `redscript-cli` path).
 */
export async function buildRedscripts(opts: BuildRedscriptsOptions): Promise<void> {
  // Remember whether the directory is ours to create: a run that fails must
  // not leave the empty directory it just made. The caller may already have
  // claimed the name in the ownership registry, but the entry on disk is this
  // function's to withdraw, so a failed compile leaves nothing behind.
  const created = !(await exists(opts.outputDir));

  try {
    await publish(opts);
  } catch (error) {
    if (created) {
      await rm(opts.outputDir, { recursive: true, force: true }).catch(() => undefined);
    }
    throw error;
  }
}

/** Write the resource into `opts.outputDir`, creating it only when publishing. */
async function publish(opts: BuildRedscriptsOptions): Promise<void> {
  if (opts.sources.length === 0) {
    if (opts.baseline === undefined) {
      throw new BuilderError(
        'redscripts.baseline-missing',
        'there is nothing to compile and no baseline was given; set ' +
          '`redscripts.baseline` to `core` or a path',
      );
    }
    await mkdir(opts.outputDir, { recursive: true });
    await copyFile(opts.baseline, join(opts.outputDir, REDSCRIPTS_FILENAME));
    await writeManifest(opts.outputDir);
    return;
  }

  const compiler = opts.compiler;
  if (compiler === undefined) {
    // Only the caller can resolve one, and it resolves it exactly when sources
    // exist; reaching here means the two disagree about the work to do.
    throw new BuilderError(
      'compiler.missing',
      `there are ${opts.sources.length} redscript source${opts.sources.length === 1 ? '' : 's'} ` +
        'to compile but no `redscript-cli` was resolved',
    );
  }

  const timeoutMs = opts.timeoutMs ?? DEFAULT_COMPILE_TIMEOUT;
  const workDir = join(opts.workDir, WORK_SUBDIR);
  await mkdir(workDir, { recursive: true });
  const staged = await mkdtemp(join(workDir, 'stage-'));
  const logPath = join(workDir, LOG_FILENAME);

  try {
    await stageSources(opts.sources, staged);

    const output = join(staged, REDSCRIPTS_FILENAME);
    const args = ['compile', '-s', staged];
    // `baseline: 'none'` compiles without a bundle; redscript-cli then reports
    // the missing `-b` itself, with the log path in the build error.
    if (opts.baseline !== undefined) args.push('-b', opts.baseline);
    args.push('-o', output);
    const result = await runCompiler(compiler, args, timeoutMs);
    // Log before any rejection: a timeout, a crash and a non-zero exit all
    // leave the compiler's own output behind.
    await writeFile(logPath, logText(compiler, args, result.output));

    const count = `${opts.sources.length} redscript source${opts.sources.length === 1 ? '' : 's'}`;
    if (result.timedOut) {
      throw new BuilderError(
        'redscripts.compile-failed',
        `\`redscript-cli\` timed out after ${timeoutMs} ms while compiling ${count}; ` +
          `see \`${logPath}\``,
      );
    }
    if (result.code !== 0) {
      throw new BuilderError(
        'redscripts.compile-failed',
        `\`redscript-cli\` exited with status ${result.code} while compiling ${count}; ` +
          `see \`${logPath}\``,
      );
    }
    if (DIAGNOSTIC.test(result.output)) {
      throw new BuilderError(
        'redscripts.compile-failed',
        `\`redscript-cli\` exited with status 0 but reported an error while compiling ` +
          `${count}; see \`${logPath}\``,
      );
    }

    await verifyMagic(output);
    await mkdir(opts.outputDir, { recursive: true });
    await copyFile(output, join(opts.outputDir, REDSCRIPTS_FILENAME));
    await writeManifest(opts.outputDir);
  } finally {
    await rm(staged, { recursive: true, force: true });
  }
}

/** Read and parse one addon's `resource.toml`. */
function readManifest(addon: ResolvedAddon) {
  const path = join(addon.dir, MANIFEST_FILENAME);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new BuilderError(
      'redscripts.no-manifest',
      `cannot read the manifest of addon \`${addon.name}\` at \`${path}\`: ${errorMessage(error)}`,
    );
  }
  return parseManifest(text);
}

/** Copy every source into `staged` as `000000.reds`, `000001.reds`, … */
async function stageSources(sources: RedscriptSource[], staged: string): Promise<void> {
  for (const [index, source] of sources.entries()) {
    const target = join(staged, `${String(index).padStart(6, '0')}.reds`);
    try {
      await copyFile(source.file, target);
    } catch (error) {
      throw new BuilderError(
        'redscripts.missing',
        `cannot stage redscript \`${source.file}\` from addon \`${source.addon}\`: ` +
          errorMessage(error),
      );
    }
  }
}

/** What running the compiler produced. */
interface CompileResult {
  /** Exit status, or `-1` when the process could not start or timed out. */
  code: number;
  /** Combined stdout and stderr. */
  output: string;
  /** True when the run was killed for exceeding its timeout. */
  timedOut: boolean;
}

/**
 * Run the compiler and capture its combined output, bounded by `timeoutMs`.
 *
 * The child gets its own process group so a timeout takes down the compiler and
 * anything it started. On expiry the group is signalled with SIGTERM, then
 * SIGKILL after {@link KILL_GRACE_MS}, and the promise settles once the group
 * is gone or SIGKILL has been sent; the escalation timer stays referenced, so a
 * stubborn child cannot outlive the build.
 *
 * A spawn failure is reported as a result rather than thrown: it goes through
 * the same log-and-`compile-failed` path as a non-zero exit, so the log always
 * explains what happened.
 */
function runCompiler(compiler: string, args: string[], timeoutMs: number): Promise<CompileResult> {
  return new Promise((resolve) => {
    const child = spawn(compiler, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      // A `.cmd`/`.bat` target is a batch file, not an executable: Windows can
      // only run it through the command interpreter and `spawn` refuses it
      // outright (`EFTYPE`). The real compiler is a binary and is spawned
      // directly, so its process group and the timeout's tree kill are
      // unchanged; the argument array is still passed as an array either way.
      shell: isBatchFile(compiler),
      // Its own process group, so a timeout kills whatever the compiler started.
      detached: process.platform !== 'win32',
    });
    const pid = child.pid;

    let output = '';
    let settled = false;
    let timedOut = false;
    let timeout: NodeJS.Timeout | undefined;
    let escalation: NodeJS.Timeout | undefined;
    let poll: NodeJS.Timeout | undefined;

    const finish = (code: number): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearTimeout(escalation);
      clearInterval(poll);
      resolve({ code, output, timedOut });
    };

    timeout = setTimeout(() => {
      timedOut = true;
      signalTree(child, pid, 'SIGTERM');

      escalation = setTimeout(() => {
        signalTree(child, pid, 'SIGKILL');
        // Settle only now: the captured output is complete enough to log, and
        // the call never hangs on a compiler that ignores SIGTERM.
        finish(-1);
      }, KILL_GRACE_MS);

      // Most compilers die on SIGTERM: settle as soon as the group is empty
      // instead of always waiting out the grace period.
      poll = setInterval(() => {
        if (!isTreeAlive(child, pid)) finish(-1);
      }, KILL_POLL_MS);
      poll.unref();
    }, timeoutMs);

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      output = tail(output + chunk);
    });
    child.stderr?.on('data', (chunk: string) => {
      output = tail(output + chunk);
    });

    child.on('error', (error) => {
      output = `${output}cannot run \`${compiler}\`: ${error.message}\n`;
      finish(-1);
    });

    child.on('close', (code) => {
      if (settled) return;
      if (timedOut) {
        // The process is gone; a grandchild that ignored SIGTERM keeps the
        // group alive, and the poll / SIGKILL escalation settles the call.
        if (!isTreeAlive(child, pid)) finish(-1);
        return;
      }
      finish(code ?? -1);
    });
  });
}

/**
 * True for a Windows batch wrapper (`.cmd`/`.bat`). Windows has no shebang and
 * `CreateProcess` will not start a batch file itself, so it must go through
 * `cmd.exe`; a real `.exe` compiler must not, or it would gain a shell in its
 * process tree.
 */
function isBatchFile(file: string): boolean {
  return process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(file);
}

/** True while the compiler — on POSIX, its whole process group — still exists. */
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

/** Signal the compiler's process group, falling back to the child itself. */
function signalTree(child: ChildProcess, pid: number | undefined, signal: NodeJS.Signals): void {
  try {
    // `detached` made the child a group leader on POSIX, so -pid is its tree;
    // Windows has no process groups, and child.kill is all there is.
    if (process.platform === 'win32' || pid === undefined) child.kill(signal);
    else process.kill(-pid, signal);
  } catch {
    // Already gone, or the group was never created: nothing left to signal.
  }
}

/** Keep the end of captured output: that is where the failure is reported. */
function tail(text: string): string {
  return text.length > MAX_OUTPUT ? text.slice(-MAX_OUTPUT) : text;
}

/** The log body: the command that ran, then everything it printed. */
function logText(compiler: string, args: string[], output: string): string {
  const command = [compiler, ...args].map(quoteArg).join(' ');
  return `$ ${command}\n${output}`;
}

/** Quote one argument for display only; this text is never executed. */
function quoteArg(arg: string): string {
  return /^[\w./-]+$/.test(arg) ? arg : JSON.stringify(arg);
}

/**
 * Refuse an output whose first four bytes are not the `REDS` magic — a
 * compiler that silently wrote something else (or nothing) must not be
 * published as a cache the server would load.
 */
async function verifyMagic(file: string): Promise<void> {
  let magic: string;
  try {
    const handle = await open(file, 'r');
    try {
      const head = Buffer.alloc(MAGIC.length);
      const { bytesRead } = await handle.read(head, 0, head.length, 0);
      magic = head.subarray(0, bytesRead).toString('latin1');
    } finally {
      await handle.close();
    }
  } catch (error) {
    throw new BuilderError(
      'redscripts.output',
      `\`redscript-cli\` reported success but \`${file}\` cannot be read: ${errorMessage(error)}`,
    );
  }

  if (magic !== MAGIC) {
    throw new BuilderError(
      'redscripts.output',
      `\`redscript-cli\` reported success but wrote \`${file}\` with magic ` +
        `${JSON.stringify(magic)} instead of \`${MAGIC}\`; the compiler output is not a ` +
        'redscripts cache',
    );
  }
}

/** Write the resource manifest that lists the compiled cache. */
async function writeManifest(outputDir: string): Promise<void> {
  await writeFile(
    join(outputDir, MANIFEST_FILENAME),
    `file = ["./${REDSCRIPTS_FILENAME}"]\nhotreload = false\n`,
  );
}

/** True when `path` exists; only `ENOENT` means it does not. */
async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return false;
    throw new BuilderError(
      'redscripts.read',
      `cannot inspect the output directory \`${path}\`: ${errorMessage(error)}`,
    );
  }
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === code;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
