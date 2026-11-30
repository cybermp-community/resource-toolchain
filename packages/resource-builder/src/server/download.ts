/**
 * `cybermp download` — fetch the CyberMP server binaries into the work
 * directory.
 *
 * The server is distributed as platform zips on GitHub Releases
 * (`Cyber-MP/CyberMP-Server-Releases`): `cybermp-server-win64-build-<tag>.zip`
 * and `cybermp-server-linux-build-<tag>.zip`. One tag is used for every
 * platform, so a run resolves `latest` once — through
 * `api.github.com/repos/.../releases/latest` — and then downloads the same tag
 * everywhere.
 *
 * The tag is `version`, else `CYBERMP_VERSION`, else `latest`. The platform is
 * always the one requested, never the host: a Linux machine can fetch the
 * Windows build, which is what `server.platforms` exists for.
 *
 * Layout: every build is unpacked into `<workDir>/mp/<win|linux>/` and marked
 * with `<workDir>/mp/<platform>/.cybermp-version` holding the tag it came from.
 * The Linux binary is made executable (`0o755`) because zip archives carry no
 * usable permission bits for it.
 *
 * Integrity: CyberMP publishes no sha256 manifest, so a download is trusted
 * only when (a) the bytes received match the `content-length` the host
 * declared and (b) the archive unpacks. Both checks run before anything is
 * moved into place. A host that declares no length (a chunked mirror) skips
 * only check (a) — the unpack still has to succeed.
 *
 * Atomicity: each platform is unpacked into a temporary directory beside its
 * target and moved in only after the archive arrived whole and unpacked. A
 * failed download therefore leaves no half-unpacked tree — and never destroys
 * the build already installed. Leftovers a crashed run left behind (a
 * `.previous-*` tree or a `.<platform>-*` staging directory) are swept when the
 * download starts, so they can neither accumulate nor hide a build.
 *
 * `base` (or `CYBERMP_DOWNLOAD_BASE`) replaces the download root for mirrors
 * and offline caches; `apiBase` replaces the GitHub API root, so both can be
 * pointed at a local server in tests.
 *
 * Errors: `server.platforms` (nothing requested), `server.version` (the latest
 * release cannot be resolved), `server.download` (network, HTTP status, or the
 * body could not be saved), `server.integrity` (truncated body), and
 * `server.extract` (unreadable archive, or an entry that is not a plain file or
 * directory inside the build — traversal, absolute path, empty name, symlink).
 */

import { randomUUID } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import AdmZip from 'adm-zip';
import { BuilderError } from '../errors.js';
import type { ProgressReporter } from '../progress.js';
import { isSymlinkEntry } from '../zip.js';

/** The release repository every server build comes from. */
const RELEASES_REPO = 'Cyber-MP/CyberMP-Server-Releases';

/** The GitHub API root used to resolve `latest`. */
const GITHUB_API = 'https://api.github.com';

/** The download root GitHub serves release assets from. */
const GITHUB_DOWNLOAD = `https://github.com/${RELEASES_REPO}/releases/download`;

/** Environment variable pinning the release tag. */
const VERSION_ENV = 'CYBERMP_VERSION';

/** Environment variable replacing the download root (mirrors, offline caches). */
const BASE_ENV = 'CYBERMP_DOWNLOAD_BASE';

/** The build targets CyberMP ships binaries for. */
export type ServerPlatform = 'win' | 'linux';

/** Marker file written into `<workDir>/mp/<platform>/`; holds the tag. */
export const VERSION_MARKER = '.cybermp-version';

/** Name of the Linux server binary inside an unpacked build. */
export const SERVER_BINARY = 'cybermp-server';

/** Name of the Windows server binary inside an unpacked build. */
export const SERVER_BINARY_WIN = 'cybermp-server.exe';

/** The tag `latest` stands for before it is resolved. */
const LATEST = 'latest';

/**
 * The leftovers a crashed run can leave under `<workDir>/mp/`: a tree moved
 * aside by {@link replaceTree} and a staging directory from
 * {@link downloadPlatform}. Only these shapes are swept; anything else in `mp/`
 * belongs to someone else.
 */
const STALE_ENTRY = /^(?:\.previous-|\.(?:win|linux)-)/;

/** Options for {@link downloadServer}. */
export interface DownloadOptions {
  /** Build work directory; builds land under `<workDir>/mp/<platform>`. */
  workDir: string;
  /** Release tag to install; `version`, else `CYBERMP_VERSION`, else latest. */
  version?: string;
  /** Platforms to install; the caller decides, never the host. */
  platforms: ServerPlatform[];
  /** Download root override, e.g. a mirror or a local server in tests. */
  base?: string;
  /** GitHub API root override, used only to resolve `latest`. */
  apiBase?: string;
  /** Optional reporter for tag resolution, per-platform bytes, unpack and install. */
  onProgress?: ProgressReporter;
}

/**
 * Download the requested server builds into `<workDir>/mp/<platform>`.
 *
 * Platforms are fetched one after another; a failure stops the run and leaves
 * the platforms already installed untouched. The tag is resolved once, so a
 * multi-platform run installs one consistent version.
 *
 * Errors: `server.platforms`, `server.version`, `server.download`,
 * `server.integrity`, `server.extract`.
 */
export async function downloadServer(opts: DownloadOptions): Promise<void> {
  const progress = opts.onProgress;
  const platforms = [...new Set(opts.platforms)];
  if (platforms.length === 0) {
    throw new BuilderError(
      'server.platforms',
      'no server platform to download; set `server.platforms` in cybermp.config.json ' +
        'or pass `--platform=<win|linux>`',
    );
  }

  try {
    // A crashed earlier run may have left a tree moved aside or a staging
    // directory behind. Sweeping before anything else keeps that debris from
    // accumulating and, more importantly, from hiding a build under a
    // `.previous-*` name where no later run would look.
    await sweepStaleTrees(join(opts.workDir, 'mp'));

    progress?.stage('resolving server release');
    const apiBase = trimTrailingSlash(opts.apiBase ?? GITHUB_API);
    const tag = await resolveTag(opts.version, apiBase);
    const base = trimTrailingSlash(opts.base ?? process.env[BASE_ENV] ?? GITHUB_DOWNLOAD);
    progress?.stage(`resolved server release ${tag}`);

    for (const platform of platforms) {
      await downloadPlatform(opts.workDir, platform, tag, base, progress);
    }
  } catch (error) {
    // End a live line before the caller prints the failure over it.
    progress?.fail();
    throw error;
  }
}

/**
 * Remove the `.previous-*` and `.<platform>-*` entries a crashed run can leave
 * under `mpRoot`.
 *
 * Best effort: the directory may not exist yet, and a debris tree that cannot
 * be removed must not fail an otherwise good download — the new build is
 * installed beside it either way.
 */
async function sweepStaleTrees(mpRoot: string): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(mpRoot);
  } catch {
    return;
  }

  for (const name of entries) {
    if (!STALE_ENTRY.test(name)) continue;
    await rm(join(mpRoot, name), { recursive: true, force: true }).catch(() => undefined);
  }
}

/** The directory one platform's build occupies. */
export function serverDir(workDir: string, platform: ServerPlatform): string {
  return join(workDir, 'mp', platform);
}

/** The platform the host runs, matching the only two targets CyberMP ships. */
export function hostPlatform(): ServerPlatform {
  return process.platform === 'win32' ? 'win' : 'linux';
}

/** Resolve the tag to install: explicit version, then env, then the API. */
async function resolveTag(version: string | undefined, apiBase: string): Promise<string> {
  const requested = version ?? process.env[VERSION_ENV] ?? LATEST;
  if (requested !== LATEST) return requested;

  const url = `${apiBase}/repos/${RELEASES_REPO}/releases/latest`;
  let response: Response;
  try {
    response = await fetch(url);
  } catch (error) {
    throw new BuilderError(
      'server.version',
      `cannot resolve the latest server release from \`${url}\`: ${errorMessage(error)}; ` +
        'pass `--version=<tag>` to pin one',
    );
  }
  if (!response.ok) {
    throw new BuilderError(
      'server.version',
      `\`${url}\` answered ${response.status} ${response.statusText}; ` +
        'pass `--version=<tag>` to pin a release',
    );
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    throw new BuilderError(
      'server.version',
      `the latest server release response is not valid JSON: ${errorMessage(error)}`,
    );
  }

  const tag = (body as { tag_name?: unknown } | null)?.tag_name;
  if (typeof tag !== 'string' || tag === '') {
    throw new BuilderError(
      'server.version',
      `the latest server release response carries no \`tag_name\`; ` +
        'pass `--version=<tag>` to pin a release',
    );
  }
  return tag;
}

/**
 * Download and install one platform.
 *
 * Everything happens inside a staging directory under `<workDir>/mp/`, so the
 * archive, the unpacked files and the previous installation all live on one
 * filesystem; the final move is a rename and a failure removes the staging
 * directory.
 */
async function downloadPlatform(
  workDir: string,
  platform: ServerPlatform,
  tag: string,
  base: string,
  progress?: ProgressReporter,
): Promise<void> {
  const mpRoot = join(workDir, 'mp');
  await mkdir(mpRoot, { recursive: true });

  const staging = await mkdtemp(join(mpRoot, `.${platform}-`));
  try {
    const asset = assetName(platform, tag);
    const archive = join(staging, asset);
    const payload = join(staging, 'payload');
    await mkdir(payload, { recursive: true });

    progress?.stage(`downloading ${platform} server build ${tag}`);
    await fetchArchive(
      `${base}/${encodeURIComponent(tag)}/${encodeURIComponent(asset)}`,
      archive,
      platform,
      tag,
      progress,
    );
    progress?.done(`downloaded ${platform} server build ${tag}`);

    progress?.stage(`unpacking ${platform} server build ${tag}`);
    extractArchive(archive, payload, platform, tag);

    progress?.stage(`installing ${platform} server build ${tag}`);
    await finishBuild(payload, platform, tag);
    await replaceTree(payload, serverDir(workDir, platform), mpRoot);
    progress?.done(`installed ${platform} server build ${tag}`);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/** The release asset name for `platform` at `tag`. */
function assetName(platform: ServerPlatform, tag: string): string {
  const build = platform === 'win' ? 'win64' : 'linux';
  return `cybermp-server-${build}-build-${tag}.zip`;
}

/**
 * Stream `url` into `file`, checking the declared `content-length`.
 *
 * The body is written to a file the caller owns; a short or failed transfer
 * throws and leaves the caller to discard the staging directory. `fetch`
 * follows redirects, which GitHub asset URLs need.
 */
async function fetchArchive(
  url: string,
  file: string,
  platform: ServerPlatform,
  tag: string,
  progress?: ProgressReporter,
): Promise<void> {
  const label = `the ${platform} server build ${tag}`;
  let response: Response;
  try {
    response = await fetch(url);
  } catch (error) {
    throw new BuilderError(
      'server.download',
      `cannot reach ${url} for ${label}: ${errorMessage(error)}`,
    );
  }

  if (!response.ok) {
    throw new BuilderError(
      'server.download',
      `${url} answered ${response.status} ${response.statusText} for ${label}; ` +
        'check `server.version` and `CYBERMP_DOWNLOAD_BASE`',
    );
  }

  const body = response.body;
  if (body === null) {
    throw new BuilderError('server.download', `the download of ${label} returned no body`);
  }

  const declared = declaredLength(response);
  if (declared !== undefined) progress?.update({ received: 0, total: declared });

  let received = 0;
  try {
    await pipeline(
      Readable.fromWeb(body as unknown as Parameters<typeof Readable.fromWeb>[0]),
      new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          received += chunk.length;
          progress?.update({ received, total: declared });
          callback(null, chunk);
        },
      }),
      createWriteStream(file),
    );
  } catch (error) {
    throw new BuilderError('server.download', `cannot save ${label}: ${errorMessage(error)}`);
  }

  if (declared !== undefined && received !== declared) {
    throw new BuilderError(
      'server.integrity',
      `${label} declared ${declared} bytes but ${received} arrived; retry the download`,
    );
  }
}

/**
 * The `content-length` a response declares, or `undefined` when the host does
 * not say (or says it for an encoded body, where the two lengths differ).
 *
 * A host that sends no length is not an error: CyberMP publishes no sha256
 * manifest, so the only integrity signal available is the declared length and a
 * successful unpack, and a chunked response simply has no length to compare.
 * The body still has to unpack, which is checked next.
 */
function declaredLength(response: Response): number | undefined {
  const encoding = response.headers.get('content-encoding');
  if (encoding !== null && encoding.toLowerCase() !== 'identity') return undefined;

  const header = response.headers.get('content-length');
  if (header === null) return undefined;
  const value = Number(header);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Unpack a zip at `file` into `target`, refusing entries that would escape. */
function extractArchive(file: string, target: string, platform: ServerPlatform, tag: string): void {
  let archive: AdmZip;
  try {
    archive = new AdmZip(file);
  } catch (error) {
    throw new BuilderError(
      'server.extract',
      `the ${platform} server build ${tag} is not a readable zip: ${errorMessage(error)}`,
    );
  }

  for (const entry of archive.getEntries()) {
    safeEntry(entry, platform, tag);
  }

  try {
    archive.extractAllTo(target, true);
  } catch (error) {
    throw new BuilderError(
      'server.extract',
      `cannot extract the ${platform} server build ${tag}: ${errorMessage(error)}`,
    );
  }
}

/**
 * Refuse anything that is not a plain file or directory inside the build:
 * absolute entries, `..` segments, empty paths and symlink entries. Screening
 * runs over every entry before extraction, so a bad archive never touches the
 * disk — the same contract `release.ts` applies to addon zips.
 */
function safeEntry(entry: AdmZip.IZipEntry, platform: ServerPlatform, tag: string): void {
  const name = entry.entryName;
  const posix = name.replace(/\\/g, '/');
  const label = `the ${platform} server build ${tag}`;

  if (posix.startsWith('/') || posix.startsWith('//') || /^[a-zA-Z]:\//.test(posix)) {
    throw new BuilderError('server.extract', `${label} contains the absolute path \`${name}\``);
  }

  const segments = posix.split('/').filter((segment) => segment !== '' && segment !== '.');
  if (segments.includes('..')) {
    throw new BuilderError(
      'server.extract',
      `${label} contains \`${name}\`, which escapes the build directory`,
    );
  }
  if (segments.length === 0) {
    throw new BuilderError('server.extract', `${label} contains an entry with no path`);
  }
  if (isSymlinkEntry(entry)) {
    throw new BuilderError(
      'server.extract',
      `${label} contains the symlink \`${name}\`; a server build may hold plain files and ` +
        'directories only',
    );
  }
}

/**
 * Prepare the unpacked build: make the Linux binary executable and write the
 * version marker the rest of the toolchain reads.
 */
async function finishBuild(payload: string, platform: ServerPlatform, tag: string): Promise<void> {
  if (platform === 'linux') {
    const binary = join(payload, SERVER_BINARY);
    if (existsSync(binary)) await chmod(binary, 0o755);
  }
  await writeFile(join(payload, VERSION_MARKER), `${tag}\n`);
}

/**
 * Move `payload` onto `target`, keeping the installed build until the new one
 * is in place.
 *
 * The old tree is renamed aside to a sibling of the target — not into the
 * staging directory, which is deleted in a `finally` — and restored if the swap
 * fails, so even a failed restore leaves the previous build recoverable under
 * its `.previous-*` name inside the work directory. Every step is a rename on
 * one filesystem.
 */
async function replaceTree(payload: string, target: string, mpRoot: string): Promise<void> {
  let previous: string | undefined;
  if (existsSync(target)) {
    previous = join(mpRoot, `.previous-${randomUUID()}`);
    try {
      await rename(target, previous);
    } catch (error) {
      throw new BuilderError(
        'server.extract',
        `cannot move the previous build at \`${target}\` aside: ${errorMessage(error)}`,
      );
    }
  }

  try {
    await rename(payload, target);
  } catch (error) {
    if (previous !== undefined) {
      // Restore the old build; if even that fails, the tree is still under its
      // `.previous-*` name inside the work directory.
      await rename(previous, target).catch(() => undefined);
    }
    throw new BuilderError(
      'server.extract',
      `cannot install the build at \`${target}\`: ${errorMessage(error)}`,
    );
  }

  if (previous !== undefined) {
    // The new build is already in place; failing to delete the old copy must
    // not fail the install.
    await rm(previous, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Read the tag installed for `platform`, or `undefined` when there is none. */
export async function readInstalledVersion(
  workDir: string,
  platform: ServerPlatform,
): Promise<string | undefined> {
  try {
    return (await readFile(join(serverDir(workDir, platform), VERSION_MARKER), 'utf8')).trim();
  } catch {
    return undefined;
  }
}

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
