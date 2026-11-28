/**
 * `create addon` is a filesystem contract: it scaffolds one addon inside an
 * existing project, edits `cybermp.config.json` and runs the project's package
 * manager. The suite therefore drives it against throwaway projects and a fake
 * package manager on `PATH` — no network, no real install.
 *
 * The end-to-end assertion is the addon contract itself: the scaffold must be a
 * valid source addon (readable marker, valid manifest, existing build entries)
 * the moment it exists, and the project must resolve it as a local addon.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateAddon } from '@cybermp-community/addon';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { resolveLocalAddons } from '../src/addons/local.js';
import { ADDON_REALMS, createAddon } from '../src/commands/create.js';
import { loadConfigSync } from '../src/config.js';

/** The type table `create` pins the community packages from. */
const TYPES_JSON = fileURLToPath(new URL('../templates/types.json', import.meta.url));

/** This package, linked into a scratch project so `extends` resolves. */
const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url));

/** The repository's own `tsc`, so the scaffold compiles with the shipped compiler. */
const TSC = join(
  dirname(createRequire(import.meta.url).resolve('typescript/package.json')),
  'bin',
  'tsc',
);

const INITIAL_PATH = process.env.PATH;

let TEMP: string;
let FAKE_PM_LOG: string;

beforeAll(async () => {
  TEMP = mkdtempSync(join(tmpdir(), 'cybermp-create-'));
  FAKE_PM_LOG = join(TEMP, 'pm.log');
  writeFileSync(FAKE_PM_LOG, '');

  const bin = join(TEMP, 'bin');
  await mkdir(bin, { recursive: true });
  for (const pm of ['pnpm', 'npm', 'yarn', 'bun']) {
    await writeFile(join(bin, `${pm}.cjs`), fakePackageManager(pm));
    await writeFile(join(bin, pm), `#!/bin/sh\nexec node "$(dirname "$0")/${pm}.cjs" "$@"\n`);
    chmodSync(join(bin, pm), 0o755);
  }

  process.env.PATH = `${bin}:${INITIAL_PATH ?? ''}`;
  process.env.FAKE_PM_LOG = FAKE_PM_LOG;
});

afterAll(() => {
  process.env.PATH = INITIAL_PATH;
  delete process.env.FAKE_PM_LOG;
  rmSync(TEMP, { recursive: true, force: true });
});

beforeEach(() => {
  writeFileSync(FAKE_PM_LOG, '');
});

/** Every fake-package-manager invocation so far: `<pm>\t<cwd>\t<args>`. */
function packageManagerCalls(): string[] {
  return readFileSync(FAKE_PM_LOG, 'utf8')
    .split('\n')
    .filter((line) => line !== '');
}

/** A fresh project root with a package.json and a config that globs `addons/*`. */
function project(label: string, name = 'night-city'): string {
  const root = join(TEMP, label);
  mkdirSync(join(root, 'addons'), { recursive: true });
  writeFileSync(
    join(root, 'package.json'),
    `${JSON.stringify({ name, version: '0.1.0', private: true }, null, 2)}\n`,
  );
  writeFileSync(
    join(root, 'cybermp.config.json'),
    `${JSON.stringify({ addons: { local: ['addons/*'] } }, null, 2)}\n`,
  );
  return root;
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}

function typeTable(): Record<string, Record<string, string>> {
  return readJson(TYPES_JSON) as Record<string, Record<string, string>>;
}

function community(): Record<string, string> {
  return typeTable()['community'] as Record<string, string>;
}

function official(): Record<string, string> {
  return typeTable()['official'] as Record<string, string>;
}

it('creates a TS addon with the type packages the gate allows', async () => {
  const root = project('default');
  const dir = await createAddon({ name: 'hud', dir: root, install: false });

  expect(dir).toBe(join(root, 'addons', 'hud'));
  const pkg = readJson(join(dir, 'package.json'));
  const marker = pkg['cybermp'] as Record<string, unknown>;
  expect(marker['resource']).toBe('hud');
  const build = marker['build'] as Record<string, Record<string, string>>;
  expect(build['client']?.['entry']).toBe('client/src/index.ts');
  expect(build['server']?.['entry']).toBe('server/src/index.ts');

  // client is blocked in the community set: the official package stands in.
  const dev = pkg['devDependencies'] as Record<string, string>;
  expect(dev['@cybermp/client-types']).toBeDefined();
  expect(dev['@cybermp-community/client-types']).toBeUndefined();
  expect(dev['@cybermp-community/server-types']).toBeDefined();
  expect(dev['@cybermp-community/browser-types']).toBeUndefined();

  for (const file of [
    'package.json',
    'resource.toml',
    'tsconfig.json',
    'client/src/index.ts',
    'server/src/index.ts',
  ]) {
    expect(existsSync(join(dir, file))).toBe(true);
  }
  expect(existsSync(join(dir, 'shared'))).toBe(false);
  expect(existsSync(join(dir, 'browser'))).toBe(false);

  const toml = readFileSync(join(dir, 'resource.toml'), 'utf8');
  expect(toml).toContain('client_script = ["./client.js"]');
  expect(toml).toContain('server_script = ["./server.js"]');
});

it('pins versions from types.json, per realm', async () => {
  const root = project('pins');
  const dir = await createAddon({ name: 'hud', dir: root, install: false });
  const dev = readJson(join(dir, 'package.json'))['devDependencies'] as Record<string, string>;
  const table = typeTable();
  const blocked = table['blocked'] as Record<string, string>;

  expect(blocked['client-types']).toBeDefined();
  expect(dev['@cybermp/client-types']).toBe(`^${official()['client-types']}`);
  expect(dev['@cybermp-community/server-types']).toBe(`^${community()['server-types']}`);
});

it('pins one set for every realm with --types', async () => {
  const officialRoot = project('types-official');
  const officialDir = await createAddon({
    name: 'hud',
    dir: officialRoot,
    realms: ['client', 'server'],
    types: 'official',
    install: false,
  });
  const officialDev = readJson(join(officialDir, 'package.json'))['devDependencies'] as Record<
    string,
    string
  >;
  expect(officialDev['@cybermp/client-types']).toBe(`^${official()['client-types']}`);
  expect(officialDev['@cybermp/server-types']).toBe(`^${official()['server-types']}`);
  expect(Object.keys(officialDev).some((name) => name.startsWith('@cybermp-community/'))).toBe(
    false,
  );
  expect(readFileSync(join(officialDir, 'client/src/global.d.ts'), 'utf8')).toContain(
    "from '@cybermp/client-types'",
  );

  // The same realms on the community set are refused while client is blocked.
  await expect(
    createAddon({
      name: 'hud2',
      dir: project('types-community'),
      realms: ['client', 'server'],
      types: 'community',
      install: false,
    }),
  ).rejects.toThrowError(/types\.blocked/);
});

it('accepts --types=community for a realm the gate did not block', async () => {
  const root = project('types-community-server');
  const dir = await createAddon({
    name: 'hud',
    dir: root,
    realms: ['server'],
    types: 'community',
    install: false,
  });

  const dev = readJson(join(dir, 'package.json'))['devDependencies'] as Record<string, string>;
  expect(dev['@cybermp-community/server-types']).toBe(`^${community()['server-types']}`);
  expect(readFileSync(join(dir, 'server/src/global.d.ts'), 'utf8')).toContain(
    "from '@cybermp-community/server-types'",
  );
});

it('installs no type package with --types=none and still typechecks', async () => {
  const root = project('types-none');
  const dir = await createAddon({
    name: 'hud',
    dir: root,
    realms: ['client', 'server', 'browser'],
    types: 'none',
    install: false,
  });

  const pkg = readJson(join(dir, 'package.json'));
  expect(pkg['devDependencies']).toBeUndefined();
  for (const realm of ['client', 'server', 'browser']) {
    const global = readFileSync(join(dir, `${realm}/src/global.d.ts`), 'utf8');
    expect(global).toContain('const mp: unknown;');
    expect(global).not.toContain('@cybermp');
  }

  // The root tsconfig extends the package's base config; linking the package
  // into the scratch project is what `pnpm install` would provide.
  const scoped = join(root, 'node_modules', '@cybermp-community');
  mkdirSync(scoped, { recursive: true });
  symlinkSync(PACKAGE_DIR, join(scoped, 'resource-builder'), 'dir');

  for (const realm of ['client', 'server', 'browser']) {
    const result = spawnSync(process.execPath, [TSC, '--noEmit', '-p', join(dir, realm)], {
      encoding: 'utf8',
    });
    expect(
      result.status,
      `${realm} program failed:\n${result.stdout ?? ''}${result.stderr ?? ''}`,
    ).toBe(0);
  }
});

it('generates a global declaration for every realm with types', async () => {
  const root = project('globals');
  const dir = await createAddon({
    name: 'hud',
    dir: root,
    realms: ['client', 'server', 'browser'],
    install: false,
  });

  expect(readFileSync(join(dir, 'client/src/global.d.ts'), 'utf8')).toContain('const mp: MpClient');
  expect(readFileSync(join(dir, 'server/src/global.d.ts'), 'utf8')).toContain('const mp: MpServer');
  expect(readFileSync(join(dir, 'browser/src/global.d.ts'), 'utf8')).toContain(
    'const mp: MpBrowser',
  );
  // The shared realm has no `mp` global and no type package of its own.
  expect(existsSync(join(dir, 'shared/src/global.d.ts'))).toBe(false);
});

it('uses a bundler-compatible tsconfig', async () => {
  const root = project('tsconfig');
  const dir = await createAddon({ name: 'hud', dir: root, install: false });
  const tsconfig = readJson(join(dir, 'tsconfig.json'));
  const options = tsconfig['compilerOptions'] as Record<string, unknown>;

  expect(tsconfig['extends']).toBe('@cybermp-community/resource-builder/tsconfig.base.json');
  expect(options['moduleResolution']).toBe('bundler');
  expect(options['module']).toBe('ESNext');
  expect(options['skipLibCheck']).toBe(true);
  expect(options['noEmit']).toBe(true);

  // Each realm has its own program: the `mp` global is typed differently per
  // realm, so one program cannot include two declarations.
  const realm = readJson(join(dir, 'client/tsconfig.json'));
  expect(realm['extends']).toBe('../tsconfig.json');
  const pkg = readJson(join(dir, 'package.json'));
  const scripts = pkg['scripts'] as Record<string, string>;
  expect(scripts['typecheck']).toContain('tsc --noEmit -p client');
});

it('selects the realms named by --realms', async () => {
  const root = project('realms');
  const dir = await createAddon({
    name: 'hud',
    dir: root,
    realms: ['client', 'browser'],
    install: false,
  });

  expect(existsSync(join(dir, 'client/src/index.ts'))).toBe(true);
  expect(existsSync(join(dir, 'browser/src/index.ts'))).toBe(true);
  expect(existsSync(join(dir, 'server'))).toBe(false);
  expect(existsSync(join(dir, 'shared'))).toBe(false);

  const pkg = readJson(join(dir, 'package.json'));
  const dev = pkg['devDependencies'] as Record<string, string>;
  expect(dev['@cybermp/client-types']).toBe(`^${official()['client-types']}`);
  expect(dev['@cybermp-community/browser-types']).toBe(`^${community()['browser-types']}`);
  expect(dev['@cybermp-community/server-types']).toBeUndefined();

  const marker = pkg['cybermp'] as Record<string, unknown>;
  const build = marker['build'] as Record<string, unknown>;
  expect(build['client']).toBeDefined();
  expect(build['server']).toBeUndefined();

  const toml = readFileSync(join(dir, 'resource.toml'), 'utf8');
  expect(toml).toContain('client_script');
  expect(toml).not.toContain('server_script');

  const scripts = pkg['scripts'] as Record<string, string>;
  expect(scripts['typecheck']).not.toContain('server');
});

it('includes the shared realm with --shared', async () => {
  const root = project('shared');
  const dir = await createAddon({ name: 'hud', dir: root, shared: true, install: false });

  expect(existsSync(join(dir, 'shared/src/index.ts'))).toBe(true);
  const dev = readJson(join(dir, 'package.json'))['devDependencies'] as Record<string, string>;
  expect(Object.keys(dev).some((name) => name.endsWith('shared-types'))).toBe(false);

  // The shared realm is wired in, not dead code.
  for (const realm of ['client', 'server']) {
    const source = readFileSync(join(dir, `${realm}/src/index.ts`), 'utf8');
    expect(source).toContain("from '../../shared/src/index.js'");
    expect(source).toContain('greeting()');
  }

  // Without the shared realm nothing imports it.
  const plainRoot = project('shared-off');
  const plain = await createAddon({ name: 'hud', dir: plainRoot, install: false });
  expect(readFileSync(join(plain, 'client/src/index.ts'), 'utf8')).not.toContain('../../shared');
});

it('refuses a reserved resource name and writes nothing', async () => {
  const root = project('reserved');
  const before = readFileSync(join(root, 'cybermp.config.json'), 'utf8');

  for (const name of ['final_redscripts', 'hotreload', 'core', 'mp', 'resources']) {
    await expect(createAddon({ name, dir: root, install: false })).rejects.toThrowError(
      /create\.reserved-name/,
    );
    expect(existsSync(join(root, 'addons', name))).toBe(false);
  }
  expect(readFileSync(join(root, 'cybermp.config.json'), 'utf8')).toBe(before);
});

it('refuses a name that is not a resource name', async () => {
  const root = project('bad-names');

  for (const name of ['Hud', 'hud!', 'hud/addon', '', '-hud', 'hud addon']) {
    await expect(createAddon({ name, dir: root, install: false })).rejects.toThrowError(
      /create\.bad-name/,
    );
  }
  expect(readdirSync(join(root, 'addons'))).toEqual([]);
});

it('refuses a name another addon already uses', async () => {
  const root = project('duplicate');
  const existing = join(root, 'addons', 'hud');
  mkdirSync(existing, { recursive: true });
  writeFileSync(
    join(existing, 'package.json'),
    `${JSON.stringify({ name: 'other-hud', cybermp: { resource: 'hud' } }, null, 2)}\n`,
  );
  writeFileSync(join(existing, 'resource.toml'), 'author = "other"\n');

  await expect(createAddon({ name: 'hud', dir: root, install: false })).rejects.toThrowError(
    /create\.duplicate-name/,
  );
  expect(readJson(join(existing, 'package.json'))['name']).toBe('other-hud');
});

it('refuses a name a differently-globbed local addon already uses', async () => {
  const root = project('duplicate-glob');
  writeFileSync(
    join(root, 'cybermp.config.json'),
    `${JSON.stringify({ addons: { local: ['addons/*', 'packs/*'] } }, null, 2)}\n`,
  );
  const elsewhere = join(root, 'packs', 'hud');
  mkdirSync(elsewhere, { recursive: true });
  writeFileSync(
    join(elsewhere, 'package.json'),
    `${JSON.stringify({ name: 'packed-hud', cybermp: { resource: 'hud' } }, null, 2)}\n`,
  );
  writeFileSync(join(elsewhere, 'resource.toml'), 'author = "other"\n');

  await expect(createAddon({ name: 'hud', dir: root, install: false })).rejects.toThrowError(
    /create\.duplicate-name/,
  );
  expect(existsSync(join(root, 'addons', 'hud'))).toBe(false);
});

it('appends the addon to addons.local and keeps the rest of the config', async () => {
  const root = project('config');
  writeFileSync(
    join(root, 'cybermp.config.json'),
    `${JSON.stringify(
      {
        $schema: './schema.json',
        addons: { local: ['addons/*'], order: ['gamemode'] },
        redscripts: { enabled: false },
      },
      null,
      2,
    )}\n`,
  );

  await createAddon({ name: 'hud', dir: root, install: false });

  const config = readJson(join(root, 'cybermp.config.json'));
  expect((config['addons'] as Record<string, unknown>)['local']).toEqual([
    'addons/*',
    './addons/hud',
  ]);
  expect((config['addons'] as Record<string, unknown>)['order']).toEqual(['gamemode']);
  expect((config['redscripts'] as Record<string, unknown>)['enabled']).toBe(false);
  expect(config['$schema']).toBe('./schema.json');
});

it('scopes the package name after the project, or prefixes it', async () => {
  const scopedRoot = project('scoped', '@night-city/gamemode');
  const scoped = await createAddon({ name: 'hud', dir: scopedRoot, install: false });
  expect(readJson(join(scoped, 'package.json'))['name']).toBe('@night-city/hud');

  const plainRoot = project('plain', 'night-city');
  const plain = await createAddon({ name: 'hud', dir: plainRoot, install: false });
  expect(readJson(join(plain, 'package.json'))['name']).toBe('night-city-hud');
});

it('installs the addon with the project package manager unless --no-install', async () => {
  const root = project('installed');
  writeFileSync(
    join(root, 'package.json'),
    `${JSON.stringify({ name: 'night-city', packageManager: 'pnpm@12.15.0' }, null, 2)}\n`,
  );

  await createAddon({ name: 'hud', dir: root });
  expect(packageManagerCalls()).toContain(`pnpm\t${realpathSync(root)}\tinstall`);

  const skippedRoot = project('skipped');
  writeFileSync(FAKE_PM_LOG, '');
  await createAddon({ name: 'hud', dir: skippedRoot, install: false });
  expect(packageManagerCalls().filter((call) => call.includes('\tinstall'))).toEqual([]);
});

it('produces an addon the contract and the project both accept', async () => {
  const root = project('valid');
  const dir = await createAddon({ name: 'hud', dir: root, install: false });

  const validation = await validateAddon(dir, { kind: 'source' });
  expect(validation.issues).toEqual([]);
  expect(validation.ok).toBe(true);

  const config = loadConfigSync(root);
  const addons = await resolveLocalAddons(config.root, config.addons.local);
  expect(addons.map((addon) => addon.name)).toEqual(['hud']);
  expect(addons[0]?.kind).toBe('source');
});

it('names every realm it understands', () => {
  expect([...ADDON_REALMS]).toEqual(['client', 'server', 'shared', 'browser']);
});

/** A package manager stand-in: records the call and otherwise exits 0. */
function fakePackageManager(name: string): string {
  return `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');

const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_PM_LOG, '${name}\\t' + process.cwd() + '\\t' + args.join(' ') + '\\n');
process.exit(0);
`;
}
