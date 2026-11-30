/**
 * The addon management commands (`add`, `remove`, `list`, `install`, `update`)
 * are process- and filesystem-level contracts: they edit `cybermp.config.json`
 * and `cybermp.lock.json`, shell out to a package manager and download release
 * archives. The suite therefore drives them against throwaway projects, a fake
 * package manager binary on `PATH` and a local HTTP server for releases — never
 * the network.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import AdmZip from 'adm-zip';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readLock, writeLock } from '../src/addons/lock.js';
import { detectPackageManager } from '../src/addons/sources/npm.js';
import {
  addAddon,
  installProject,
  listAddons,
  removeAddon,
  updateAddon,
} from '../src/commands/addons.js';
import { loadConfigSync } from '../src/config.js';
import { prependToPath, writeFakeBinary } from './fixtures/fakeBinary.js';

let TEMP: string;
let ROOT: string;
let ROOT2: string;
let ROOT3: string;
let ROOT4: string;
let ROOT5: string;
let ROOT6: string;
let NPM_ROOT: string;

let FAKE_PM_LOG: string;
let SERVER_URL: string;
let server: Server;
let latestZip: Buffer;
let pinnedZip: Buffer;
let brokenLatestZip: Buffer;
let brokenManifestZip: Buffer;
/** Puts `PATH` back the way it was; from `prependToPath`. */
let restorePath: () => void;

/** A minimal project configuration: only local addons under `addons/*`. */
const CONFIG = `${JSON.stringify(
  { addons: { local: ['addons/*'] }, redscripts: { enabled: false } },
  null,
  2,
)}\n`;

/** An addon package that passes the validator for either kind. */
const HUD = {
  'package.json': `${JSON.stringify(
    { name: '@acme/hud', version: '1.2.0', cybermp: { resource: 'hud' } },
    null,
    2,
  )}\n`,
  'resource.toml': 'author = "acme"\n',
};

/** The same addon at the version the "latest" release resolves to. */
const HUD_LATEST = {
  'package.json': `${JSON.stringify(
    { name: '@acme/hud', version: 'v1.3.0', cybermp: { resource: 'hud' } },
    null,
    2,
  )}\n`,
  'resource.toml': 'author = "acme"\n',
};

const PINNED = {
  'package.json': `${JSON.stringify(
    { name: '@acme/hud', version: 'v1.2.0', cybermp: { resource: 'hud' } },
    null,
    2,
  )}\n`,
  'resource.toml': 'author = "acme"\n',
};

/** A well-formed package whose manifest references a file it does not ship. */
const BROKEN_MANIFEST = {
  'package.json': `${JSON.stringify(
    { name: '@acme/hud', version: 'v1.4.0', cybermp: { resource: 'hud' } },
    null,
    2,
  )}\n`,
  'resource.toml': 'client_script = ["./missing-client.js"]\n',
};

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Write `files` under `dir`, creating the parent directories. */
async function writeFiles(dir: string, files: Record<string, string>): Promise<void> {
  for (const [name, content] of Object.entries(files)) {
    const path = join(dir, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
  }
}

/** A `.zip` holding `files`, built in a scratch directory. */
async function zip(files: Record<string, string>): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'cybermp-addons-zip-'));
  try {
    await writeFiles(dir, files);
    const archive = new AdmZip();
    archive.addLocalFolder(dir);
    return await archive.toBufferPromise();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** A JSON response for the release API. */
function sendJson(response: ServerResponse, payload: unknown): void {
  const body = JSON.stringify(payload);
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(body);
}

/** An archive download. */
function sendArchive(response: ServerResponse, body: Buffer): void {
  response.writeHead(200, {
    'content-type': 'application/octet-stream',
    'content-length': body.length,
  });
  response.end(body);
}

function handleRequest(request: IncomingMessage, response: ServerResponse): void {
  const base = `http://${request.headers.host}`;
  const url = request.url ?? '/';

  if (url === '/repos/acme/hud/releases/latest') {
    sendJson(response, {
      tag_name: 'v1.3.0',
      assets: [
        { name: 'hud-1.3.0.zip', browser_download_url: `${base}/assets/hud-latest.zip` },
      ],
    });
    return;
  }

  if (url === '/repos/acme/hud/releases/tags/v1.2.0') {
    sendJson(response, {
      tag_name: 'v1.2.0',
      assets: [
        { name: 'hud-1.2.0.zip', browser_download_url: `${base}/assets/hud-1.2.0.zip` },
      ],
    });
    return;
  }

  if (url === '/assets/hud-latest.zip') {
    sendArchive(response, latestZip);
    return;
  }

  if (url === '/assets/hud-broken-latest.zip') {
    sendArchive(response, brokenLatestZip);
    return;
  }

  if (url === '/assets/hud-broken-manifest.zip') {
    sendArchive(response, brokenManifestZip);
    return;
  }

  if (url === '/assets/hud-1.2.0.zip') {
    sendArchive(response, pinnedZip);
    return;
  }

  response.writeHead(404, { 'content-type': 'text/plain' });
  response.end('not found');
}

const FAKE_PM = `const { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_PM_LOG, args.join(' ') + '\\n');

const root = process.cwd();
const [command] = args;
const rest = args.slice(1);
const spec = rest.find((arg) => !arg.startsWith('-'));
const dev = rest.includes('-D') || rest.includes('--save-dev');

function packageName(value) {
  const cut = value.lastIndexOf('@');
  return cut > 0 ? value.slice(0, cut) : value;
}

function versionOf(value, fallback) {
  const cut = value.lastIndexOf('@');
  if (cut <= 0) return fallback;
  return value.slice(cut + 1).replace(/^[~^]/, '');
}

function packageDir(name) {
  return join(root, 'node_modules', ...name.split('/'));
}

function writeDependency(name, value, asDev) {
  const file = join(root, 'package.json');
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  for (const section of ['dependencies', 'devDependencies']) {
    if (manifest[section] !== undefined) delete manifest[section][name];
  }
  if (value !== undefined) {
    const section = asDev ? 'devDependencies' : 'dependencies';
    manifest[section] = { ...(manifest[section] ?? {}), [name]: value };
  }
  writeFileSync(file, JSON.stringify(manifest, null, 2) + '\\n');
}

if (command === 'add' && spec !== undefined) {
  const name = packageName(spec);
  const dir = packageDir(name);
  const version = versionOf(spec, '0.0.0');
  const resource = name.split('/').pop();
  const broken = resource === 'broken';
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify(
      broken ? { name, version } : { name, version, cybermp: { resource } },
      null,
      2,
    ) + '\\n',
  );
  writeFileSync(join(dir, 'resource.toml'), 'author = "acme"\\n');
  writeDependency(name, version, dev);
}

if (command === 'remove' && spec !== undefined) {
  const name = packageName(spec);
  rmSync(packageDir(name), { recursive: true, force: true });
  writeDependency(name, undefined, false);
}

process.exit(0);
`;

beforeAll(async () => {
  TEMP = await mkdtemp(join(tmpdir(), 'cybermp-addons-'));
  FAKE_PM_LOG = join(TEMP, 'pm.log');
  writeFileSync(FAKE_PM_LOG, '');

  latestZip = await zip(HUD_LATEST);
  pinnedZip = await zip(PINNED);
  brokenLatestZip = await zip(HUD);
  brokenManifestZip = await zip(BROKEN_MANIFEST);

  server = await new Promise<Server>((done, fail) => {
    const created = createServer(handleRequest);
    created.once('error', fail);
    created.listen(0, '127.0.0.1', () => done(created));
  });
  SERVER_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  ROOT = join(TEMP, 'project-local');
  await writeFiles(ROOT, {
    'cybermp.config.json': CONFIG,
    'addons/hud/package.json': HUD['package.json'],
    'addons/hud/resource.toml': HUD['resource.toml'],
  });

  ROOT2 = join(TEMP, 'project-copy');
  await writeFiles(ROOT2, { 'cybermp.config.json': CONFIG });
  await writeFiles(join(TEMP, 'shared', 'hud'), HUD);

  NPM_ROOT = join(TEMP, 'project-npm');
  await writeFiles(NPM_ROOT, {
    'package.json': `${JSON.stringify({ name: 'npm-project', private: true }, null, 2)}\n`,
  });

  ROOT3 = join(TEMP, 'project-update');
  await writeFiles(ROOT3, { 'cybermp.config.json': CONFIG });
  writeLock(ROOT3, {
    version: 1,
    addons: {
      hud: {
        source: 'release',
        resolved: 'v1.2.0',
        integrity: `sha256-${'0'.repeat(64)}`,
        url: `${SERVER_URL}/assets/hud-latest.zip`,
        tag: 'v1.2.0',
        pinned: false,
      },
    },
  });

  ROOT4 = join(TEMP, 'project-remove');
  await writeFiles(ROOT4, {
    'cybermp.config.json': `${JSON.stringify(
      {
        addons: { local: ['addons/*', './addons/hud'], order: ['hud'] },
        redscripts: { enabled: false },
      },
      null,
      2,
    )}\n`,
    'addons/hud/package.json': HUD['package.json'],
    'addons/hud/resource.toml': HUD['resource.toml'],
  });
  writeLock(ROOT4, {
    version: 1,
    addons: {
      hud: {
        source: 'path',
        resolved: '1.2.0',
        path: './addons/hud',
        integrity: `sha256-${'1'.repeat(64)}`,
      },
    },
  });

  ROOT5 = join(TEMP, 'project-release-add');
  await writeFiles(ROOT5, { 'cybermp.config.json': CONFIG });

  ROOT6 = join(TEMP, 'project-install');
  await writeFiles(ROOT6, {
    'cybermp.config.json': CONFIG,
    'package.json': `${JSON.stringify({ name: 'install-project', private: true }, null, 2)}\n`,
  });
  writeLock(ROOT6, {
    version: 1,
    addons: {
      hud: {
        source: 'release',
        resolved: 'v1.2.0',
        integrity: `sha256-${sha256(pinnedZip)}`,
        url: `${SERVER_URL}/assets/hud-1.2.0.zip`,
        tag: 'v1.2.0',
        pinned: true,
      },
    },
  });

  const bin = join(TEMP, 'bin');
  writeFakeBinary(bin, 'pnpm', FAKE_PM);
  restorePath = prependToPath(bin);
  process.env.FAKE_PM_LOG = FAKE_PM_LOG;
});

afterAll(async () => {
  restorePath();
  delete process.env.FAKE_PM_LOG;
  await new Promise<void>((done) => server.close(() => done()));
  await rm(TEMP, { recursive: true, force: true });
});

beforeEach(() => {
  writeFileSync(FAKE_PM_LOG, '');
});

describe('addAddon', () => {
  it('adds a local path to addons.local without copying', async () => {
    await addAddon(ROOT, './addons/hud');
    expect(loadConfigSync(ROOT).addons.local).toContain('./addons/hud');
    expect(existsSync(join(ROOT, 'addons/hud/resource.toml'))).toBe(true);
  });

  it('copies on --copy', async () => {
    await addAddon(ROOT2, '../shared/hud', { copy: true });
    expect(existsSync(join(ROOT2, 'addons/hud/resource.toml'))).toBe(true);
  });

  it('runs the package manager for npm specs', async () => {
    await addAddon(NPM_ROOT, '@acme/hud@1.2.0', { pm: 'pnpm' });
    expect(readFileSync(FAKE_PM_LOG, 'utf8')).toContain('add @acme/hud@1.2.0');
  });

  it('names the workspace root when pnpm mutates a dependency', async () => {
    // `pnpm add` and `pnpm remove` at a workspace root refuse without `-w`, and
    // a scaffolded project is a workspace root: without the flag every install
    // of an npm addon failed with `pm.failed`.
    await addAddon(NPM_ROOT, '@acme/hud@1.2.0', { pm: 'pnpm' });
    expect(readFileSync(FAKE_PM_LOG, 'utf8')).toContain('add @acme/hud@1.2.0 -w');

    await removeAddon(NPM_ROOT, '@acme/hud', { pm: 'pnpm' });
    expect(readFileSync(FAKE_PM_LOG, 'utf8')).toContain('remove @acme/hud -w');
  });

  it('rolls back when validation fails', async () => {
    await expect(
      addAddon(NPM_ROOT, '@acme/broken@1.0.0', { pm: 'pnpm' }),
    ).rejects.toThrowError(/package\.missing-marker/);
    expect(readFileSync(FAKE_PM_LOG, 'utf8')).toContain('remove @acme/broken');
  });

  it('restores the previous dependency range when a rejected add replaced it', async () => {
    const dir = join(TEMP, 'project-npm-existing');
    await writeFiles(dir, {
      'package.json': `${JSON.stringify(
        { name: 'existing-project', dependencies: { '@acme/broken': '0.9.0' } },
        null,
        2,
      )}\n`,
    });

    await expect(
      addAddon(dir, '@acme/broken@1.0.0', { pm: 'pnpm' }),
    ).rejects.toThrowError(/package\.missing-marker/);

    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    expect(manifest.dependencies['@acme/broken']).toBe('0.9.0');
    const log = readFileSync(FAKE_PM_LOG, 'utf8');
    expect(log).toContain('add @acme/broken@0.9.0');
    expect(log).not.toContain('remove @acme/broken');
  });

  it('installs a pinned release and records the tag', async () => {
    const addon = await addAddon(ROOT5, 'gh:acme/hud@v1.2.0', { apiBase: SERVER_URL });
    expect(addon.name).toBe('hud');
    const entry = readLock(ROOT5).addons.hud;
    expect(entry).toMatchObject({
      source: 'release',
      resolved: 'v1.2.0',
      tag: 'v1.2.0',
      pinned: true,
    });
    expect(entry?.url).toBe(`${SERVER_URL}/assets/hud-1.2.0.zip`);
    expect(existsSync(join(ROOT5, '.cybermp/addons/hud/resource.toml'))).toBe(true);
    expect(loadConfigSync(ROOT5).addons.order).toEqual(['hud']);
  });

  it('follows the latest release and records it as unpinned', async () => {
    const dir = join(TEMP, 'project-release-latest');
    await writeFiles(dir, { 'cybermp.config.json': CONFIG });

    const addon = await addAddon(dir, 'gh:acme/hud', { apiBase: SERVER_URL });
    expect(addon.version).toBe('v1.3.0');
    expect(readLock(dir).addons.hud).toMatchObject({
      source: 'release',
      resolved: 'v1.3.0',
      tag: 'v1.3.0',
      pinned: false,
    });
  });

  it('keeps the previous release install when the new archive fails validation', async () => {
    const dir = join(TEMP, 'project-release-rollback');
    await writeFiles(dir, { 'cybermp.config.json': CONFIG });
    await addAddon(dir, 'gh:acme/hud@v1.2.0', { apiBase: SERVER_URL });

    const manifest = join(dir, '.cybermp/addons/hud/package.json');
    const before = readFileSync(manifest, 'utf8');
    expect(JSON.parse(before).version).toBe('v1.2.0');

    await expect(
      addAddon(dir, `${SERVER_URL}/assets/hud-broken-manifest.zip`),
    ).rejects.toThrowError(/path\.missing/);

    expect(readFileSync(manifest, 'utf8')).toBe(before);
    expect(existsSync(join(dir, '.cybermp/addons/hud/resource.toml'))).toBe(true);
  });

  it('places the name first, before or after existing order entries', async () => {
    const dir = join(TEMP, 'project-order');
    await writeFiles(dir, {
      'cybermp.config.json': `${JSON.stringify(
        {
          addons: { local: ['addons/*'], order: ['alpha', 'omega'] },
          redscripts: { enabled: false },
        },
        null,
        2,
      )}\n`,
      'addons/hud/package.json': HUD['package.json'],
      'addons/hud/resource.toml': HUD['resource.toml'],
    });

    await addAddon(dir, './addons/hud', { before: 'omega' });
    expect(loadConfigSync(dir).addons.order).toEqual(['alpha', 'hud', 'omega']);
  });

  it('leaves the rest of cybermp.config.json untouched', async () => {
    const dir = join(TEMP, 'project-preserve');
    await writeFiles(dir, {
      'cybermp.config.json': `${JSON.stringify(
        {
          $schema: 'https://schemas.cybermp-community.dev/builder/config.json',
          addons: {
            local: ['addons/*'],
            overrides: { hud: { cef_url: 'http://localhost:5173' } },
          },
          redscripts: { enabled: false },
        },
        null,
        2,
      )}\n`,
      'addons/hud/package.json': HUD['package.json'],
      'addons/hud/resource.toml': HUD['resource.toml'],
    });

    await addAddon(dir, './addons/hud');
    const raw = JSON.parse(readFileSync(join(dir, 'cybermp.config.json'), 'utf8')) as {
      $schema: string;
      addons: { local: string[]; overrides: Record<string, unknown> };
    };
    expect(raw.$schema).toBe('https://schemas.cybermp-community.dev/builder/config.json');
    expect(raw.addons.overrides).toEqual({ hud: { cef_url: 'http://localhost:5173' } });
    expect(raw.addons.local).toContain('./addons/hud');
  });
});

describe('detectPackageManager', () => {
  it('prefers the packageManager field, then the lockfile, then npm', async () => {
    const declared = join(TEMP, 'pm-declared');
    await writeFiles(declared, {
      'package.json': `${JSON.stringify({ name: 'declared', packageManager: 'yarn@4.1.0' })}\n`,
    });
    expect(detectPackageManager(declared)).toBe('yarn');

    const locked = join(TEMP, 'pm-locked');
    await writeFiles(locked, { 'pnpm-lock.yaml': 'lockfileVersion: 9\n' });
    expect(detectPackageManager(locked)).toBe('pnpm');

    const bunLock = join(TEMP, 'pm-bun-lock');
    await writeFiles(bunLock, { 'bun.lock': '{}\n' });
    expect(detectPackageManager(bunLock)).toBe('bun');

    const legacyBunLock = join(TEMP, 'pm-bun-lockb');
    await writeFiles(legacyBunLock, { 'bun.lockb': 'binary\n' });
    expect(detectPackageManager(legacyBunLock)).toBe('bun');

    const declaredBun = join(TEMP, 'pm-bun-declared');
    await writeFiles(declaredBun, {
      'package.json': `${JSON.stringify({ name: 'bunny', packageManager: 'bun@1.2.0' })}\n`,
    });
    expect(detectPackageManager(declaredBun)).toBe('bun');

    const bare = join(TEMP, 'pm-bare');
    await writeFiles(bare, { 'package.json': `${JSON.stringify({ name: 'bare' })}\n` });
    expect(detectPackageManager(bare)).toBe('npm');
  });

  it('rejects a package manager this builder cannot drive', async () => {
    const dir = join(TEMP, 'pm-denoland');
    await writeFiles(dir, {
      'package.json': `${JSON.stringify({ name: 'denoland', packageManager: 'deno@2.0.0' })}\n`,
    });
    expect(() => detectPackageManager(dir)).toThrowError(/pm\.unsupported/);
  });
});

describe('updateAddon', () => {
  it('update re-resolves the release tag from the lock', async () => {
    await updateAddon(ROOT3, 'hud');
    expect(readLock(ROOT3).addons.hud?.resolved).toBe('v1.3.0');
  });

  it('does not move a pinned release without --to', async () => {
    const dir = join(TEMP, 'project-pinned-update');
    await writeFiles(dir, { 'cybermp.config.json': CONFIG });
    writeLock(dir, {
      version: 1,
      addons: {
        hud: {
          source: 'release',
          resolved: 'v1.2.0',
          integrity: `sha256-${sha256(pinnedZip)}`,
          url: 'https://github.com/acme/hud/releases/download/v1.2.0/hud-1.2.0.zip',
          tag: 'v1.2.0',
          pinned: true,
        },
      },
    });

    const result = await updateAddon(dir, 'hud', undefined, { apiBase: SERVER_URL });
    expect(result[0]?.changed).toBe(false);
    expect(readLock(dir).addons.hud?.resolved).toBe('v1.2.0');
  });

  it('re-pins a release with --to', async () => {
    const dir = join(TEMP, 'project-to-update');
    await writeFiles(dir, { 'cybermp.config.json': CONFIG });
    writeLock(dir, {
      version: 1,
      addons: {
        hud: {
          source: 'release',
          resolved: 'v1.2.0',
          integrity: `sha256-${sha256(pinnedZip)}`,
          url: 'https://github.com/acme/hud/releases/download/v1.2.0/hud-1.2.0.zip',
          tag: 'v1.2.0',
          pinned: false,
        },
      },
    });

    await updateAddon(dir, 'hud', 'v1.2.0', { apiBase: SERVER_URL });
    expect(readLock(dir).addons.hud).toMatchObject({
      source: 'release',
      resolved: 'v1.2.0',
      tag: 'v1.2.0',
      pinned: true,
    });
  });

  it('recomputes the hash of a local path entry', async () => {
    const dir = join(TEMP, 'project-update-path');
    await writeFiles(dir, {
      'cybermp.config.json': CONFIG,
      'addons/hud/package.json': HUD['package.json'],
      'addons/hud/resource.toml': HUD['resource.toml'],
    });
    const before = `sha256-${'2'.repeat(64)}`;
    writeLock(dir, {
      version: 1,
      addons: {
        hud: {
          source: 'path',
          resolved: '1.2.0',
          path: './addons/hud',
          integrity: before,
        },
      },
    });

    await updateAddon(dir, 'hud');
    const entry = readLock(dir).addons.hud;
    expect(entry?.integrity).toMatch(/^sha256-[0-9a-f]{64}$/);
    expect(entry?.integrity).not.toBe(before);
  });

  it('prints the marker code once when a path addon cannot be read', async () => {
    const dir = join(TEMP, 'project-update-broken');
    await writeFiles(dir, {
      'cybermp.config.json': CONFIG,
      'addons/hud/package.json': '{ not json',
      'addons/hud/resource.toml': HUD['resource.toml'],
    });
    writeLock(dir, {
      version: 1,
      addons: {
        hud: {
          source: 'path',
          resolved: '1.2.0',
          path: './addons/hud',
          integrity: `sha256-${'4'.repeat(64)}`,
        },
      },
    });

    const error = await updateAddon(dir, 'hud').then(
      () => undefined,
      (reason: unknown) => reason as { code: string; message: string },
    );

    expect(error?.code).toBe('package.bad-json');
    // The code appears once: `AddonError` already prefixed it and the builder
    // error prefixes it again.
    expect(error?.message.match(/package\.bad-json/g)).toHaveLength(1);
    expect(error?.message).toContain('`./addons/hud`');
  });
});

describe('removeAddon', () => {
  it('remove deletes the dependency entry and the order entry', async () => {
    await removeAddon(ROOT4, 'hud');
    expect(readLock(ROOT4).addons.hud).toBeUndefined();
    expect(loadConfigSync(ROOT4).addons.order).toEqual([]);
    expect(loadConfigSync(ROOT4).addons.local).toEqual(['addons/*']);
  });

  it('removes an npm package by package name', async () => {
    await addAddon(NPM_ROOT, '@acme/hud@1.2.0', { pm: 'pnpm' });
    await removeAddon(NPM_ROOT, '@acme/hud', { pm: 'pnpm' });
    expect(readFileSync(FAKE_PM_LOG, 'utf8')).toContain('remove @acme/hud');
    expect(loadConfigSync(NPM_ROOT).addons.order).toEqual([]);
    expect(existsSync(join(NPM_ROOT, 'node_modules', '@acme', 'hud'))).toBe(false);
  });

  it('removes by resource name and clears the order even when resolution fails', async () => {
    const dir = join(TEMP, 'project-remove-resource');
    await writeFiles(dir, {
      'cybermp.config.json': `${JSON.stringify(
        { addons: { local: ['addons/*'], order: ['hud'] }, redscripts: { enabled: false } },
        null,
        2,
      )}\n`,
      'package.json': `${JSON.stringify(
        {
          name: 'remove-resource',
          dependencies: { '@acme/hud': '1.2.0', 'ghost-lib': '1.0.0' },
        },
        null,
        2,
      )}\n`,
      'node_modules/@acme/hud/package.json': `${JSON.stringify(
        { name: '@acme/hud', version: '1.2.0', cybermp: { resource: 'hud' } },
        null,
        2,
      )}\n`,
      'node_modules/@acme/hud/resource.toml': 'author = "acme"\n',
    });

    // `ghost-lib` is declared but missing, so full npm resolution cannot run.
    await removeAddon(dir, 'hud', { pm: 'pnpm' });

    expect(readFileSync(FAKE_PM_LOG, 'utf8')).toContain('remove @acme/hud');
    expect(loadConfigSync(dir).addons.order).toEqual([]);
    expect(existsSync(join(dir, 'node_modules', '@acme', 'hud'))).toBe(false);
  });

  it('fails when nothing matches the name', async () => {
    const dir = join(TEMP, 'project-remove-unknown');
    await writeFiles(dir, { 'cybermp.config.json': CONFIG });
    await expect(removeAddon(dir, 'nope')).rejects.toThrowError(/remove\.not-found/);
  });

  it('removes an addon that create addon registered in addons.local', async () => {
    const dir = join(TEMP, 'project-remove-local');
    await writeFiles(dir, {
      'cybermp.config.json': `${JSON.stringify(
        {
          addons: { local: ['addons/*', './addons/hud'], order: ['hud'] },
          redscripts: { enabled: false },
        },
        null,
        2,
      )}\n`,
      'addons/hud/package.json': HUD['package.json'],
      'addons/hud/resource.toml': HUD['resource.toml'],
    });

    const removed = await removeAddon(dir, 'hud');

    expect(removed).toEqual({ name: 'hud', source: 'local' });
    expect(loadConfigSync(dir).addons.local).toEqual(['addons/*']);
    expect(loadConfigSync(dir).addons.order).toEqual([]);
    // `addons/*` still installs it, so the directory is a reference, not debris.
    expect(existsSync(join(dir, 'addons/hud'))).toBe(true);
  });

  it('deletes the directory when no remaining glob references it', async () => {
    const dir = join(TEMP, 'project-remove-local-only');
    await writeFiles(dir, {
      'cybermp.config.json': `${JSON.stringify(
        {
          addons: { local: ['./addons/hud'], order: ['hud'] },
          redscripts: { enabled: false },
        },
        null,
        2,
      )}\n`,
      'addons/hud/package.json': HUD['package.json'],
      'addons/hud/resource.toml': HUD['resource.toml'],
    });

    const removed = await removeAddon(dir, 'hud');

    expect(removed).toEqual({ name: 'hud', source: 'local' });
    expect(loadConfigSync(dir).addons.local).toEqual([]);
    expect(existsSync(join(dir, 'addons/hud'))).toBe(false);
  });
});

describe('installProject', () => {
  it('runs the package manager and restores a missing release addon', async () => {
    const report = await installProject(ROOT6, { pm: 'pnpm' });
    expect(report.restored).toEqual(['hud']);
    expect(readFileSync(FAKE_PM_LOG, 'utf8')).toContain('install');
    expect(existsSync(join(ROOT6, '.cybermp/addons/hud/resource.toml'))).toBe(true);
  });

  it('refuses to restore a release entry without an integrity hash', async () => {
    const dir = join(TEMP, 'project-install-no-integrity');
    await writeFiles(dir, {
      'cybermp.config.json': CONFIG,
      'package.json': `${JSON.stringify({ name: 'install-project', private: true })}\n`,
    });
    writeLock(dir, {
      version: 1,
      addons: {
        hud: {
          source: 'release',
          resolved: 'v1.2.0',
          url: `${SERVER_URL}/assets/hud-1.2.0.zip`,
        },
      },
    });

    await expect(installProject(dir, { pm: 'pnpm' })).rejects.toThrowError(/lock\.incomplete/);
    expect(existsSync(join(dir, '.cybermp/addons/hud'))).toBe(false);
  });

  it('refuses a restored archive whose integrity does not match the lock', async () => {
    const dir = join(TEMP, 'project-install-tampered');
    await writeFiles(dir, { 'cybermp.config.json': CONFIG });
    writeLock(dir, {
      version: 1,
      addons: {
        hud: {
          source: 'release',
          resolved: 'v1.2.0',
          integrity: `sha256-${'3'.repeat(64)}`,
          url: `${SERVER_URL}/assets/hud-1.2.0.zip`,
        },
      },
    });

    await expect(installProject(dir, { pm: 'pnpm' })).rejects.toThrowError(/lock\.integrity/);
    expect(existsSync(join(dir, '.cybermp/addons/hud'))).toBe(false);
  });
});

describe('listAddons', () => {
  it('reports name, version, source and resolved order', async () => {
    const list = await listAddons(ROOT4);
    expect(list).toEqual([
      { name: 'hud', version: '1.2.0', source: 'local', order: 1 },
    ]);
  });

  it('adds the cybermp install hint when an npm dependency is missing', async () => {
    const dir = join(TEMP, 'project-list-missing');
    await writeFiles(dir, {
      'cybermp.config.json': CONFIG,
      'package.json': `${JSON.stringify(
        { name: 'list-missing', dependencies: { 'ghost-lib': '1.0.0' } },
        null,
        2,
      )}\n`,
    });

    await expect(listAddons(dir)).rejects.toThrowError(
      /npm\.missing-dependency.*cybermp install/,
    );
  });
});
