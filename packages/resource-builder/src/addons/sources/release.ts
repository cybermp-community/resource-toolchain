/**
 * Release installation: download an addon archive from a GitHub/GitLab release
 * or a direct URL, verify it, and unpack it under `<workDir>/addons/<resource>`.
 *
 * A release archive is the distributed form of an addon, so it must carry the
 * same contract an installed package does: `package.json` with a
 * `cybermp.resource` marker and `resource.toml` at the archive root. Nothing is
 * unwrapped and nothing is guessed — an archive that wraps the addon in a
 * top-level directory, or ships no marker, is `release.not-an-addon` rather
 * than a half-installed resource.
 *
 * Asset selection is deliberately strict. A release with exactly one `.zip` or
 * `.tar.gz` asset installs without asking; several archives are an error that
 * names `--asset`, because picking one by size or name order would silently
 * install the wrong platform's build; no archive is an error that points at a
 * direct URL. `--asset` accepts a name or a `*`/`?` glob and must narrow the
 * candidates to exactly one.
 *
 * Integrity is the sha256 of the downloaded bytes, recorded as
 * `sha256-<hex>`. When the release metadata carries a `sha256:` digest (GitHub
 * assets do), the computed hash is checked against it before anything is
 * unpacked; a mismatch is `release.integrity`. The unpacked tree also carries an
 * install record (`.cybermp-install.json`, see `installRecord.ts`) holding that
 * archive digest and the tree's own digest, so a later build can verify the
 * installation without the archive; the record is written into the staging tree
 * before the rename, so it installs atomically with the addon. The archive is
 * downloaded into the work directory and unpacked into a temporary directory
 * there, so the final move into `addons/<resource>` is a rename on one
 * filesystem and a failed install never leaves a partial addon behind.
 *
 * Private repositories and rate limits are handled with `GITHUB_TOKEN` /
 * `GITLAB_TOKEN`; the GitLab host comes from `GITLAB_HOST` (default
 * `gitlab.com`). A token is only attached to a download whose host is the
 * configured API host (or a GitHub-owned host): release assets may live on a
 * mirror or object store, and a credential must not travel there. `apiBase`
 * replaces the API root entirely so tests can run against a local server.
 */
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, type Stats, statSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, realpath, rename, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  AddonError,
  type AddonPackage,
  readAddonPackage,
  validateAddon,
} from '@cybermp-community/addon';
import AdmZip from 'adm-zip';
import { x as extractTar, t as listTar, type ReadEntry } from 'tar';
import { BuilderError, invalidAddonError } from '../../errors.js';
import { isSymlinkEntry } from '../../zip.js';
import { writeInstallRecord } from '../installRecord.js';
import type { ResolvedAddon } from '../types.js';
import { hashAddonDirectory } from './path.js';
import type { AddonSpec, ReleaseAddonSpec, ReleaseHost } from './spec.js';

/** The public GitHub API root, used when `apiBase` is not given. */
const GITHUB_API = 'https://api.github.com';

/** The GitLab host used when `GITLAB_HOST` is not set. */
const GITLAB_HOST = 'gitlab.com';

type ArchiveFormat = 'tar.gz' | 'zip';

/**
 * Tar entry types an addon archive may contain: plain files and directories,
 * plus the PAX metadata headers GNU tar and other packers emit for long or
 * non-ASCII names. Every other type — symlink, hard link, device, FIFO, sparse
 * or vendor-specific — is refused.
 */
const TAR_ENTRY_TYPES: ReadonlySet<string> = new Set([
  'File',
  'OldFile',
  'ContiguousFile',
  'Directory',
  'GNUDumpDir',
  'ExtendedHeader',
  'GlobalExtendedHeader',
  'OldExtendedHeader',
]);

/** Types that carry content or a directory; metadata types carry neither. */
const TAR_FILE_TYPES: ReadonlySet<string> = new Set([
  'File',
  'OldFile',
  'ContiguousFile',
  'Directory',
  'GNUDumpDir',
]);

/** Statuses an asset download may answer with before serving the archive. */
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/** Cap on requests for one asset, the first download included. */
const MAX_DOWNLOAD_REQUESTS = 10;

/** Options for {@link installRelease}. */
export interface ReleaseInstallOptions {
  /** Project root; a relative `workDir` is resolved against it. */
  root: string;
  /** Build work directory — the addon is installed under `<workDir>/addons`. */
  workDir: string;
  /** Asset name or glob, required when a release ships several archives. */
  asset?: string;
  /** API root override, e.g. a local HTTP server in tests. */
  apiBase?: string;
  /**
   * Run the full addon validator over the staged tree before replacing an
   * existing installation. `add` and `update` set this so a rejected addon
   * never destroys the version already installed; `install` leaves it off
   * because it restores a lock entry whose integrity is verified against the
   * archive.
   */
  validate?: boolean;
}

/** An installed release addon, with the archive integrity for the lock file. */
export interface InstalledRelease extends ResolvedAddon {
  /** `sha256-<hex>` digest of the downloaded archive. */
  integrity: string;
  /** URL the archive was downloaded from. */
  url: string;
  /** Release tag the host resolved (or the spec named); absent for a direct URL. */
  tag?: string;
  /** True when the spec named a tag instead of following the latest release. */
  pinned?: boolean;
}

/** One downloadable asset of a release. */
interface ReleaseAsset {
  name: string;
  url: string;
  /** `sha256:<hex>` when the host publishes one. */
  digest?: string;
}

/** The assets a release offers, plus the host its tokens belong to. */
interface ReleaseSource {
  label: string;
  assets: ReleaseAsset[];
  /**
   * Host whose token applies to the API and to downloads. Undefined for a
   * direct URL: the URL points at an arbitrary server, and handing it
   * `GITHUB_TOKEN` would leak a credential to a third party.
   */
  host?: ReleaseHost;
  /**
   * Hosts a token may be sent to, as `host[:port]`. A release host may serve
   * assets from another host (a mirror, object storage, a CDN), so the token
   * is scoped per asset URL instead of per release.
   */
  tokenHosts?: readonly string[];
  /** Tag the release resolved to, when the spec came from a release host. */
  tag?: string;
  /** True when the spec pinned a tag rather than following the latest release. */
  pinned?: boolean;
}

/**
 * Install the addon described by `spec` and return it with its integrity.
 *
 * Only `release` and `url` specs are handled; npm packages belong to the
 * package manager and paths are already in the project, so both are
 * `release.unsupported-spec` here.
 *
 * The returned addon is `source: 'release'` and `kind: 'prebuilt'`: an archive
 * ships the files to copy, so it is never built. `packageName` stays undefined
 * — the archive's `package.json` name is not an npm dependency, exactly as for
 * a local addon. `url`, `tag` and `pinned` carry what a lock entry needs, so
 * the caller never has to re-resolve the release.
 *
 * Errors: `release.unsupported-spec`, `release.ambiguous-asset`,
 * `release.no-asset`, `release.unsupported-archive`, `release.not-found`,
 * `release.auth`, `release.rate-limit`, `release.http`, `release.network`,
 * `release.bad-response`, `release.download`, `release.integrity`,
 * `release.bad-archive`, `release.extract`, `release.not-an-addon`,
 * `release.install`, `release.redirect`.
 */
export async function installRelease(
  spec: AddonSpec,
  opts: ReleaseInstallOptions,
): Promise<InstalledRelease> {
  const work = resolve(opts.root, opts.workDir);

  const source = await resolveSource(spec, opts);
  const asset = spec.kind === 'url' ? source.assets[0] : pickAsset(source, opts.asset);
  if (asset === undefined) {
    throw new BuilderError('release.no-asset', `${source.label} has no archive to install`);
  }
  const format = archiveFormat(asset.name);
  if (format === undefined) {
    throw new BuilderError(
      'release.unsupported-archive',
      `\`${asset.name}\` is not a .zip or .tar.gz archive; addon releases must be one of those`,
    );
  }

  await mkdir(work, { recursive: true });
  const temporary = await mkdtemp(join(work, '.release-'));

  try {
    const archive = join(temporary, format === 'zip' ? 'archive.zip' : 'archive.tar.gz');
    const digest = await download(asset, archive, source, source.label);
    verifyDigest(asset, digest, source.label);

    const staging = join(temporary, 'extract');
    await extractArchive(archive, format, staging, source.label);
    const addon = readReleaseAddon(staging, source.label);
    if (opts.validate === true) await validateStagedAddon(staging, addon);

    // Record what the tree came from and what it hashed to while it is still
    // staged, so the record installs atomically with the addon and a lock entry
    // can be verified later without the archive (see `installRecord.ts`).
    const integrity = `sha256-${digest}`;
    writeInstallRecord(staging, { integrity, digest: await hashAddonDirectory(staging) });
    const dir = await installAddon(work, staging, addon);

    const installed: InstalledRelease = {
      name: addon.resource,
      dir,
      version: addon.version,
      source: 'release',
      requires: addon.requires,
      kind: 'prebuilt',
      integrity,
      url: asset.url,
    };
    if (source.tag !== undefined) installed.tag = source.tag;
    if (source.pinned !== undefined) installed.pinned = source.pinned;
    return installed;
  } finally {
    // The archive, the staging tree and anything extracted on a failure path.
    await rm(temporary, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Turn a spec into the list of assets it offers. A direct URL is a one-asset
 * release; `gh:`/`gl:` ask the host's API, using `apiBase` when given.
 */
async function resolveSource(spec: AddonSpec, opts: ReleaseInstallOptions): Promise<ReleaseSource> {
  if (spec.kind === 'url') {
    return {
      label: spec.url,
      assets: [{ name: archiveName(spec.url), url: spec.url }],
    };
  }
  if (spec.kind === 'release') {
    return spec.host === 'github'
      ? fetchGitHubRelease(spec, opts.apiBase)
      : fetchGitLabRelease(spec, opts.apiBase);
  }
  throw new BuilderError(
    'release.unsupported-spec',
    `\`installRelease\` installs release archives, not a \`${spec.kind}\` spec`,
  );
}

/** File name of a direct URL, decoded and stripped of its query. */
function archiveName(url: string): string {
  const pathname = new URL(url).pathname;
  const segment = pathname.slice(pathname.lastIndexOf('/') + 1);
  if (segment === '') return 'archive';
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Resolve `gh:<owner>/<repo>[@<tag>]` through the GitHub REST API.
 *
 * Without a tag the repository's latest release is used. Assets expose
 * `browser_download_url` and, on newer API versions, a `digest` such as
 * `sha256:<hex>`.
 */
async function fetchGitHubRelease(
  spec: ReleaseAddonSpec,
  apiBase: string | undefined,
): Promise<ReleaseSource> {
  const base = trimSlash(apiBase ?? GITHUB_API);
  const path =
    spec.tag === undefined
      ? `/repos/${spec.repo}/releases/latest`
      : `/repos/${spec.repo}/releases/tags/${encodeURIComponent(spec.tag)}`;
  const label = `release ${spec.repo}${spec.tag === undefined ? ' (latest)' : `@${spec.tag}`}`;

  const payload = await requestJson(
    `${base}${path}`,
    requestHeaders('github', false, true),
    label,
    'github',
  );
  const release = requireRecord(payload, label);
  const assets = release.assets;
  if (assets !== undefined && !Array.isArray(assets)) {
    throw badResponse(label, 'an `assets` field that is not an array');
  }
  const tag = stringField(release.tag_name) ?? spec.tag;

  return {
    host: 'github',
    label,
    tag,
    pinned: spec.tag !== undefined,
    // GitHub serves assets from `github.com` (then redirects to object
    // storage); the API host is trusted too, which keeps an injected
    // `apiBase` working.
    tokenHosts: unique([...hostsOf(base), 'github.com', 'api.github.com']),
    assets: (assets ?? []).map((item) => {
      const asset = requireRecord(item, label);
      const name = stringField(asset.name);
      const url = stringField(asset.browser_download_url);
      if (name === undefined || url === undefined) {
        throw badResponse(label, 'an asset without `name`/`browser_download_url`');
      }
      const digest = stringField(asset.digest);
      return digest === undefined ? { name, url } : { name, url, digest };
    }),
  };
}

/**
 * Resolve `gl:<group>/<repo>[@<tag>]` through the GitLab API.
 *
 * GitLab publishes release files as `assets.links`; the source tarball GitLab
 * itself offers is not an addon asset and is never picked. Without a tag the
 * newest release from `/releases` is used.
 */
async function fetchGitLabRelease(
  spec: ReleaseAddonSpec,
  apiBase: string | undefined,
): Promise<ReleaseSource> {
  const base = trimSlash(apiBase ?? `https://${process.env.GITLAB_HOST || GITLAB_HOST}/api/v4`);
  const project = encodeURIComponent(spec.repo);
  const path =
    spec.tag === undefined
      ? `/projects/${project}/releases?per_page=1`
      : `/projects/${project}/releases/${encodeURIComponent(spec.tag)}`;
  const label = `release ${spec.repo}${spec.tag === undefined ? ' (latest)' : `@${spec.tag}`}`;

  let payload = await requestJson(
    `${base}${path}`,
    requestHeaders('gitlab', false, true),
    label,
    'gitlab',
  );
  if (Array.isArray(payload)) {
    const latest = payload[0];
    if (latest === undefined)
      throw new BuilderError('release.not-found', `${label} has no releases`);
    payload = latest;
  }
  const release = requireRecord(payload, label);
  const assets = release.assets;
  const links = assets === undefined ? undefined : requireRecord(assets, label).links;
  if (links !== undefined && !Array.isArray(links)) {
    throw badResponse(label, 'an `assets.links` field that is not an array');
  }
  const tag = stringField(release.tag_name) ?? spec.tag;

  return {
    host: 'gitlab',
    label,
    tag,
    pinned: spec.tag !== undefined,
    // Only the configured GitLab host owns the token: GitLab release links may
    // point at an object store or a mirror, and `PRIVATE-TOKEN` must not travel
    // there.
    tokenHosts: hostsOf(base),
    assets: (links ?? []).map((item) => {
      const link = requireRecord(item, label);
      const url = stringField(link.direct_asset_url) ?? stringField(link.url);
      const name = stringField(link.name) ?? (url === undefined ? undefined : archiveName(url));
      if (name === undefined || url === undefined) {
        throw badResponse(label, 'an asset link without `name`/`url`');
      }
      return { name, url };
    }),
  };
}

/**
 * Pick the one archive to install.
 *
 * Without `--asset` a release must offer exactly one supported archive; with
 * `--asset` the pattern must match exactly one. Both "nothing to pick" and
 * "too much to pick" name the candidates, because the next action is a
 * different command line.
 */
function pickAsset(source: ReleaseSource, requested: string | undefined): ReleaseAsset {
  const archives = source.assets.filter((asset) => archiveFormat(asset.name) !== undefined);
  const available = archives.map((asset) => asset.name);

  if (requested !== undefined) {
    const matches = archives.filter((asset) => matchesAssetName(asset.name, requested));
    const [match] = matches;
    if (matches.length === 1 && match !== undefined) return match;
    if (matches.length === 0) {
      throw new BuilderError(
        'release.no-asset',
        `${source.label} has no archive matching --asset=${requested}` +
          (available.length === 0
            ? '; it ships no .zip or .tar.gz asset'
            : `; available: ${available.join(', ')}`),
      );
    }
    throw new BuilderError(
      'release.ambiguous-asset',
      `${source.label} has ${matches.length} archives matching --asset=${requested} ` +
        `(${matches.map((asset) => asset.name).join(', ')}); pass a narrower --asset=<name|glob>`,
    );
  }

  if (archives.length === 0) {
    throw new BuilderError(
      'release.no-asset',
      `${source.label} has no .zip or .tar.gz asset; pass the archive URL directly instead`,
    );
  }
  if (archives.length > 1) {
    throw new BuilderError(
      'release.ambiguous-asset',
      `${source.label} has ${archives.length} archives (${available.join(', ')}); ` +
        'pass --asset=<name|glob> to choose one',
    );
  }
  const [asset] = archives;
  if (asset === undefined) {
    throw new BuilderError('release.no-asset', `${source.label} has no .zip or .tar.gz asset`);
  }
  return asset;
}

/** The supported archive format of `name`, judged by its suffix. */
function archiveFormat(name: string): ArchiveFormat | undefined {
  const lower = name.toLowerCase();
  if (lower.endsWith('.tar.gz')) return 'tar.gz';
  if (lower.endsWith('.zip')) return 'zip';
  return undefined;
}

/** `*`/`?` glob (or exact name) match for `--asset`. */
function matchesAssetName(name: string, pattern: string): boolean {
  if (!/[*?]/.test(pattern)) return name === pattern;
  const expression = pattern
    .split('')
    .map((character) => {
      if (character === '*') return '.*';
      if (character === '?') return '.';
      return character.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    })
    .join('');
  return new RegExp(`^${expression}$`).test(name);
}

/**
 * Ask a release API for JSON, turning transport and status failures into
 * `release.*` errors. The token env var is named in the message so the fix is
 * obvious.
 */
async function requestJson(
  url: string,
  headers: Record<string, string>,
  label: string,
  host: ReleaseHost,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, { headers });
  } catch (error) {
    throw new BuilderError(
      'release.network',
      `cannot reach ${label} at \`${url}\`: ${errorMessage(error)}`,
    );
  }
  if (!response.ok) {
    throw httpFailure(
      response.status,
      label,
      url,
      host,
      response.headers.get('x-ratelimit-remaining'),
    );
  }
  try {
    return await response.json();
  } catch (error) {
    throw badResponse(label, `invalid JSON (${errorMessage(error)})`);
  }
}

/**
 * Stream one asset into `file`, hashing the bytes on the way. The digest is
 * returned rather than read back, so a truncated response cannot be recorded
 * as complete.
 */
async function download(
  asset: ReleaseAsset,
  file: string,
  source: ReleaseSource,
  label: string,
): Promise<string> {
  const response = await openAsset(asset, source, label);
  if (!response.ok) {
    throw httpFailure(
      response.status,
      `download of \`${asset.name}\` for ${label}`,
      asset.url,
      source.host,
      response.headers.get('x-ratelimit-remaining'),
    );
  }

  const body = response.body;
  if (body === null) {
    throw new BuilderError(
      'release.download',
      `the download of \`${asset.name}\` for ${label} returned no body`,
    );
  }

  const hash = createHash('sha256');
  try {
    await pipeline(
      Readable.fromWeb(body as unknown as Parameters<typeof Readable.fromWeb>[0]),
      new Transform({
        transform(chunk, _encoding, callback) {
          hash.update(chunk as Buffer);
          callback(null, chunk);
        },
      }),
      createWriteStream(file),
    );
  } catch (error) {
    throw new BuilderError(
      'release.download',
      `cannot save the archive of ${label}: ${errorMessage(error)}`,
    );
  }
  return hash.digest('hex');
}

/**
 * Open an asset download, following redirects by hand.
 *
 * A trusted asset URL may answer with a redirect to a mirror or object store,
 * and the credential decision has to be made again for the redirect target.
 * `fetch` strips `authorization` on a cross-origin redirect but forwards
 * custom headers such as `private-token`, so redirects are never left to it:
 * with `redirect: 'manual'` every hop passes through
 * {@link isTrustedDownload}, and a hop that leaves the trusted hosts is
 * requested without the token.
 */
async function openAsset(
  asset: ReleaseAsset,
  source: ReleaseSource,
  label: string,
): Promise<Response> {
  let url = asset.url;

  for (let request = 0; request < MAX_DOWNLOAD_REQUESTS; request += 1) {
    let response: Response;
    try {
      response = await fetch(url, {
        redirect: 'manual',
        headers: requestHeaders(source.host, true, isTrustedDownload(url, source.tokenHosts)),
      });
    } catch (error) {
      throw new BuilderError(
        'release.network',
        `cannot download \`${asset.name}\` of ${label}: ${errorMessage(error)}`,
      );
    }

    if (!REDIRECT_STATUSES.has(response.status)) return response;

    const location = response.headers.get('location');
    await discardBody(response);

    if (location === null || location === '') {
      throw new BuilderError(
        'release.redirect',
        `the download of \`${asset.name}\` for ${label} answered ${response.status} ` +
          'without a Location header',
      );
    }
    let target: URL;
    try {
      target = new URL(location, url);
    } catch (error) {
      throw new BuilderError(
        'release.redirect',
        `the download of \`${asset.name}\` for ${label} redirected to ` +
          `\`${location}\`, which is not a valid URL: ${errorMessage(error)}`,
      );
    }
    // A `file:` (or any other non-http) target is not a download the builder
    // can make: following it would either fail as a network error or, worse,
    // read the local filesystem. Name the URL and refuse it as a redirect.
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      throw new BuilderError(
        'release.redirect',
        `the download of \`${asset.name}\` for ${label} redirected to ` +
          `\`${target.toString()}\`, which is not an http(s) URL`,
      );
    }
    url = target.toString();
  }

  throw new BuilderError(
    'release.redirect',
    `the download of \`${asset.name}\` for ${label} did not finish within ` +
      `${MAX_DOWNLOAD_REQUESTS} requests; the mirror is probably redirecting in a loop`,
  );
}

/** Drop a redirect response's body so the connection can be reused. */
async function discardBody(response: Response): Promise<void> {
  if (response.body === null) return;
  await response.body.cancel().catch(() => undefined);
}

/**
 * Check the computed digest against a `sha256:<hex>` published by the host.
 *
 * A release may publish a digest in another algorithm (`sha512:`), which this
 * builder cannot check. Silently skipping it would trust bytes nobody verified,
 * so an unusable algorithm is `release.integrity` — the same code as a
 * mismatch, since the download cannot be verified either way.
 */
function verifyDigest(asset: ReleaseAsset, digest: string, label: string): void {
  if (asset.digest === undefined) return;

  const separator = asset.digest.indexOf(':');
  if (separator === -1) {
    throw new BuilderError(
      'release.integrity',
      `\`${asset.name}\` of ${label} publishes a malformed digest ${JSON.stringify(asset.digest)}; ` +
        'expected `sha256:<hex>`',
    );
  }

  const algorithm = asset.digest.slice(0, separator).toLowerCase();
  if (algorithm !== 'sha256') {
    throw new BuilderError(
      'release.integrity',
      `\`${asset.name}\` of ${label} publishes a \`${algorithm}\` digest, but only sha256 can be ` +
        'verified; refusing to install bytes nothing can check',
    );
  }

  const declared = asset.digest.slice(separator + 1).toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(declared)) {
    throw new BuilderError(
      'release.integrity',
      `\`${asset.name}\` of ${label} publishes a malformed sha256 digest ${JSON.stringify(asset.digest)}`,
    );
  }
  if (declared !== digest) {
    throw new BuilderError(
      'release.integrity',
      `\`${asset.name}\` of ${label} has sha256 ${digest}, but the release declares ${declared}`,
    );
  }
}

/** Unpack `file` into `target`, rejecting entries that would leave it. */
async function extractArchive(
  file: string,
  format: ArchiveFormat,
  target: string,
  label: string,
): Promise<void> {
  await mkdir(target, { recursive: true });
  try {
    if (format === 'zip') extractZip(file, target, label);
    else await extractTarball(file, target, label);
  } catch (error) {
    if (error instanceof BuilderError) throw error;
    throw new BuilderError(
      'release.extract',
      `cannot extract the archive of ${label}: ${errorMessage(error)}`,
    );
  }
}

/**
 * Extract a `.zip` after screening every entry name and mode.
 *
 * A symlink entry is refused exactly as the server download's screen refuses
 * it: the link target would be resolved on the host after unpacking, so a
 * "file" in the archive could be any path outside the staging tree.
 */
function extractZip(file: string, target: string, label: string): void {
  let archive: AdmZip;
  try {
    archive = new AdmZip(file);
  } catch (error) {
    throw new BuilderError(
      'release.bad-archive',
      `the archive of ${label} is not a readable zip: ${errorMessage(error)}`,
    );
  }

  for (const entry of archive.getEntries()) {
    safeEntry(entry.entryName, label);
    if (isSymlinkEntry(entry)) {
      throw new BuilderError(
        'release.bad-archive',
        `the archive of ${label} contains the symlink \`${entry.entryName}\`; ` +
          'addon archives may hold regular files and directories only',
      );
    }
  }
  archive.extractAllTo(target, true);
}

/**
 * Extract a `.tar.gz`: list and screen every entry first, so a link or a
 * traversal entry is refused before anything is written, then unpack with
 * `preservePaths` off as a second line of defence.
 *
 * The list pass only records entries; the checks run on the recorded list
 * rather than inside tar's callbacks, where a thrown error has no defined
 * destination. PAX metadata entries are allowed through the screen — they are
 * how long and non-ASCII names travel — but the extraction filter writes only
 * files and directories, so a metadata entry can never touch the disk.
 */
async function extractTarball(file: string, target: string, label: string): Promise<void> {
  const entries: { path: string; type: string }[] = [];
  await listTar({
    file,
    onReadEntry: (entry) => {
      entries.push({ path: entry.path, type: entry.type });
    },
  });

  for (const entry of entries) {
    safeEntry(entry.path, label);
    if (!TAR_ENTRY_TYPES.has(entry.type)) {
      throw new BuilderError(
        'release.bad-archive',
        `the archive of ${label} contains \`${entry.path}\` of type \`${entry.type}\`; ` +
          'addon archives may hold regular files and directories only',
      );
    }
  }

  await extractTar({
    file,
    cwd: target,
    preservePaths: false,
    strict: true,
    // Already screened above; skip rather than throw from inside tar if the
    // second parse ever disagrees. Metadata entries are skipped here too.
    filter: (path, entry) => isPlainEntry(path) && isExtractableEntry(entry),
  });
}

/** True for entries the unpacker should write: files and directories only. */
function isExtractableEntry(entry: Stats | ReadEntry): boolean {
  return 'type' in entry && TAR_FILE_TYPES.has(entry.type);
}

/** True when an entry name is a plain relative path; see {@link safeEntry}. */
function isPlainEntry(entry: string): boolean {
  const posix = entry.replace(/\\/g, '/');
  const segments = posix.split('/').filter((segment) => segment !== '' && segment !== '.');
  return (
    !posix.startsWith('/') &&
    !/^[a-zA-Z]:\//.test(posix) &&
    !posix.startsWith('//') &&
    segments.length > 0 &&
    !segments.includes('..')
  );
}

/**
 * Normalize an archive entry name and refuse anything that is not a plain
 * relative path: an absolute entry, a Windows drive, or a `..` segment could
 * write outside the staging tree.
 */
function safeEntry(entry: string, label: string): void {
  const posix = entry.replace(/\\/g, '/');
  if (posix.startsWith('/') || /^[a-zA-Z]:\//.test(posix) || posix.startsWith('//')) {
    throw new BuilderError(
      'release.bad-archive',
      `the archive of ${label} contains the absolute path \`${entry}\``,
    );
  }

  const segments = posix.split('/').filter((segment) => segment !== '' && segment !== '.');
  if (segments.includes('..')) {
    throw new BuilderError(
      'release.bad-archive',
      `the archive of ${label} contains \`${entry}\`, which escapes the archive root`,
    );
  }
  if (segments.length === 0) {
    throw new BuilderError(
      'release.bad-archive',
      `the archive of ${label} contains an entry with no path`,
    );
  }
}

/**
 * Read the addon contract out of the unpacked archive: a `package.json` marker
 * and `resource.toml`, both at the root. Every missing or malformed piece is
 * reported as `release.not-an-addon`, because from the project's point of view
 * the archive simply is not an addon.
 *
 * The marker is read first: an archive that has `resource.toml` but no marker
 * is a package that is not an addon, and saying so (`package.missing-marker`)
 * is more useful than reporting a manifest that is actually there.
 */
function readReleaseAddon(root: string, label: string): AddonPackage {
  let addon: AddonPackage;
  try {
    addon = readAddonPackage(root);
  } catch (error) {
    if (error instanceof AddonError) {
      throw new BuilderError(
        'release.not-an-addon',
        `the archive of ${label} is not a CyberMP addon: ${error.message}`,
      );
    }
    throw error;
  }

  if (!isRegularFile(join(root, 'resource.toml'))) {
    throw new BuilderError(
      'release.not-an-addon',
      `the archive of ${label} has no resource.toml at its root; ` +
        'an addon archive must contain package.json and resource.toml at the top level',
    );
  }

  return addon;
}

/**
 * Validate the unpacked addon while it is still in the staging directory.
 *
 * `readReleaseAddon` only checks the archive contract (`package.json` marker and
 * `resource.toml` at the root); the manifest and every path it references are
 * checked here, before {@link installAddon} moves the old installation aside.
 * A rejected archive therefore cannot destroy the version already installed.
 */
async function validateStagedAddon(staging: string, addon: AddonPackage): Promise<void> {
  const validation = await validateAddon(staging, { kind: 'prebuilt' });
  if (!validation.ok) {
    throw invalidAddonError(`\`${addon.resource}\``, validation.issues);
  }
}

/**
 * Move the unpacked tree to `<workDir>/addons/<resource>`, replacing a previous
 * installation of the same resource.
 *
 * The replacement is a two-step rename: the old directory is moved aside, then
 * the new one is renamed into place, and only then is the old one deleted. If
 * the second rename fails the old directory is put back, so a failed
 * reinstall leaves the previous addon usable. Both paths live under the work
 * directory, so neither rename copies data.
 *
 * Leftover `.previous-*` trees from a run that died mid-swap are swept first:
 * they are debris at best and a hidden copy of an addon at worst.
 */
async function installAddon(work: string, staging: string, addon: AddonPackage): Promise<string> {
  const addonsDir = join(work, 'addons');
  const destination = join(addonsDir, addon.resource);

  await mkdir(addonsDir, { recursive: true });
  await sweepStaleInstalls(addonsDir);

  let previous: string | undefined;
  if (existsSync(destination)) {
    previous = join(addonsDir, `.previous-${addon.resource}-${randomUUID()}`);
    try {
      await rename(destination, previous);
    } catch (error) {
      throw new BuilderError(
        'release.install',
        `cannot move the previous install of \`${addon.resource}\` aside: ${errorMessage(error)}`,
      );
    }
  }

  try {
    await rename(staging, destination);
  } catch (error) {
    if (previous !== undefined) {
      // Restore the old install; if even that fails, the directory is still
      // under its `.previous-*` name inside the work directory.
      await rename(previous, destination).catch(() => undefined);
    }
    throw new BuilderError(
      'release.install',
      `cannot install \`${addon.resource}\` into \`${destination}\`: ${errorMessage(error)}`,
    );
  }

  if (previous !== undefined) {
    // The new install is already in place; failing to delete the old copy must
    // not fail the install.
    await rm(previous, { recursive: true, force: true }).catch(() => undefined);
  }

  try {
    return await realpath(destination);
  } catch {
    return destination;
  }
}

/**
 * Remove `.previous-*` trees left under `addonsDir` by a run that died between
 * the two renames of {@link installAddon}.
 *
 * Only that shape is removed: every other entry is an installation (or
 * somebody else's file) and stays. Best effort, like the server sweep — a tree
 * that cannot be removed must not fail an otherwise good install.
 */
async function sweepStaleInstalls(addonsDir: string): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(addonsDir);
  } catch {
    return;
  }

  for (const name of entries) {
    if (!name.startsWith('.previous-')) continue;
    await rm(join(addonsDir, name), { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Headers for an API call or an asset download, including the host token. */
function requestHeaders(
  host: ReleaseHost | undefined,
  download: boolean,
  sendToken: boolean,
): Record<string, string> {
  const headers: Record<string, string> = { 'user-agent': 'cybermp-resource-builder' };

  if (host === 'github') {
    headers.accept = download ? 'application/octet-stream' : 'application/vnd.github+json';
    headers['x-github-api-version'] = '2022-11-28';
    const token = process.env.GITHUB_TOKEN;
    if (sendToken && token !== undefined && token !== '') {
      headers.authorization = `Bearer ${token}`;
    }
  } else if (host === 'gitlab') {
    headers.accept = download ? 'application/octet-stream' : 'application/json';
    const token = process.env.GITLAB_TOKEN;
    if (sendToken && token !== undefined && token !== '') {
      headers['private-token'] = token;
    }
  } else if (download) {
    // A direct URL: no token is ever sent to an arbitrary host.
    headers.accept = 'application/octet-stream';
  }

  return headers;
}

/**
 * True when a token may be sent to `url`. Release hosts may point an asset at
 * a mirror or object store; the credential is scoped to the hosts the release
 * API was configured with.
 */
function isTrustedDownload(url: string, tokenHosts: readonly string[] | undefined): boolean {
  if (tokenHosts === undefined) return false;
  const [host] = hostsOf(url);
  return host !== undefined && tokenHosts.includes(host);
}

/** `host[:port]` of a URL, or `[]` when it does not parse. */
function hostsOf(url: string): string[] {
  try {
    return [new URL(url).host];
  } catch {
    return [];
  }
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/**
 * Map an HTTP failure onto a code the user can act on: a token for a private
 * repository or a rate limit, the repository/tag for a 404, and a plain status
 * otherwise.
 */
function httpFailure(
  status: number,
  what: string,
  url: string,
  host: ReleaseHost | undefined,
  remaining: string | null,
): BuilderError {
  let token: string | undefined;
  if (host === 'github') token = 'GITHUB_TOKEN';
  else if (host === 'gitlab') token = 'GITLAB_TOKEN';

  if (status === 429 || (status === 403 && remaining === '0')) {
    return new BuilderError(
      'release.rate-limit',
      `${what} was rate limited at \`${url}\`` +
        (token === undefined ? '' : `; set ${token} to raise the limit`),
    );
  }
  if (status === 401 || status === 403) {
    return new BuilderError(
      'release.auth',
      `${what} is not readable anonymously at \`${url}\` (status ${status})` +
        (token === undefined
          ? '; the link may be private, expired or need a signed URL'
          : `; set ${token} when the repository is private`),
    );
  }
  if (status === 404) {
    return new BuilderError(
      'release.not-found',
      `${what} was not found at \`${url}\`; check the repository name and tag`,
    );
  }
  return new BuilderError('release.http', `${what} failed with status ${status} at \`${url}\``);
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw badResponse(label, 'a payload that is not an object');
  }
  return value as Record<string, unknown>;
}

function badResponse(label: string, detail: string): BuilderError {
  return new BuilderError('release.bad-response', `${label} returned ${detail}`);
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

function trimSlash(value: string): string {
  return value.replace(/\/+$/, '');
}

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
