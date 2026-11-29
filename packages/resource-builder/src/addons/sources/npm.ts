/**
 * npm addons: delegate the install to the project's own package manager.
 *
 * npm addons are ordinary dependencies, so the builder never writes
 * `package.json` or a node_modules layout itself: it runs `<pm> add <spec>` in
 * the project and lets the package manager resolve, link and lock the package.
 * That also means npm integrity is the package manager's lockfile, not
 * `cybermp.lock.json`.
 *
 * The package manager is taken from an explicit `--pm` when given, otherwise
 * from the root `package.json` `packageManager` field, otherwise from the
 * lockfile on disk (`pnpm-lock.yaml`, `yarn.lock`, `package-lock.json` /
 * `npm-shrinkwrap.json`, `bun.lock` / `bun.lockb`). A project with none of those
 * defaults to npm, which ships with Node; a `packageManager` naming something
 * else is `pm.unsupported` rather than a guess.
 *
 * Every manager is driven through its own CLI — `<pm> add`, `<pm> remove`,
 * `<pm> install` — so the commands are the manager's own and the lockfile it
 * writes is the only record of the resolution.
 *
 * After the install the package is validated with the same `validateAddon` the
 * author CLI runs. A failure is not left installed: `<pm> remove <name>` undoes
 * the dependency before the error is rethrown, so a broken addon never sits in
 * `package.json` making every later build fail.
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import {
  AddonError,
  type AddonPackage,
  readAddonPackage,
  validateAddon,
} from '@cybermp-community/addon';
import { BuilderError, invalidAddonError } from '../../errors.js';
import type { ProgressReporter } from '../../progress.js';
import type { ResolvedAddon } from '../types.js';
import type { NpmAddonSpec } from './spec.js';

/** Package managers the builder knows how to drive. */
export type PackageManager = 'pnpm' | 'npm' | 'yarn' | 'bun';

/** Options for {@link addNpmAddon}. */
export interface NpmAddonOptions {
  /** Package manager override, as passed to `--pm`. */
  pm?: PackageManager;
  /** Stream the package manager's captured output to stderr. */
  verbose?: boolean;
}

/** Options for {@link runPackageManager}. */
export interface RunPackageManagerOptions {
  /** Stream the child's stdout and stderr to stderr as it arrives. */
  verbose?: boolean;
  /**
   * Write streamed diagnostics through this reporter instead of `stderr`
   * directly, so a live progress line is ended and restored around each line.
   */
  progress?: ProgressReporter;
}

/** Captured output of a finished package-manager run. */
export interface RunPackageManagerResult {
  stdout: string;
  stderr: string;
}

/** Where a dependency the add replaced was declared. */
interface PreviousDependency {
  section: 'dependencies' | 'devDependencies';
  /** Range exactly as the project declared it. */
  range: string;
}

/** Every supported package manager, for error messages and CLI choices. */
export const PACKAGE_MANAGERS: readonly PackageManager[] = ['pnpm', 'npm', 'yarn', 'bun'];

/**
 * Lockfiles in detection order, each naming its package manager.
 *
 * Bun has two: `bun.lock` (text, since 1.2) and the older binary `bun.lockb`.
 */
const LOCKFILES: readonly { file: string; pm: PackageManager }[] = [
  { file: 'pnpm-lock.yaml', pm: 'pnpm' },
  { file: 'yarn.lock', pm: 'yarn' },
  { file: 'bun.lock', pm: 'bun' },
  { file: 'bun.lockb', pm: 'bun' },
  { file: 'package-lock.json', pm: 'npm' },
  { file: 'npm-shrinkwrap.json', pm: 'npm' },
];

/**
 * Pick the package manager for `root`.
 *
 * Explicit wins; then the root `package.json` `packageManager` field; then a
 * lockfile; then npm. A `packageManager` such as `deno@2` is `pm.unsupported`
 * instead of silently falling back, because driving a project with another
 * manager would leave two lockfiles disagreeing.
 */
export function detectPackageManager(root: string, explicit?: PackageManager): PackageManager {
  if (explicit !== undefined) return explicit;

  const declared = declaredPackageManager(root);
  if (declared !== undefined) {
    if ((PACKAGE_MANAGERS as readonly string[]).includes(declared)) {
      return declared as PackageManager;
    }
    throw new BuilderError(
      'pm.unsupported',
      `\`packageManager\` names \`${declared}\`; this builder drives ` +
        `${PACKAGE_MANAGERS.join(', ')} only — pass --pm=<${PACKAGE_MANAGERS.join('|')}>`,
    );
  }

  for (const lockfile of LOCKFILES) {
    if (existsSync(join(root, lockfile.file))) return lockfile.pm;
  }
  return 'npm';
}

/**
 * Read the package manager name out of `<root>/package.json`'s
 * `packageManager` field (`pnpm@9.0.0` → `pnpm`).
 */
function declaredPackageManager(root: string): string | undefined {
  const manifest = readProjectManifest(root);
  if (manifest === undefined) return undefined;

  const value = manifest['packageManager'];
  if (typeof value !== 'string' || value === '') return undefined;
  const name = value.split('@')[0];
  return name === '' ? undefined : name;
}

/**
 * The root `package.json`, or `undefined` when the project has none. A malformed
 * manifest is `pm.manifest`: the dependency state cannot be recorded or
 * restored without it.
 */
function readProjectManifest(root: string): Record<string, unknown> | undefined {
  const file = join(root, 'package.json');
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return undefined;
    throw new BuilderError('pm.manifest', `cannot read \`${file}\`: ${errorMessage(error)}`);
  }

  let manifest: unknown;
  try {
    manifest = JSON.parse(text);
  } catch (error) {
    throw new BuilderError('pm.manifest', `invalid JSON in \`${file}\`: ${errorMessage(error)}`);
  }
  if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) {
    throw new BuilderError('pm.manifest', `\`${file}\` must contain a JSON object`);
  }
  return manifest as Record<string, unknown>;
}

/**
 * The dependency entry `name` already had before an add, with its section and
 * exact range, so a rejected install can put it back instead of deleting it.
 */
function previousDependency(root: string, name: string): PreviousDependency | undefined {
  const manifest = readProjectManifest(root);
  if (manifest === undefined) return undefined;

  for (const section of ['dependencies', 'devDependencies'] as const) {
    const table = manifest[section];
    if (typeof table !== 'object' || table === null || Array.isArray(table)) continue;
    const range = (table as Record<string, unknown>)[name];
    if (typeof range === 'string') return { section, range };
  }
  return undefined;
}

/**
 * Install `spec` with the project's package manager, validate it and return the
 * resolved addon.
 *
 * Errors: `pm.missing` when the binary cannot be spawned, `pm.failed` when it
 * exits non-zero, `pm.manifest` when the root `package.json` is unreadable,
 * `npm.not-installed` when the package is not in `node_modules` afterwards,
 * `npm.bad-package` when it is installed but its own `package.json` cannot be
 * read back, and the validator's own code when the installed package is not a
 * valid addon.
 * A rejected install is rolled back to the dependency state recorded before the
 * add: a package the project already declared gets its previous range back, and
 * one that was absent is removed.
 */
export async function addNpmAddon(
  root: string,
  spec: NpmAddonSpec,
  options: NpmAddonOptions = {},
): Promise<ResolvedAddon> {
  const pm = detectPackageManager(root, options.pm);
  const argument = spec.range === undefined ? spec.name : `${spec.name}@${spec.range}`;

  // Record what `add` is about to replace: `pnpm add name@2` on a project that
  // already depends on `name@1` overwrites the entry, and a failed validation
  // must put `name@1` back rather than delete the dependency.
  const previous = previousDependency(root, spec.name);
  await runPackageManager(root, pm, ['add', argument], { verbose: options.verbose });

  const dir = installedDirectory(root, spec.name);
  if (dir === undefined) {
    throw new BuilderError(
      'npm.not-installed',
      `\`${pm} add ${argument}\` succeeded, but \`${spec.name}\` is not in the project's node_modules`,
    );
  }

  const validation = await validateAddon(dir, { kind: 'prebuilt' });
  const addonPackage = validation.ok ? tryReadPackage(dir) : undefined;
  if (!validation.ok || addonPackage === undefined) {
    const rollbackError = await rollback(root, pm, spec.name, previous, options.verbose);
    const failure = validation.ok
      ? new BuilderError(
          'npm.bad-package',
          `\`${spec.name}\` was installed but its package.json could not be read`,
        )
      : invalidAddonError(`\`${spec.name}\``, validation.issues);
    throw rollbackError === undefined
      ? failure
      : new BuilderError(failure.code, `${failure.message} (rollback failed: ${rollbackError})`);
  }

  return {
    name: addonPackage.resource,
    packageName: addonPackage.name,
    dir,
    version: addonPackage.version,
    source: 'npm',
    requires: addonPackage.requires,
    kind: 'prebuilt',
  };
}

/**
 * Run `<pm> <args…>` in `root`.
 *
 * Output is captured so a failure can show the package manager's own reason.
 *
 * Windows needs care: the binaries are `.cmd` shims, so `shell` is on, and Node
 * then joins the argument array with spaces for `cmd.exe` to parse. That makes
 * `@acme/hud@^1.0.0` arrive as `@acme/hud@1.0.0` — the caret escapes the `1` —
 * and lets `&`, `|` or `>` split the command. The command line is therefore
 * assembled here with every cmd metacharacter escaped, and the spec parser
 * refuses a range containing anything `^` cannot protect (`%`, quotes, `&`).
 *
 * Errors: `pm.missing` and `pm.failed`.
 */
export async function runPackageManager(
  root: string,
  pm: PackageManager,
  args: readonly string[],
  options: RunPackageManagerOptions = {},
): Promise<RunPackageManagerResult> {
  const verbose = options.verbose === true;
  const windows = process.platform === 'win32';
  const command = [pm, ...args].join(' ');
  const writeLine = (line: string): void => {
    if (options.progress?.trace !== undefined) options.progress.trace(line);
    else process.stderr.write(`${line}\n`);
  };
  const result = await new Promise<{
    code: number | null;
    stdout: string;
    stderr: string;
  }>((resolveRun, rejectRun) => {
    const child = windows
      ? spawn([pm, ...args.map(quoteForCmd)].join(' '), {
          cwd: root,
          env: process.env,
          shell: true,
        })
      : spawn(pm, [...args], { cwd: root, env: process.env });
    let stdout = '';
    let stderr = '';
    const outLines = verbose ? lineWriter(writeLine) : undefined;
    const errLines = verbose ? lineWriter(writeLine) : undefined;

    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
      outLines?.write(chunk);
    });
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
      errLines?.write(chunk);
    });
    child.once('error', rejectRun);
    child.once('close', (code) => {
      // A child that ends without a trailing newline still wrote a line.
      outLines?.flush();
      errLines?.flush();
      resolveRun({ code, stdout, stderr });
    });
  }).catch((error: unknown) => {
    throw new BuilderError(
      'pm.missing',
      `cannot run \`${pm}\`: ${errorMessage(error)}; install it or pass --pm`,
    );
  });

  if (result.code !== 0) {
    const detail = (result.stderr.trim() || result.stdout.trim()).split('\n').slice(-5).join('\n');
    const status =
      result.code === null
        ? 'was terminated by a signal'
        : `failed with exit code ${result.code}`;
    throw new BuilderError(
      'pm.failed',
      `\`${command}\` ${status}` + (detail === '' ? '' : `:\n${detail}`),
    );
  }

  return { stdout: result.stdout, stderr: result.stderr };
}

/**
 * Split a child stream into lines before handing them to `write`.
 *
 * Chunks are arbitrary: a package manager can write half a line, then the rest
 * with the next chunk. Forwarding each chunk verbatim would leave a diagnostic
 * glued to a progress frame (or two lines merged); buffering here keeps every
 * forwarded line whole. `flush` emits a final partial line, which is common for
 * a prompt or a warning written without a trailing newline.
 */
function lineWriter(write: (line: string) => void): {
  write(chunk: string): void;
  flush(): void;
} {
  let partial = '';
  return {
    write(chunk) {
      partial += chunk;
      let newline = partial.indexOf('\n');
      while (newline >= 0) {
        const line = stripCarriageReturn(partial.slice(0, newline));
        partial = partial.slice(newline + 1);
        write(line);
        newline = partial.indexOf('\n');
      }
    },
    flush() {
      if (partial === '') return;
      const line = stripCarriageReturn(partial);
      partial = '';
      write(line);
    },
  };
}

function stripCarriageReturn(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

/**
 * Undo an install after a validation failure.
 *
 * The target is the state recorded before the add: a dependency the project
 * already declared is re-added at its previous range (in the same section), and
 * one that was absent is removed. Best effort — the original validation error is
 * what the user needs, so a failing rollback is reported as a detail, never as
 * the outcome.
 */
async function rollback(
  root: string,
  pm: PackageManager,
  name: string,
  previous: PreviousDependency | undefined,
  verbose?: boolean,
): Promise<string | undefined> {
  try {
    if (previous === undefined) {
      await runPackageManager(root, pm, ['remove', name], { verbose });
      return undefined;
    }

    const args = ['add'];
    if (previous.section === 'devDependencies') args.push(devFlag(pm));
    args.push(`${name}@${previous.range}`);
    await runPackageManager(root, pm, args, { verbose });
    return undefined;
  } catch (error) {
    return errorMessage(error);
  }
}

/**
 * The flag that adds a dependency to the dev section for `pm`.
 *
 * `bun` rejects npm's `-D`; its own spelling is `--dev` (or `-d`), so a
 * rollback of a dev dependency under bun must not be the npm command line.
 */
function devFlag(pm: PackageManager): string {
  return pm === 'bun' ? '--dev' : '-D';
}

/**
 * The package directory after an install, resolved through symlinks (pnpm's
 * layout links into a store). A dependency hoisted above the project root is
 * deliberately out of scope, exactly as in discovery.
 */
function installedDirectory(root: string, name: string): string | undefined {
  const dir = join(root, 'node_modules', ...name.split('/'));
  if (!existsSync(join(dir, 'package.json'))) return undefined;
  try {
    return realpathSync(dir);
  } catch {
    return undefined;
  }
}

function tryReadPackage(dir: string): AddonPackage | undefined {
  try {
    return readAddonPackage(dir);
  } catch (error) {
    if (error instanceof AddonError) return undefined;
    throw error;
  }
}

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === code
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Quote one argument for a `cmd.exe` command line.
 *
 * Quoting, not caret-escaping: a caret survives `cmd.exe` but is consumed again
 * by the batch layer — `npm.cmd` ends with `node ... %*`, and `%*` re-expands
 * the raw line — so `@acme/hud@^^1.0.0` still arrives as `@acme/hud@1.0.0`.
 * Inside double quotes `cmd` leaves the caret alone, which is why `npm i
 * "pkg@^1"` works on Windows. `%` still expands inside quotes, so the spec
 * parser refuses a range containing it instead of relying on this function.
 */
function quoteForCmd(argument: string): string {
  if (argument === '') return '""';
  if (!/[\s&|<>^()"%]/.test(argument)) return argument;
  return `"${argument.replace(/"/g, '""')}"`;
}
