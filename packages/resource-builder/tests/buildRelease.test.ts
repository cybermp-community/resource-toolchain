/**
 * Lock-backed release addons in `build` and `check`.
 *
 * A release addon is installed by `add`/`install` into
 * `<workDir>/addons/<resource>` and pinned by `cybermp.lock.json`. These tests
 * drive resolution against throwaway projects holding a fake installed release
 * — no archive and no network: the tree and the lock entry are the state a real
 * installation produces.
 *
 * The install record (`installRecord.ts`) is what makes the tree verifiable
 * without the archive: `installRelease` writes it into the unpacked tree, and
 * these tests write it the same way, through the same helper.
 */
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import AdmZip from 'adm-zip';
import { afterEach, describe, expect, it } from 'vitest';
import { writeInstallRecord } from '../src/addons/installRecord.js';
import { type LockEntry, writeLock } from '../src/addons/lock.js';
import { hashAddonDirectory } from '../src/addons/sources/path.js';
import { buildProject } from '../src/build/index.js';
import { checkProject } from '../src/check.js';
import { installProject } from '../src/commands/addons.js';
import type { BuilderError } from '../src/errors.js';
import { resolveProject } from '../src/project.js';
import { readResourceList } from '../src/serverToml.js';

/** Work directory the default config resolves to, relative to the root. */
const WORK_DIR = '.cybermp';

/** `LockEntry.integrity` of the archive the fake release was installed from. */
const ARCHIVE_INTEGRITY = `sha256-${'a'.repeat(64)}`;

const CONFIG = `${JSON.stringify(
  { addons: { local: ['addons/*'], order: ['hud'] }, redscripts: { enabled: false } },
  null,
  2,
)}\n`;

const SERVER_TOML = 'resources = []\n';

/** A prebuilt release addon: marker, manifest and one materialized script. */
const HUD = {
  'package.json': `${JSON.stringify(
    { name: '@acme/hud', version: '1.0.0', private: true, cybermp: { resource: 'hud' } },
    null,
    2,
  )}\n`,
  'resource.toml': 'client_script = ["./client.js"]\nuse_game_natives = false\nversion = "1.0.0"\n',
  'client.js': '// hud\n',
};

/** The same addon with its marker naming a resource other than the lock key. */
const HUD_OTHER_RESOURCE = {
  ...HUD,
  'package.json': `${JSON.stringify(
    {
      name: '@acme/hud',
      version: '1.0.0',
      private: true,
      cybermp: { resource: 'other' },
    },
    null,
    2,
  )}\n`,
};

/** The same addon, requiring a resource the project also loads. */
const HUD_REQUIRES_BASE = {
  ...HUD,
  'package.json': `${JSON.stringify(
    {
      name: '@acme/hud',
      version: '1.0.0',
      private: true,
      cybermp: { resource: 'hud', requires: ['base'] },
    },
    null,
    2,
  )}\n`,
};

/** A prebuilt local addon that `hud` can require. */
const BASE = {
  'package.json': `${JSON.stringify(
    {
      name: '@cybermp-fixtures/base',
      version: '1.0.0',
      private: true,
      cybermp: { resource: 'base', build: false },
    },
    null,
    2,
  )}\n`,
  'resource.toml': 'author = "fixtures"\n',
};

const created: string[] = [];

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Write `files` under `dir`, creating parent directories. */
function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    const path = join(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
}

/** A throwaway project with a config and an empty `server.toml`. */
function project(label: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `cybermp-release-${label}-`)));
  created.push(dir);
  writeFiles(dir, { 'cybermp.config.json': CONFIG, 'server.toml': SERVER_TOML });
  return dir;
}

/** A release lock entry for `hud`, pinned at `integrity`. */
function releaseEntry(integrity = ARCHIVE_INTEGRITY): LockEntry {
  return {
    source: 'release',
    resolved: 'v1.0.0',
    integrity,
    url: 'https://example.test/hud-1.0.0.zip',
    tag: 'v1.0.0',
    pinned: true,
  };
}

/**
 * Install `files` as `<workDir>/addons/<name>` the way `installRelease` does:
 * the tree carries the install record that binds it to the archive digest the
 * lock pins and to the digest its own files hash to.
 */
async function installReleaseAddon(
  root: string,
  name: string,
  files: Record<string, string>,
  integrity = ARCHIVE_INTEGRITY,
): Promise<string> {
  const dir = join(root, WORK_DIR, 'addons', name);
  writeFiles(dir, files);
  writeInstallRecord(dir, { integrity, digest: await hashAddonDirectory(dir) });
  return dir;
}

/** The `BuilderError` a promise rejects with, or `undefined` when it resolves. */
async function failure(run: Promise<unknown>): Promise<BuilderError | undefined> {
  try {
    await run;
    return undefined;
  } catch (error) {
    return error as BuilderError;
  }
}

/** A `.zip` holding `files`, served to `install` as a release archive. */
async function zipOf(files: Record<string, string>): Promise<Buffer> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cybermp-release-zip-')));
  created.push(dir);
  writeFiles(dir, files);
  const archive = new AdmZip();
  archive.addLocalFolder(dir);
  return archive.toBufferPromise();
}

/** Serve `body` at `/hud.zip` on an ephemeral local port; no network. */
async function serveArchive(body: Buffer): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/octet-stream' });
    response.end(body);
  });
  await new Promise<void>((done, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', done);
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/hud.zip`,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

describe('build with lock-backed release addons', () => {
  it('builds a locked release addon and lists its resource', async () => {
    const root = project('build');
    writeLock(root, { version: 1, addons: { hud: releaseEntry() } });
    await installReleaseAddon(root, 'hud', HUD);

    const report = await buildProject(root);
    expect(report.resources).toEqual(['hud']);
    expect(existsSync(join(root, 'resources/hud/resource.toml'))).toBe(true);
    expect(readFileSync(join(root, 'resources/hud/client.js'), 'utf8')).toBe('// hud\n');
    expect(JSON.parse(readFileSync(join(root, WORK_DIR, '.addons.json'), 'utf8'))).toEqual([
      { name: 'hud', version: '1.0.0', source: 'release', requires: [] },
    ]);
    expect((await checkProject(root)).ok).toBe(true);
  });

  it('carries the lock integrity and the resolved tag', async () => {
    const root = project('integrity');
    writeLock(root, { version: 1, addons: { hud: releaseEntry() } });
    const dir = await installReleaseAddon(root, 'hud', HUD);

    const { addons } = await resolveProject(root);
    expect(addons).toEqual([
      {
        name: 'hud',
        dir,
        version: '1.0.0',
        source: 'release',
        requires: [],
        kind: 'prebuilt',
        integrity: ARCHIVE_INTEGRITY,
        resolved: 'v1.0.0',
      },
    ]);
  });

  it('orders a release addon after the addon it requires', async () => {
    const root = project('requires');
    writeFiles(join(root, 'addons', 'base'), BASE);
    writeLock(root, { version: 1, addons: { hud: releaseEntry() } });
    await installReleaseAddon(root, 'hud', HUD_REQUIRES_BASE);

    await buildProject(root);
    expect(readResourceList(readFileSync(join(root, 'server.toml'), 'utf8')).names).toEqual([
      'base',
      'hud',
    ]);
  });

  it('fails with addons.missing-release and a hint when the directory is gone', async () => {
    const root = project('missing');
    writeLock(root, { version: 1, addons: { hud: releaseEntry() } });

    await expect(buildProject(root)).rejects.toMatchObject({ code: 'addons.missing-release' });
    await expect(buildProject(root)).rejects.toThrowError(
      /addons\.missing-release.*cybermp install/,
    );
  });

  it('fails with addons.outside-root when the installation is a symlink out of the work dir', async () => {
    const root = project('outside');
    writeLock(root, { version: 1, addons: { hud: releaseEntry() } });
    // A tree that would verify on its own: same files, same recorded digest.
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'cybermp-release-outside-')));
    created.push(outside);
    writeFiles(outside, HUD);
    writeInstallRecord(outside, {
      integrity: ARCHIVE_INTEGRITY,
      digest: await hashAddonDirectory(outside),
    });
    mkdirSync(join(root, WORK_DIR, 'addons'), { recursive: true });
    symlinkSync(outside, join(root, WORK_DIR, 'addons', 'hud'));

    await expect(buildProject(root)).rejects.toMatchObject({ code: 'addons.outside-root' });
    await expect(buildProject(root)).rejects.toThrowError(/addons\.outside-root.*work directory/);
  });

  it('fails with addons.integrity when an installed file was changed', async () => {
    const root = project('tampered');
    writeLock(root, { version: 1, addons: { hud: releaseEntry() } });
    const dir = await installReleaseAddon(root, 'hud', HUD);
    writeFileSync(join(dir, 'client.js'), '// tampered\n');

    await expect(buildProject(root)).rejects.toMatchObject({ code: 'addons.integrity' });
    await expect(buildProject(root)).rejects.toThrowError(/addons\.integrity.*cybermp install/);
  });

  it('fails with addons.integrity when the lock records another archive', async () => {
    const root = project('other-archive');
    writeLock(root, {
      version: 1,
      addons: { hud: releaseEntry(`sha256-${'b'.repeat(64)}`) },
    });
    await installReleaseAddon(root, 'hud', HUD);

    await expect(buildProject(root)).rejects.toMatchObject({ code: 'addons.integrity' });
  });

  it('fails with addons.integrity when the installation carries no record', async () => {
    const root = project('no-record');
    writeLock(root, { version: 1, addons: { hud: releaseEntry() } });
    writeFiles(join(root, WORK_DIR, 'addons', 'hud'), HUD);

    await expect(buildProject(root)).rejects.toMatchObject({ code: 'addons.integrity' });
    await expect(buildProject(root)).rejects.toThrowError(/addons\.integrity.*cybermp install/);
  });

  it('reports a resource provided by both npm and the lock as a duplicate', async () => {
    const root = project('duplicate');
    writeFiles(root, {
      'package.json': `${JSON.stringify(
        { name: 'duplicate-project', private: true, dependencies: { '@acme/hud': '1.0.0' } },
        null,
        2,
      )}\n`,
    });
    writeFiles(join(root, 'node_modules', '@acme', 'hud'), {
      'package.json': HUD['package.json'],
      'resource.toml': HUD['resource.toml'],
    });
    writeLock(root, { version: 1, addons: { hud: releaseEntry() } });
    await installReleaseAddon(root, 'hud', HUD);

    await expect(buildProject(root)).rejects.toThrowError(/addon\.duplicate-name/);
  });

  it('fails with addons.name-mismatch when the lock key disagrees with the package resource', async () => {
    const root = project('name-mismatch');
    writeLock(root, { version: 1, addons: { hud: releaseEntry() } });
    // Valid tree, valid marker — it just names `other`, not the key `hud`.
    await installReleaseAddon(root, 'hud', HUD_OTHER_RESOURCE);

    await expect(buildProject(root)).rejects.toMatchObject({ code: 'addons.name-mismatch' });
    await expect(buildProject(root)).rejects.toThrowError(
      /addons\.name-mismatch.*cybermp\.resource.*other/,
    );
  });

  it('reports the same failure from check as from build', async () => {
    const root = project('parity');
    writeLock(root, { version: 1, addons: { hud: releaseEntry() } });

    const build = await failure(buildProject(root));
    const check = await failure(checkProject(root));

    expect(check?.code).toBe('addons.missing-release');
    expect(build?.code).toBe(check?.code);
  });

  it('repairs an installation whose files changed when install runs', async () => {
    const archive = await zipOf(HUD);
    const integrity = `sha256-${createHash('sha256').update(archive).digest('hex')}`;
    const served = await serveArchive(archive);

    try {
      const root = project('repair');
      writeLock(root, {
        version: 1,
        addons: {
          hud: { source: 'release', resolved: 'v1.0.0', integrity, url: served.url },
        },
      });
      const dir = await installReleaseAddon(root, 'hud', HUD, integrity);
      writeFileSync(join(dir, 'client.js'), '// tampered\n');

      // The failure the build reports points at `install`; `install` replaces
      // the tree it cannot verify instead of leaving it in place.
      expect((await failure(buildProject(root)))?.code).toBe('addons.integrity');
      const report = await installProject(root);
      expect(report.restored).toEqual(['hud']);
      expect(readFileSync(join(dir, 'client.js'), 'utf8')).toBe('// hud\n');
      expect((await buildProject(root)).resources).toEqual(['hud']);
    } finally {
      await served.close();
    }
  });
});
