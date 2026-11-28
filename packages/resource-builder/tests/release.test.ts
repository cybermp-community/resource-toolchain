import { createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import AdmZip from 'adm-zip';
import { c as createTar } from 'tar';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { installRelease } from '../src/addons/sources/release.js';
import { parseAddonSpec } from '../src/addons/sources/spec.js';

let ROOT: string;
let WORK: string;
let SERVER_URL: string;
let FOREIGN_URL: string;

let tempRoot: string;
let server: Server;
let foreignServer: Server;

/** `PRIVATE-TOKEN` values seen by the release API: the token is welcome here. */
const apiTokenHeaders: (string | string[] | undefined)[] = [];
/** `PRIVATE-TOKEN` values seen by the main host's asset routes, hop by hop. */
const assetTokenHeaders: (string | string[] | undefined)[] = [];
/** `PRIVATE-TOKEN` values seen by the foreign asset host: must always be empty. */
const foreignTokenHeaders: (string | string[] | undefined)[] = [];
/** Requests answered by the self-redirecting asset route, for the bound test. */
let loopRequests = 0;

const HUD = {
  'package.json': JSON.stringify(
    { name: '@acme/hud', version: '1.2.0', cybermp: { resource: 'hud' } },
    null,
    2,
  ),
  'resource.toml': 'client_script = "client.js"\n',
  'client.js': 'console.log("hud");\n',
};

const HUD2 = {
  'package.json': JSON.stringify(
    { name: '@acme/hud2', version: '2.0.0', cybermp: { resource: 'hud2' } },
    null,
    2,
  ),
  'resource.toml': 'client_script = "client.js"\n',
  'client.js': 'console.log("hud2");\n',
};

const MULTI = {
  'package.json': JSON.stringify(
    { name: '@acme/multi', version: '1.0.0', cybermp: { resource: 'multi' } },
    null,
    2,
  ),
  'resource.toml': 'client_script = "client.js"\n',
  'client.js': 'console.log("multi");\n',
};

const TAMPERED = {
  'package.json': JSON.stringify(
    { name: '@acme/tampered', version: '1.0.0', cybermp: { resource: 'tampered' } },
    null,
    2,
  ),
  'resource.toml': 'client_script = "client.js"\n',
  'client.js': 'console.log("tampered");\n',
};

/** A package with neither the `cybermp` marker nor a manifest to declare one. */
const BAD = {
  'package.json': JSON.stringify({ name: '@acme/bad', version: '1.0.0' }, null, 2),
  'client.js': 'console.log("bad");\n',
};

const GITLAB = {
  'package.json': JSON.stringify(
    { name: '@acme/glhud', version: '1.0.0', cybermp: { resource: 'glhud' } },
    null,
    2,
  ),
  'resource.toml': 'client_script = "client.js"\n',
  'client.js': 'console.log("gitlab");\n',
};

const PRIVATE = {
  'package.json': JSON.stringify(
    { name: '@acme/privatehud', version: '1.0.0', cybermp: { resource: 'privatehud' } },
    null,
    2,
  ),
  'resource.toml': 'client_script = "client.js"\n',
  'client.js': 'console.log("private");\n',
};

const LONG_NAME = `${'l'.repeat(120)}.txt`;

/** Long and non-ASCII names: a packer emits PAX extended headers for these. */
const PAX = {
  'package.json': JSON.stringify(
    { name: '@acme/pax', version: '1.0.0', cybermp: { resource: 'pax' } },
    null,
    2,
  ),
  'resource.toml': 'file = "assets/*.txt"\n',
  [`assets/${LONG_NAME}`]: 'long name\n',
  'assets/ünïcode.txt': 'unicode\n',
};

/** A well-formed addon wrapped in one top-level directory. */
const NESTED = {
  'hud/package.json': JSON.stringify(
    { name: '@acme/nested', version: '1.0.0', cybermp: { resource: 'nested' } },
    null,
    2,
  ),
  'hud/resource.toml': 'client_script = "client.js"\n',
  'hud/client.js': 'console.log("nested");\n',
};

/** A manifest next to a `package.json` that carries no `cybermp` marker. */
const NO_MARKER = {
  'package.json': JSON.stringify({ name: '@acme/no-marker', version: '1.0.0' }, null, 2),
  'resource.toml': 'client_script = "client.js"\n',
};

const ESCAPE = {
  'package.json': JSON.stringify(
    { name: '@acme/escape', version: '1.0.0', cybermp: { resource: 'escape' } },
    null,
    2,
  ),
  'resource.toml': 'client_script = "client.js"\n',
  'client.js': 'console.log("escape");\n',
};

const ABSOLUTE = {
  'package.json': JSON.stringify(
    { name: '@acme/absolute', version: '1.0.0', cybermp: { resource: 'absolute' } },
    null,
    2,
  ),
  'resource.toml': 'client_script = "client.js"\n',
  'client.js': 'console.log("absolute");\n',
};

const SYMLINK = {
  'package.json': JSON.stringify(
    { name: '@acme/symlink', version: '1.0.0', cybermp: { resource: 'symlink' } },
    null,
    2,
  ),
  'resource.toml': 'client_script = "client.js"\n',
  'client.js': 'console.log("symlink");\n',
};

const SPECIAL = {
  'package.json': JSON.stringify(
    { name: '@acme/special', version: '1.0.0', cybermp: { resource: 'special' } },
    null,
    2,
  ),
  'resource.toml': 'client_script = "client.js"\n',
  'client.js': 'console.log("special");\n',
};

const REDIRECT = {
  'package.json': JSON.stringify(
    { name: '@acme/redirected', version: '1.0.0', cybermp: { resource: 'redirected' } },
    null,
    2,
  ),
  'resource.toml': 'client_script = "client.js"\n',
  'client.js': 'console.log("redirected");\n',
};

const HOPPED = {
  'package.json': JSON.stringify(
    { name: '@acme/hopped', version: '1.0.0', cybermp: { resource: 'hopped' } },
    null,
    2,
  ),
  'resource.toml': 'client_script = "client.js"\n',
  'client.js': 'console.log("hopped");\n',
};

const addonTar = await tarball(HUD);
const addonZip = await zip(HUD2);
const multiZip = await zip(MULTI);
const multiTar = await tarball(MULTI);
const tamperedZip = await zip(TAMPERED);
const badZip = await zip(BAD);
const glZip = await zip(GITLAB);
const privateZip = await zip(PRIVATE);
const paxTar = await tarball(PAX);
const nestedZip = await zip(NESTED);
const noMarkerZip = await zip(NO_MARKER);
const escapeZip = await zipWithEntryNamed(ESCAPE, '../outside.txt');
const absoluteZip = await zipWithEntryNamed(ABSOLUTE, '/absolute.txt');
const symlinkZip = await zipWithSymlinkEntry(SYMLINK);
const specialTar = await craftTarball(SPECIAL, [
  { name: 'link', type: '2', linkpath: '../outside' },
  { name: 'dev0', type: '3' },
  { name: 'fifo0', type: '6' },
]);
const redirectZip = await zip(REDIRECT);
const hoppedZip = await zip(HOPPED);

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

beforeAll(async () => {
  tempRoot = await mkdtemp(join(tmpdir(), 'cybermp-release-'));
  ROOT = join(tempRoot, 'project');
  WORK = join(tempRoot, 'work');
  await mkdir(ROOT, { recursive: true });

  server = await listen(handleRequest);
  SERVER_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  foreignServer = await listen(handleForeignRequest);
  FOREIGN_URL = `http://127.0.0.1:${(foreignServer.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await close(foreignServer);
  await close(server);
  await rm(tempRoot, { recursive: true, force: true });
});

describe('parseAddonSpec', () => {
  it('parses every supported spec form', () => {
    expect(parseAddonSpec('@scope/hud')).toEqual({ kind: 'npm', name: '@scope/hud' });
    expect(parseAddonSpec('gh:acme/hud@v1.2.0')).toEqual({
      kind: 'release',
      host: 'github',
      repo: 'acme/hud',
      tag: 'v1.2.0',
    });
    expect(parseAddonSpec('gl:acme/hud@v1.2.0')).toMatchObject({ kind: 'release', host: 'gitlab' });
    expect(parseAddonSpec('https://example.com/hud.zip')).toMatchObject({ kind: 'url' });
    expect(parseAddonSpec('./addons/hud')).toMatchObject({ kind: 'path' });
  });

  it('omits the tag of a moving release spec and keeps an npm range apart', () => {
    expect(parseAddonSpec('gh:acme/hud')).toEqual({
      kind: 'release',
      host: 'github',
      repo: 'acme/hud',
    });
    expect(parseAddonSpec('@scope/hud@^1.2.0')).toEqual({
      kind: 'npm',
      name: '@scope/hud',
      range: '^1.2.0',
    });
  });
});

describe('installRelease', () => {
  it('downloads, verifies and extracts the single asset', async () => {
    const addon = await installRelease(parseAddonSpec(`gh:acme/hud@v1.2.0`), {
      root: ROOT,
      workDir: WORK,
      apiBase: SERVER_URL,
    });
    expect(addon.name).toBe('hud');
    expect(existsSync(join(addon.dir, 'resource.toml'))).toBe(true);
    expect(addon.integrity).toMatch(/^sha256-/);
    expect(addon.integrity).toBe(`sha256-${sha256(addonTar)}`);
    expect(existsSync(join(WORK, 'addons', 'hud', 'client.js'))).toBe(true);
    expect(addon.url).toBe(`${SERVER_URL}/assets/hud-1.2.0.tar.gz`);
    expect(addon.tag).toBe('v1.2.0');
    expect(addon.pinned).toBe(true);
  });

  it('requires --asset when a release has several archives', async () => {
    await expect(
      installRelease(parseAddonSpec(`gh:acme/multi@v1.0.0`), {
        root: ROOT,
        workDir: WORK,
        apiBase: SERVER_URL,
      }),
    ).rejects.toThrowError(/release\.ambiguous-asset.*--asset/);
  });

  it('rejects an archive without the addon contract', async () => {
    await expect(
      installRelease(parseAddonSpec(`${SERVER_URL}/assets/bad.zip`), { root: ROOT, workDir: WORK }),
    ).rejects.toThrowError(/release\.not-an-addon/);
  });

  it('honours --asset when a release has several archives', async () => {
    const addon = await installRelease(parseAddonSpec(`gh:acme/multi@v1.0.0`), {
      root: ROOT,
      workDir: WORK,
      apiBase: SERVER_URL,
      asset: '*.zip',
    });
    expect(addon.name).toBe('multi');
    expect(addon.integrity).toBe(`sha256-${sha256(multiZip)}`);
    expect(addon.url).toBe(`${SERVER_URL}/assets/multi-1.0.0.zip`);
    expect(existsSync(join(addon.dir, 'resource.toml'))).toBe(true);
  });

  it('installs an archive served by a direct URL', async () => {
    const addon = await installRelease(parseAddonSpec(`${SERVER_URL}/assets/hud2.zip`), {
      root: ROOT,
      workDir: WORK,
    });
    expect(addon.name).toBe('hud2');
    expect(addon.version).toBe('2.0.0');
    expect(addon.source).toBe('release');
    expect(addon.url).toBe(`${SERVER_URL}/assets/hud2.zip`);
    expect(addon.tag).toBeUndefined();
    expect(addon.pinned).toBeUndefined();
    expect(existsSync(join(addon.dir, 'resource.toml'))).toBe(true);
  });

  it('resolves a GitLab release through the API', async () => {
    const addon = await installRelease(parseAddonSpec(`gl:acme/glhud@v1.0.0`), {
      root: ROOT,
      workDir: WORK,
      apiBase: `${SERVER_URL}/api/v4`,
    });
    expect(addon.name).toBe('glhud');
    expect(addon.version).toBe('1.0.0');
    expect(addon.integrity).toBe(`sha256-${sha256(glZip)}`);
    expect(addon.tag).toBe('v1.0.0');
    expect(addon.pinned).toBe(true);
    expect(existsSync(join(addon.dir, 'resource.toml'))).toBe(true);
  });

  it('scopes the GitLab token to the GitLab host', async () => {
    const previous = process.env.GITLAB_TOKEN;
    process.env.GITLAB_TOKEN = 'test-gitlab-token';
    apiTokenHeaders.length = 0;
    foreignTokenHeaders.length = 0;
    try {
      const addon = await installRelease(parseAddonSpec(`gl:acme/privatehud@v1.0.0`), {
        root: ROOT,
        workDir: WORK,
        apiBase: `${SERVER_URL}/api/v4`,
      });

      expect(addon.name).toBe('privatehud');
      expect(addon.url).toBe(`${FOREIGN_URL}/privatehud.zip`);
      // The API host owns the token…
      expect(apiTokenHeaders).toContain('test-gitlab-token');
      // …but the mirror the asset lives on never sees it.
      expect(foreignTokenHeaders).toHaveLength(1);
      expect(foreignTokenHeaders.every((value) => value === undefined)).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.GITLAB_TOKEN;
      else process.env.GITLAB_TOKEN = previous;
    }
  });

  it('drops the GitLab token when the download redirects to another host', async () => {
    const previous = process.env.GITLAB_TOKEN;
    process.env.GITLAB_TOKEN = 'test-gitlab-token';
    apiTokenHeaders.length = 0;
    assetTokenHeaders.length = 0;
    foreignTokenHeaders.length = 0;
    try {
      const addon = await installRelease(parseAddonSpec(`gl:acme/redirected@v1.0.0`), {
        root: ROOT,
        workDir: WORK,
        apiBase: `${SERVER_URL}/api/v4`,
      });

      expect(addon.name).toBe('redirected');
      // The trusted first hop is asked with the token…
      expect(assetTokenHeaders).toEqual(['test-gitlab-token']);
      // …the mirror it redirects to is not, and the download still succeeds.
      expect(foreignTokenHeaders).toHaveLength(1);
      expect(foreignTokenHeaders[0]).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.GITLAB_TOKEN;
      else process.env.GITLAB_TOKEN = previous;
    }
  });

  it('keeps the GitLab token when the download redirects within the host', async () => {
    const previous = process.env.GITLAB_TOKEN;
    process.env.GITLAB_TOKEN = 'test-gitlab-token';
    assetTokenHeaders.length = 0;
    try {
      const addon = await installRelease(parseAddonSpec(`gl:acme/hopped@v1.0.0`), {
        root: ROOT,
        workDir: WORK,
        apiBase: `${SERVER_URL}/api/v4`,
      });

      expect(addon.name).toBe('hopped');
      // Both hops stay on the configured GitLab host, so both carry the token.
      expect(assetTokenHeaders).toEqual(['test-gitlab-token', 'test-gitlab-token']);
    } finally {
      if (previous === undefined) delete process.env.GITLAB_TOKEN;
      else process.env.GITLAB_TOKEN = previous;
    }
  });

  it('reports release.no-asset when a release ships no archive', async () => {
    await expect(
      installRelease(parseAddonSpec('gh:acme/sources-only@v1.0.0'), {
        root: ROOT,
        workDir: WORK,
        apiBase: SERVER_URL,
      }),
    ).rejects.toThrowError(/release\.no-asset/);
  });

  it('refuses an archive whose digest does not match the release metadata', async () => {
    await expect(
      installRelease(parseAddonSpec('gh:acme/tampered@v1.0.0'), {
        root: ROOT,
        workDir: WORK,
        apiBase: SERVER_URL,
      }),
    ).rejects.toThrowError(/release\.integrity/);
  });

  it('refuses a digest in an algorithm it cannot verify', async () => {
    // A sha512 digest was skipped silently, which installed bytes nobody
    // checked. It is release.integrity now, naming the algorithm.
    await expect(
      installRelease(parseAddonSpec('gh:acme/other-digest@v1.0.0'), {
        root: ROOT,
        workDir: WORK,
        apiBase: SERVER_URL,
      }),
    ).rejects.toThrowError(/release\.integrity.*sha512/);
  });

  it('stops a redirect loop at the request cap', async () => {
    loopRequests = 0;

    await expect(
      installRelease(parseAddonSpec(`${SERVER_URL}/assets/loop.zip`), {
        root: ROOT,
        workDir: WORK,
      }),
    ).rejects.toThrowError(/release\.redirect.*10 requests/);

    // The cap is requests, not redirects: the first download counts, so the
    // server sees exactly ten.
    expect(loopRequests).toBe(10);
  });

  it('accepts a PAX-formatted archive with long and non-ASCII names', async () => {
    const addon = await installRelease(parseAddonSpec(`${SERVER_URL}/assets/pax.tar.gz`), {
      root: ROOT,
      workDir: WORK,
    });
    expect(addon.name).toBe('pax');
    expect(existsSync(join(addon.dir, 'assets', LONG_NAME))).toBe(true);
    expect(existsSync(join(addon.dir, 'assets', 'ünïcode.txt'))).toBe(true);
  });

  it('rejects an archive with the addon one directory deep', async () => {
    await expect(
      installRelease(parseAddonSpec(`${SERVER_URL}/assets/nested.zip`), {
        root: ROOT,
        workDir: WORK,
      }),
    ).rejects.toThrowError(/release\.not-an-addon/);
    expect(existsSync(join(WORK, 'addons', 'nested'))).toBe(false);
  });

  it('reports the marker code when an archive has a manifest but no marker', async () => {
    await expect(
      installRelease(parseAddonSpec(`${SERVER_URL}/assets/no-marker.zip`), {
        root: ROOT,
        workDir: WORK,
      }),
    ).rejects.toThrowError(/release\.not-an-addon.*package\.missing-marker/);
  });

  it('replaces a previous install without leaving the old copy behind', async () => {
    await installRelease(parseAddonSpec(`${SERVER_URL}/assets/hud2.zip`), {
      root: ROOT,
      workDir: WORK,
    });
    const addon = await installRelease(parseAddonSpec(`${SERVER_URL}/assets/hud2.zip`), {
      root: ROOT,
      workDir: WORK,
    });

    expect(existsSync(join(addon.dir, 'client.js'))).toBe(true);
    expect(
      readdirSync(join(WORK, 'addons')).filter((name) => name.startsWith('.previous-')),
    ).toEqual([]);
  });

  it('sweeps a leftover .previous tree before installing', async () => {
    const first = await installRelease(parseAddonSpec(`${SERVER_URL}/assets/hud2.zip`), {
      root: ROOT,
      workDir: WORK,
    });
    const leftover = join(WORK, 'addons', '.previous-hud2-crashed-run');
    await mkdir(leftover, { recursive: true });
    await writeFile(join(leftover, 'stale.js'), '// stale\n');

    const addon = await installRelease(parseAddonSpec(`${SERVER_URL}/assets/hud2.zip`), {
      root: ROOT,
      workDir: WORK,
    });

    expect(existsSync(leftover)).toBe(false);
    expect(addon.dir).toBe(first.dir);
    expect(await readFile(join(addon.dir, 'client.js'), 'utf8')).toBe('console.log("hud2");\n');
    expect(
      readdirSync(join(WORK, 'addons')).filter((name) => name.startsWith('.previous-')),
    ).toEqual([]);
  });

  it('refuses a zip entry that escapes the archive root', async () => {
    const destination = join(WORK, 'addons', 'escape');
    await mkdir(destination, { recursive: true });
    await writeFile(join(destination, 'keep.txt'), 'keep');

    await expect(
      installRelease(parseAddonSpec(`${SERVER_URL}/assets/escape.zip`), {
        root: ROOT,
        workDir: WORK,
      }),
    ).rejects.toThrowError(/release\.bad-archive/);

    // The previous contents are untouched and no staging tree is left behind.
    expect(existsSync(join(destination, 'keep.txt'))).toBe(true);
    expect(releaseTempDirs()).toEqual([]);
  });

  it('refuses an absolute path in a zip entry', async () => {
    await expect(
      installRelease(parseAddonSpec(`${SERVER_URL}/assets/absolute.zip`), {
        root: ROOT,
        workDir: WORK,
      }),
    ).rejects.toThrowError(/release\.bad-archive/);
    expect(existsSync(join(WORK, 'addons', 'absolute'))).toBe(false);
    expect(releaseTempDirs()).toEqual([]);
  });

  it('refuses a symlink entry in a zip archive', async () => {
    await expect(
      installRelease(parseAddonSpec(`${SERVER_URL}/assets/symlink.zip`), {
        root: ROOT,
        workDir: WORK,
      }),
    ).rejects.toThrowError(/release\.bad-archive.*symlink/);
    expect(existsSync(join(WORK, 'addons', 'symlink'))).toBe(false);
    expect(releaseTempDirs()).toEqual([]);
  });

  it('reports a non-http redirect as release.redirect, naming the URL', async () => {
    await expect(
      installRelease(parseAddonSpec(`${SERVER_URL}/assets/scheme.zip`), {
        root: ROOT,
        workDir: WORK,
      }),
    ).rejects.toThrowError(/release\.redirect.*file:\/\/\/etc\/passwd/);
  });

  it('refuses symlink and device entries in a tar archive', async () => {
    await expect(
      installRelease(parseAddonSpec(`${SERVER_URL}/assets/special.tar.gz`), {
        root: ROOT,
        workDir: WORK,
      }),
    ).rejects.toThrowError(/release\.bad-archive/);
    expect(existsSync(join(WORK, 'addons', 'special'))).toBe(false);
    expect(releaseTempDirs()).toEqual([]);
  });
});

/** Minimal release host: GitHub/GitLab JSON for releases, raw bytes for assets. */
function handleRequest(request: IncomingMessage, response: ServerResponse): void {
  const base = `http://${request.headers.host}`;
  const url = request.url ?? '/';

  if (url.startsWith('/api/v4/')) {
    apiTokenHeaders.push(request.headers['private-token']);
  }
  if (url.startsWith('/assets/')) {
    assetTokenHeaders.push(request.headers['private-token']);
  }

  if (url === '/assets/redirected.zip') {
    redirectTo(response, `${FOREIGN_URL}/redirected.zip`);
    return;
  }

  if (url === '/assets/hopped.zip') {
    redirectTo(response, `${base}/assets/hopped-target.zip`);
    return;
  }

  if (url === '/repos/acme/hud/releases/tags/v1.2.0') {
    sendJson(response, {
      tag_name: 'v1.2.0',
      assets: [
        {
          name: 'hud-1.2.0.tar.gz',
          browser_download_url: `${base}/assets/hud-1.2.0.tar.gz`,
          digest: `sha256:${sha256(addonTar)}`,
        },
      ],
    });
    return;
  }

  if (url === '/repos/acme/multi/releases/tags/v1.0.0') {
    sendJson(response, {
      tag_name: 'v1.0.0',
      assets: [
        { name: 'multi-1.0.0.zip', browser_download_url: `${base}/assets/multi-1.0.0.zip` },
        { name: 'multi-1.0.0.tar.gz', browser_download_url: `${base}/assets/multi-1.0.0.tar.gz` },
      ],
    });
    return;
  }

  if (url === '/repos/acme/sources-only/releases/tags/v1.0.0') {
    sendJson(response, {
      tag_name: 'v1.0.0',
      assets: [{ name: 'notes.txt', browser_download_url: `${base}/assets/notes.txt` }],
    });
    return;
  }

  if (url === '/repos/acme/tampered/releases/tags/v1.0.0') {
    sendJson(response, {
      tag_name: 'v1.0.0',
      assets: [
        {
          name: 'tampered-1.0.0.zip',
          browser_download_url: `${base}/assets/tampered-1.0.0.zip`,
          digest: `sha256:${sha256(Buffer.from('not the archive'))}`,
        },
      ],
    });
    return;
  }

  if (url === '/api/v4/projects/acme%2Fglhud/releases/v1.0.0') {
    sendJson(response, {
      tag_name: 'v1.0.0',
      assets: {
        links: [{ name: 'glhud-1.0.0.zip', url: `${base}/assets/glhud-1.0.0.zip` }],
      },
    });
    return;
  }

  if (url === '/api/v4/projects/acme%2Fprivatehud/releases/v1.0.0') {
    sendJson(response, {
      tag_name: 'v1.0.0',
      // A release file hosted on a mirror: the GitLab token must not follow it.
      assets: {
        links: [{ name: 'privatehud.zip', url: `${FOREIGN_URL}/privatehud.zip` }],
      },
    });
    return;
  }

  if (url === '/api/v4/projects/acme%2Fredirected/releases/v1.0.0') {
    sendJson(response, {
      tag_name: 'v1.0.0',
      // A trusted URL that redirects to a mirror: the token must stop here.
      assets: {
        links: [{ name: 'redirected.zip', url: `${base}/assets/redirected.zip` }],
      },
    });
    return;
  }

  if (url === '/api/v4/projects/acme%2Fhopped/releases/v1.0.0') {
    sendJson(response, {
      tag_name: 'v1.0.0',
      assets: {
        links: [{ name: 'hopped.zip', url: `${base}/assets/hopped.zip` }],
      },
    });
    return;
  }

  if (url === '/assets/scheme.zip') {
    // A redirect is only a download if it stays on http(s).
    redirectTo(response, 'file:///etc/passwd');
    return;
  }

  if (url === '/assets/loop.zip') {
    // A mirror that redirects to itself: the download must stop at the request
    // cap instead of looping forever.
    loopRequests += 1;
    redirectTo(response, `${base}/assets/loop.zip`);
    return;
  }

  if (url === '/repos/acme/other-digest/releases/tags/v1.0.0') {
    sendJson(response, {
      tag_name: 'v1.0.0',
      assets: [
        {
          name: 'hud-1.2.0.tar.gz',
          browser_download_url: `${base}/assets/hud-1.2.0.tar.gz`,
          digest: `sha512:${'0'.repeat(128)}`,
        },
      ],
    });
    return;
  }

  const asset = assets.get(url);
  if (asset !== undefined) {
    sendAsset(response, asset);
    return;
  }

  sendJson(response, { message: 'Not Found' }, 404);
}

/** Mirror host: records every credential header and serves one asset. */
function handleForeignRequest(request: IncomingMessage, response: ServerResponse): void {
  foreignTokenHeaders.push(request.headers['private-token']);

  const url = request.url ?? '';

  if (url === '/privatehud.zip') {
    sendAsset(response, privateZip);
    return;
  }

  if (url === '/redirected.zip') {
    sendAsset(response, redirectZip);
    return;
  }

  sendJson(response, { message: 'Not Found' }, 404);
}

const assets = new Map<string, Buffer>([
  ['/assets/hud-1.2.0.tar.gz', addonTar],
  ['/assets/multi-1.0.0.zip', multiZip],
  ['/assets/multi-1.0.0.tar.gz', multiTar],
  ['/assets/tampered-1.0.0.zip', tamperedZip],
  ['/assets/hud2.zip', addonZip],
  ['/assets/bad.zip', badZip],
  ['/assets/glhud-1.0.0.zip', glZip],
  ['/assets/pax.tar.gz', paxTar],
  ['/assets/nested.zip', nestedZip],
  ['/assets/no-marker.zip', noMarkerZip],
  ['/assets/escape.zip', escapeZip],
  ['/assets/absolute.zip', absoluteZip],
  ['/assets/symlink.zip', symlinkZip],
  ['/assets/special.tar.gz', specialTar],
  ['/assets/privatehud.zip', privateZip],
  ['/assets/hopped-target.zip', hoppedZip],
]);

function sendAsset(response: ServerResponse, asset: Buffer): void {
  response.writeHead(200, {
    'content-type': 'application/octet-stream',
    'content-length': asset.length,
  });
  response.end(asset);
}

/** A 302 that makes the download code decide about the token on the next hop. */
function redirectTo(response: ServerResponse, location: string): void {
  response.writeHead(302, { location });
  response.end();
}

function sendJson(response: ServerResponse, body: unknown, status = 200): void {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(text),
  });
  response.end(text);
}

/** Write `files` into a fresh directory and pack it as a `.zip`. */
async function zip(files: Record<string, string>): Promise<Buffer> {
  const dir = await fixtureDir(files);
  try {
    const archive = new AdmZip();
    archive.addLocalFolder(dir);
    return await archive.toBufferPromise();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * A valid addon zip plus one entry renamed to `entryName`. `AdmZip` sanitizes
 * names passed to `addFile`, so the fixture sets the name on the entry after
 * adding it — the only way to express a traversal or absolute entry.
 */
async function zipWithEntryNamed(
  files: Record<string, string>,
  entryName: string,
): Promise<Buffer> {
  const dir = await fixtureDir(files);
  try {
    const archive = new AdmZip();
    archive.addLocalFolder(dir);
    archive.addFile('evil.txt', Buffer.from('evil'));
    const entry = archive.getEntries().find((item) => item.entryName === 'evil.txt');
    if (entry === undefined) throw new Error('the zip fixture entry was not added');
    entry.entryName = entryName;
    return await archive.toBufferPromise();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * A valid addon zip plus one entry whose unix mode marks it as a symlink.
 *
 * `AdmZip` cannot pack a real link, so the entry is added as a plain file and
 * its `attr` is set to a link mode — exactly the header the screen reads.
 */
async function zipWithSymlinkEntry(files: Record<string, string>): Promise<Buffer> {
  const dir = await fixtureDir(files);
  try {
    const archive = new AdmZip();
    archive.addLocalFolder(dir);
    archive.addFile('link', Buffer.from('/etc/passwd'));
    const entry = archive.getEntries().find((item) => item.entryName === 'link');
    if (entry === undefined) throw new Error('the zip fixture symlink entry was not added');
    entry.header.attr = (0o120777 << 16) >>> 0;
    return await archive.toBufferPromise();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Write `files` into a fresh directory and pack it as a `.tar.gz`. */
async function tarball(files: Record<string, string>): Promise<Buffer> {
  const dir = await fixtureDir(files);
  const archiveDir = await mkdtemp(join(tmpdir(), 'cybermp-tar-'));
  const file = join(archiveDir, 'archive.tar.gz');
  try {
    // tar picks PAX on its own for long and non-ASCII names, which is exactly
    // the fixture shape the screen has to accept.
    await createTar({ cwd: dir, file, gzip: true, portable: true }, Object.keys(files).sort());
    return await readFile(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(archiveDir, { recursive: true, force: true });
  }
}

/**
 * A `.tar.gz` holding `files` plus raw headers of the given types. `tar.c`
 * cannot produce a device or FIFO from an ordinary directory tree, and the
 * screen has to be shown exactly those entries.
 */
async function craftTarball(
  files: Record<string, string>,
  entries: { name: string; type: '2' | '3' | '6'; linkpath?: string }[],
): Promise<Buffer> {
  const dir = await fixtureDir(files);
  const archiveDir = await mkdtemp(join(tmpdir(), 'cybermp-tar-'));
  const plain = join(archiveDir, 'plain.tar');
  try {
    await createTar({ cwd: dir, file: plain, portable: true }, Object.keys(files).sort());
    const body = await readFile(plain);
    // Drop the two zero blocks that end a tar archive, append the crafted
    // headers, and end the archive again.
    const withoutEnd = body.subarray(0, Math.max(0, body.length - 1024));
    const crafted = Buffer.concat([
      withoutEnd,
      ...entries.map((entry) => tarHeader(entry.name, entry.type, entry.linkpath)),
      Buffer.alloc(1024),
    ]);
    return gzipSync(crafted);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(archiveDir, { recursive: true, force: true });
  }
}

/** One ustar header; `type` is the typeflag (`2` symlink, `3` device, `6` FIFO). */
function tarHeader(name: string, type: string, linkpath = ''): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8');
  header.write('0000644\0', 100, 8);
  header.write('0000000\0', 108, 8);
  header.write('0000000\0', 116, 8);
  header.write('00000000000\0', 124, 12);
  header.write('00000000000\0', 136, 12);
  header.fill(' ', 148, 156);
  header.write(type, 156, 1);
  header.write(linkpath, 157, 100, 'utf8');
  header.write('ustar\0', 257, 6);
  header.write('00', 263, 2);
  header.write('0000000\0', 329, 8);
  header.write('0000000\0', 337, 8);
  const checksum = header.reduce((total, byte) => total + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 8);
  return header;
}

async function fixtureDir(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'cybermp-archive-'));
  for (const [name, content] of Object.entries(files)) {
    const target = join(dir, name);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  return dir;
}

/** Staging directories the failed installs must not leave under the work dir. */
function releaseTempDirs(): string[] {
  return readdirSync(WORK).filter((name) => name.startsWith('.release-'));
}

function listen(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<Server> {
  const created = createServer(handler);
  return new Promise<Server>((done, fail) => {
    created.once('error', fail);
    created.listen(0, '127.0.0.1', () => done(created));
  });
}

function close(target: Server): Promise<void> {
  return new Promise<void>((done) => target.close(() => done()));
}
