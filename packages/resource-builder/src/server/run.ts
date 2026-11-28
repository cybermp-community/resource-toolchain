/**
 * `cybermp run` — start the downloaded CyberMP server against the project.
 *
 * The server reads `server.toml` from its working directory and takes only the
 * resources directory as a flag, so the child runs with the project root as
 * cwd and `-rdir=<resourcesDir>`. `--prod` sets `NODE_ENV=production`, matching
 * the template's `start-server.mjs`; without it the server starts in
 * `development`.
 *
 * The build is chosen by platform: the caller passes one, and the CLI resolves
 * it as `redscripts.platform`, then `server.platforms[0]`, then the host — the
 * same rule the redscripts baseline uses, so `run` serves what was just built.
 *
 * Nothing is started from a missing build: a platform with no server binary is
 * `server.binary-missing` naming `cybermp download`, because downloading is
 * the only way to get one.
 *
 * Output is forwarded to this process's stdout and stderr as it arrives, and
 * the child's exit code becomes this process's exit code. The combined output
 * is also returned, so a caller (and the test suite) can inspect what the
 * server said without scraping the terminal.
 *
 * Errors: `server.binary-missing` (no build for the platform),
 * `server.spawn` (the binary exists but cannot be started).
 */
import { spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { join } from 'node:path';
import { BuilderError } from '../errors.js';
import {
  hostPlatform,
  SERVER_BINARY,
  SERVER_BINARY_WIN,
  type ServerPlatform,
  serverDir,
} from './download.js';

/** Options for {@link runServer}. */
export interface RunOptions {
  /** Project root; the server's working directory. */
  root: string;
  /** Build work directory holding `mp/<platform>`. */
  workDir: string;
  /** Directory passed to `-rdir` (the project's `resourcesDir`). */
  resourcesDir: string;
  /** Run with `NODE_ENV=production` instead of `development`. */
  prod?: boolean;
  /** Build to start; defaults to the host platform. */
  platform?: ServerPlatform;
}

/**
 * Start the server for `platform` and resolve with its combined output once it
 * exits.
 *
 * A non-zero exit is applied to `process.exitCode`, so the CLI exits with the
 * child's code; a successful run leaves the exit code alone.
 *
 * Errors: `server.binary-missing`, `server.spawn`.
 */
export async function runServer(opts: RunOptions): Promise<string> {
  const platform = opts.platform ?? hostPlatform();
  const binary = findBinary(opts.workDir, platform);

  const env = {
    ...process.env,
    NODE_ENV: opts.prod === true ? 'production' : 'development',
  };

  const child = spawn(binary, ['-run', `-rdir=${opts.resourcesDir}`], {
    cwd: opts.root,
    env,
    // stdin stays the terminal so the server's console keeps working; the two
    // output streams are piped and mirrored to ours.
    stdio: ['inherit', 'pipe', 'pipe'],
  });

  let output = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    output += chunk;
    process.stdout.write(chunk);
  });
  child.stderr.on('data', (chunk: string) => {
    output += chunk;
    process.stderr.write(chunk);
  });

  const code = await new Promise<number>((resolve, reject) => {
    child.once('error', (error) => {
      reject(
        new BuilderError(
          'server.spawn',
          `cannot start \`${binary}\`: ${errorMessage(error)}; ` +
            'run `cybermp download` to reinstall the server binaries',
        ),
      );
    });
    // `close` waits for both output streams to drain, so no line is lost.
    child.once('close', (exitCode, signal) => resolve(exitCode ?? signalCode(signal)));
  });

  if (code !== 0) process.exitCode = code;
  return output;
}

/**
 * The server binary for `platform`, or `server.binary-missing`.
 *
 * Both names are tried in platform order: a Windows build ships
 * `cybermp-server.exe`, a Linux one `cybermp-server`, and a hand-made archive
 * may carry either. A file that exists but cannot be executed is reported as
 * missing too — the fix is the same `cybermp download`.
 */
function findBinary(workDir: string, platform: ServerPlatform): string {
  const dir = serverDir(workDir, platform);
  const candidates =
    platform === 'win' ? [SERVER_BINARY_WIN, SERVER_BINARY] : [SERVER_BINARY, SERVER_BINARY_WIN];

  for (const name of candidates) {
    const path = join(dir, name);
    if (!isFile(path)) continue;
    try {
      accessSync(path, constants.X_OK);
      return path;
    } catch {
      if (platform === 'win') return path;
      throw new BuilderError(
        'server.binary-missing',
        `the server binary at \`${path}\` is not executable; ` +
          'run `cybermp download` to restore it',
      );
    }
  }

  throw new BuilderError(
    'server.binary-missing',
    `the ${platform} server binaries are missing at \`${dir}\`; ` +
      'run `cybermp download` to fetch them',
  );
}

function isFile(path: string): boolean {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
  } catch {
    return false;
  }
}

/** Conventional exit code for a child killed by `signal`. */
function signalCode(signal: NodeJS.Signals | null): number {
  if (signal === 'SIGINT') return 130;
  if (signal === 'SIGTERM') return 143;
  return 1;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
