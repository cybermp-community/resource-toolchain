/**
 * Compiler resolution: which `redscript-cli` binary to run, and where it caches.
 *
 * `0.5.31` reproduces the CyberMP core baseline byte-for-byte, while `1.0.2`
 * cannot read the shipped cache at all (it changed the pool format).
 * Upstream publishes a Windows `redscript-cli.exe` but no Linux x86_64 binary,
 * so Linux uses the same build published as a toolchain release artifact.
 *
 * `resolveCompiler` returns a path under
 * `<workDir>/redscript-cli/<version>/<platform>/redscript-cli[.exe]`, the
 * location the whole build shares, and downloads the artifact at most once.
 * The download is streamed into a temporary file in that same directory,
 * hashed on the way, checked against the pinned table, made executable on
 * POSIX, and only then renamed into place — a failed or tampered download
 * never leaves a binary behind that a later build would trust.
 *
 * A cached binary is re-hashed on every reuse. If the file on disk no longer
 * matches the pin, that is `compiler.integrity` naming the cache path rather
 * than a silent re-download: a substituted or corrupted compiler is exactly
 * what the user needs to see, and a silent repair would hide it.
 *
 * The download has a hard timeout, so a hung mirror fails the build instead of
 * blocking it forever.
 *
 * `downloadBase` replaces the release base URL (mirrors, offline caches, the
 * local server in tests); the asset path `<base>/v<version>/<file>` is
 * unchanged. `CYBERMP_REDSCRIPT_COMPILER` short-circuits everything and is
 * returned as-is, so a locally built compiler needs no download and no entry
 * in the table.
 *
 * Errors: `compiler.unsupported-platform` (no pinned binary for the platform),
 * `compiler.unsupported-version` (no pinned binary for the version),
 * `compiler.download` (transport, timeout, HTTP status, or writing the cache),
 * `compiler.integrity` (the bytes do not match the pinned sha256).
 */
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { chmod, mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { BuilderError } from '../errors.js';
import type { ProgressReporter } from '../progress.js';
import {
  type CompilerArtifact,
  type CompilerPlatform,
  COMPILERS,
  TOOLCHAIN_RELEASE_BASE,
  TOOLCHAIN_TAG_PREFIX,
  UPSTREAM_RELEASE_BASE,
} from './compilers.js';

export type { CompilerPlatform } from './compilers.js';

/** How long a compiler download may take before the build gives up. */
const DOWNLOAD_TIMEOUT_MS = 30_000;

/** The escape hatch every failure message names. */
const OVERRIDE_HINT = 'set CYBERMP_REDSCRIPT_COMPILER to use a local redscript-cli binary';

/** Options for {@link resolveCompiler}. */
export interface CompilerOptions {
  /** Build work directory; the compiler caches under `<workDir>/redscript-cli`. */
  workDir: string;
  /** Pinned compiler version, e.g. `0.5.31`. */
  version: string;
  /** Platform the compiler runs on. */
  platform: CompilerPlatform;
  /** Release base URL override, e.g. a local HTTP server in tests. */
  downloadBase?: string;
  /** Optional reporter for the compiler download. */
  progress?: ProgressReporter;
}

/**
 * Return the path of the pinned compiler for `version`/`platform`, downloading
 * and verifying it into the cache on first use.
 *
 * `CYBERMP_REDSCRIPT_COMPILER` wins over everything: it is returned verbatim
 * without touching the filesystem or the network, which is also how a locally
 * built compiler is used.
 */
export async function resolveCompiler(opts: CompilerOptions): Promise<string> {
  const override = process.env.CYBERMP_REDSCRIPT_COMPILER;
  if (override !== undefined && override !== '') return override;

  const platform = requirePlatform(opts.platform);
  const artifact = requireArtifact(opts.version, platform);

  const file = platform === 'win' ? 'redscript-cli.exe' : 'redscript-cli';
  const dir = join(opts.workDir, 'redscript-cli', opts.version, platform);
  const cached = join(dir, file);
  if (existsSync(cached)) {
    await verifyCached(cached, artifact.sha256);
    return cached;
  }

  await mkdir(dir, { recursive: true });

  const temporary = join(dir, `.${file}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    opts.progress?.stage(`downloading redscript compiler ${opts.version} for ${platform}`);
    const digest = await download(
      assetUrl(opts, platform, artifact),
      temporary,
      platform,
      opts.progress,
    );
    if (digest !== artifact.sha256.toLowerCase()) {
      throw new BuilderError(
        'compiler.integrity',
        `the redscript compiler ${opts.version} for ${platform} has sha256 ${digest}, ` +
          `but ${artifact.sha256} is pinned; refusing to cache it — the ${platform} build ` +
          `may not be published yet or may have been replaced, so ${OVERRIDE_HINT}`,
      );
    }
    if (process.platform !== 'win32') await chmod(temporary, 0o755);
    await install(temporary, cached);
    opts.progress?.done(`cached redscript compiler ${opts.version} for ${platform}`);
  } catch (error) {
    opts.progress?.fail();
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }

  return cached;
}

/** The platform, or `compiler.unsupported-platform` — never a guess. */
function requirePlatform(value: string): CompilerPlatform {
  if (value === 'win' || value === 'linux') return value;
  throw new BuilderError(
    'compiler.unsupported-platform',
    `${JSON.stringify(value)} has no pinned redscript compiler; ` +
      'supported platforms are win and linux. Set CYBERMP_REDSCRIPT_COMPILER to use a local binary',
  );
}

/**
 * The pinned artifact for `version`/`platform`, or
 * `compiler.unsupported-version`.
 *
 * The version doubles as a cache directory name, so it must be a plain
 * identifier: a value with a separator could point the cache outside
 * `<workDir>`.
 */
function requireArtifact(version: string, platform: CompilerPlatform): CompilerArtifact {
  const artifact = /^[0-9A-Za-z][0-9A-Za-z._-]*$/.test(version)
    ? COMPILERS[version]?.[platform]
    : undefined;
  if (artifact === undefined) {
    throw new BuilderError(
      'compiler.unsupported-version',
      `no redscript compiler is pinned for version \`${version}\` on ${platform} ` +
        `(pinned: ${Object.keys(COMPILERS).join(', ')}); ` +
        'set CYBERMP_REDSCRIPT_COMPILER to use a local binary',
    );
  }
  return artifact;
}

/**
 * `<base>/<tag>/<file>`: the upstream release for Windows, this repository's
 * `redscript-v<version>` release for Linux. `downloadBase` only replaces the
 * base, so a test can serve the same layout from a local directory.
 */
function assetUrl(
  opts: CompilerOptions,
  platform: CompilerPlatform,
  artifact: CompilerArtifact,
): string {
  const base =
    opts.downloadBase ?? (platform === 'win' ? UPSTREAM_RELEASE_BASE : TOOLCHAIN_RELEASE_BASE);
  const tag = platform === 'win' ? `v${opts.version}` : `${TOOLCHAIN_TAG_PREFIX}${opts.version}`;
  return `${base.replace(/\/+$/, '')}/${tag}/${artifact.file}`;
}

/**
 * Check a binary already in the cache against the pin. The message names the
 * cached path and never re-downloads: a mismatch on disk means something
 * replaced or corrupted the file, and the user has to decide to remove it.
 */
async function verifyCached(cached: string, pinned: string): Promise<void> {
  let digest: string;
  try {
    digest = await fileDigest(cached);
  } catch (error) {
    throw new BuilderError(
      'compiler.download',
      `cannot read the cached redscript compiler at \`${cached}\`: ${errorMessage(error)}`,
    );
  }
  if (digest !== pinned.toLowerCase()) {
    throw new BuilderError(
      'compiler.integrity',
      `the cached redscript compiler at \`${cached}\` has sha256 ${digest}, ` +
        `but ${pinned} is pinned; delete it to download it again, or ${OVERRIDE_HINT}`,
    );
  }
}

/** sha256 of a file, read in chunks so a large binary is never buffered whole. */
async function fileDigest(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}

/**
 * Stream `url` into `file`, hashing the bytes on the way. The digest is
 * returned rather than read back, so a truncated response cannot be recorded
 * as complete.
 *
 * The request carries a timeout: a mirror that accepts the connection and then
 * stalls must fail the build, not hang it.
 */
async function download(
  url: string,
  file: string,
  platform: CompilerPlatform,
  progress?: ProgressReporter,
): Promise<string> {
  let response: Response;
  try {
    response = await fetch(url, {
      headers: { accept: 'application/octet-stream', 'user-agent': 'cybermp-resource-builder' },
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
  } catch (error) {
    if (isTimeout(error)) {
      throw new BuilderError(
        'compiler.download',
        `the download of the redscript compiler from \`${url}\` timed out after ` +
          `${DOWNLOAD_TIMEOUT_MS / 1000}s; check the mirror, or ${OVERRIDE_HINT}`,
      );
    }
    throw new BuilderError(
      'compiler.download',
      `cannot download the redscript compiler from \`${url}\`: ${errorMessage(error)}`,
    );
  }
  if (!response.ok) {
    const hint =
      response.status === 404
        ? `; the ${platform} build may not be published yet, or ${OVERRIDE_HINT}`
        : '';
    throw new BuilderError(
      'compiler.download',
      `cannot download the redscript compiler from \`${url}\` (status ${response.status})${hint}`,
    );
  }

  const body = response.body;
  if (body === null) {
    throw new BuilderError(
      'compiler.download',
      `the download of the redscript compiler from \`${url}\` returned no body`,
    );
  }

  const hash = createHash('sha256');
  const declared = declaredLength(response);
  if (declared !== undefined) progress?.update({ received: 0, total: declared });

  let received = 0;
  try {
    await pipeline(
      Readable.fromWeb(body as unknown as Parameters<typeof Readable.fromWeb>[0]),
      new Transform({
        transform(chunk, _encoding, callback) {
          const buffer = chunk as Buffer;
          hash.update(buffer);
          received += buffer.length;
          progress?.update({ received, total: declared });
          callback(null, chunk);
        },
      }),
      createWriteStream(file, { flags: 'wx', mode: 0o600 }),
    );
  } catch (error) {
    throw new BuilderError(
      'compiler.download',
      `cannot save the redscript compiler from \`${url}\`: ${errorMessage(error)}`,
    );
  }
  return hash.digest('hex');
}

/**
 * The `content-length` a response declares, or `undefined` when the host does
 * not say (or says it for an encoded body, where the two lengths differ).
 */
function declaredLength(response: Response): number | undefined {
  const encoding = response.headers.get('content-encoding');
  if (encoding !== null && encoding.toLowerCase() !== 'identity') return undefined;

  const header = response.headers.get('content-length');
  if (header === null) return undefined;
  const value = Number(header);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** True when `fetch` was aborted by its timeout rather than failing to connect. */
function isTimeout(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { name } = error as { name?: unknown };
  return name === 'TimeoutError' || name === 'AbortError';
}

/**
 * Rename the verified temporary file onto the cache path. Both live in the
 * cache directory, so this is an atomic rename on one filesystem.
 */
async function install(temporary: string, cached: string): Promise<void> {
  try {
    await rename(temporary, cached);
  } catch (error) {
    throw new BuilderError(
      'compiler.download',
      `cannot install the redscript compiler at \`${cached}\`: ${errorMessage(error)}`,
    );
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
