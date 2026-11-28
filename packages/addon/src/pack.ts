/**
 * `npm pack` — the tarball the registry would actually receive.
 *
 * A manifest that references a file the package `files` field (or
 * `.npmignore`) excludes is the classic publish bug: everything works locally
 * and the published addon is broken. `listPackedFiles` asks npm itself which
 * files it would ship (`npm pack --dry-run --json --ignore-scripts`), so the
 * validator compares the manifest against reality instead of guessing the
 * rules of the packlist.
 */
import { execFile } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { AddonError } from './errors.js';

const run = promisify(execFile);

/**
 * The npm executable and how to spawn it.
 *
 * On Windows `npm` is a `.cmd` shim: `execFile` cannot spawn it directly
 * (`spawn EINVAL` since Node refuses `.cmd` without a shell), so the extension
 * and a shell are both required. The argument list is static, so the shell only
 * assembles the command line and cannot be steered by user input.
 */
const IS_WINDOWS = process.platform === 'win32';
const NPM = IS_WINDOWS ? 'npm.cmd' : 'npm';

/** Upper bound on one `npm pack` run; a hung npm must not hang the validator. */
const TIMEOUT_MS = 60_000;

/** One entry of `files` in the `npm pack --json` report. */
interface PackedFile {
  path: string;
}

/**
 * Files (`path` entries, relative to the package root, `/`-separated) npm
 * would put into the tarball of the addon in `dir`.
 *
 * `npm` must be installed: without it the packlist cannot be known, so a
 * missing executable is `pack.unavailable` rather than a silently empty list.
 * A hung npm is killed after 60 seconds (`pack.failed`), and a report that
 * carries no `files` list is `pack.parse` — an empty list would read as "the
 * package publishes nothing" and turn into a false error per manifest entry.
 */
export async function listPackedFiles(dir: string): Promise<string[]> {
  await requireDirectory(dir);

  let stdout: string;
  try {
    ({ stdout } = await run(NPM, ['pack', '--dry-run', '--json', '--ignore-scripts'], {
      cwd: dir,
      maxBuffer: 16 * 1024 * 1024,
      timeout: TIMEOUT_MS,
      shell: IS_WINDOWS,
    }));
  } catch (error) {
    if (isMissingExecutable(error)) {
      throw new AddonError(
        'pack.unavailable',
        'npm was not found on PATH; install npm to check what the tarball contains',
      );
    }
    if (isTimeout(error)) {
      throw new AddonError(
        'pack.failed',
        `\`npm pack --dry-run\` timed out after ${TIMEOUT_MS / 1000}s in ${dir}`,
      );
    }
    throw new AddonError('pack.failed', `\`npm pack --dry-run\` failed in ${dir}: ${diagnostic(error)}`);
  }

  return readReport(stdout).map((file) => normalize(file.path));
}

/** Fail with `pack.failed` before spawning npm into a directory that is absent. */
async function requireDirectory(dir: string): Promise<void> {
  let ok = false;
  try {
    ok = (await stat(dir)).isDirectory();
  } catch {
    ok = false;
  }
  if (!ok) {
    throw new AddonError('pack.failed', `cannot pack ${dir}: not a directory`);
  }
}

/**
 * Parse the pack report and pick the first (and only) entry.
 *
 * npm ≤ 11 prints an array of reports; npm 12 prints an object keyed by
 * package name. Both shapes carry `files[].path`, so accept either.
 */
function readReport(stdout: string): PackedFile[] {
  const start = stdout.search(/[[{]/);
  if (start === -1) {
    throw new AddonError('pack.parse', '`npm pack --json` printed no JSON report');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.slice(start));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new AddonError('pack.parse', `invalid JSON from \`npm pack --json\`: ${detail}`);
  }

  const entry = Array.isArray(parsed) ? parsed[0] : isRecord(parsed) ? firstValue(parsed) : undefined;
  if (!isRecord(entry)) {
    throw new AddonError('pack.parse', '`npm pack --json` reported no package entry');
  }

  const files = entry.files;
  if (files === undefined) {
    throw new AddonError('pack.parse', '`npm pack --json` reported no `files` list');
  }
  if (!Array.isArray(files) || !files.every(isPackedFile)) {
    throw new AddonError('pack.parse', '`npm pack --json` reported a malformed `files` list');
  }
  return files;
}

/** `path` relative to the package root, always `/`-separated, no `./` prefix. */
function normalize(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\.\//, '');
}

function isPackedFile(value: unknown): value is PackedFile {
  return isRecord(value) && typeof value.path === 'string';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function firstValue(record: Record<string, unknown>): unknown {
  for (const value of Object.values(record)) return value;
  return undefined;
}

/**
 * True when the spawn failed because npm is not installed.
 *
 * Without a shell the failure is the spawn's own `ENOENT`. Through the Windows
 * shell (`shell: true`) npm is resolved by `cmd.exe`, so a missing npm surfaces
 * as a non-zero exit carrying the shell's "not recognized" message instead.
 */
function isMissingExecutable(error: unknown): boolean {
  if (!isRecord(error)) return false;
  if (
    error.code === 'ENOENT' &&
    typeof error.syscall === 'string' &&
    error.syscall.startsWith('spawn npm')
  ) {
    return true;
  }
  const output = `${String(error.stderr ?? '')} ${String(error.stdout ?? '')}`.toLowerCase();
  return output.includes('npm is not recognized') || output.includes('npm: not found');
}

/** True when `execFile` killed the child because it ran past its timeout. */
function isTimeout(error: unknown): boolean {
  return isRecord(error) && error.killed === true && error.signal === 'SIGTERM';
}

/** npm's own output when it wrote some, the generic spawn message otherwise. */
function diagnostic(error: unknown): string {
  if (isRecord(error) && typeof error.stderr === 'string' && error.stderr.trim() !== '') {
    return error.stderr.trim();
  }
  return error instanceof Error ? error.message : String(error);
}
