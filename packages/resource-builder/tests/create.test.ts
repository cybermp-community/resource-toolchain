/**
 * `create addon` is a filesystem contract: it scaffolds one addon — a root
 * package with the `cybermp` marker plus one workspace package per realm —
 * inside an existing project, edits `cybermp.config.json` and the workspace
 * file, and runs the project's package manager. The suite therefore drives it
 * against throwaway projects and a fake package manager on `PATH` — no
 * network, no real install.
 *
 * The end-to-end assertion is the addon contract itself: the scaffold must be a
 * valid source addon (readable marker, valid manifest, existing build entries)
 * the moment it exists, and the project must resolve it as a local addon.
 */
import {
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
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateAddon } from '@cybermp-community/addon';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { resolveLocalAddons } from '../src/addons/local.js';
import { ADDON_REALMS, createAddon, realmPackageName } from '../src/commands/create.js';
import { loadConfigSync } from '../src/config.js';
import { prependToPath, writeFakeBinary } from './fixtures/fakeBinary.js';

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

let TEMP: string;
let FAKE_PM_LOG: string;
/** Puts `PATH` back the way it was; from `prependToPath`. */
let restorePath: () => void;

beforeAll(() => {
  TEMP = mkdtempSync(join(tmpdir(), 'cybermp-create-'));
  FAKE_PM_LOG = join(TEMP, 'pm.log');
  writeFileSync(FAKE_PM_LOG, '');

  const bin = join(TEMP, 'bin');
  for (const pm of ['pnpm', 'npm', 'yarn', 'bun']) {
    writeFakeBinary(bin, pm, fakePackageManager(pm));
  }

  restorePath = prependToPath(bin);
  process.env.FAKE_PM_LOG = FAKE_PM_LOG;
});

afterAll(() => {
  restorePath();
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

/**
 * A fresh project root with a package.json and a config that globs `addons/*`.
 *
 * `packageManager` pins the manager the project declares; without it the
 * project has neither a lockfile nor the field, so detection falls back to npm.
 */
function project(label: string, name = 'night-city', packageManager?: string): string {
  const root = join(TEMP, label);
  mkdirSync(join(root, 'addons'), { recursive: true });
  const manifest: Record<string, unknown> = { name, version: '0.1.0', private: true };
  if (packageManager !== undefined) manifest['packageManager'] = `${packageManager}@12.15.0`;
  writeFileSync(join(root, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(
    join(root, 'cybermp.config.json'),
    `${JSON.stringify({ addons: { local: ['addons/*'] } }, null, 2)}\n`,
  );
  return root;
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}

/** A realm package's `devDependencies`, typed for the assertions below. */
function devDependencies(addonDir: string, realm: string): Record<string, string> {
  const pkg = readJson(join(addonDir, `${realm}/package.json`));
  return (pkg['devDependencies'] ?? {}) as Record<string, string>;
}

/** A realm package's `dependencies`, typed for the assertions below. */
function dependencies(addonDir: string, realm: string): Record<string, string> {
  const pkg = readJson(join(addonDir, `${realm}/package.json`));
  return (pkg['dependencies'] ?? {}) as Record<string, string>;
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

it('scaffolds realm packages with isolated manifests', async () => {
  const root = project('isolated');
  const dir = await createAddon({ name: 'hud', dir: root, install: false });

  expect(dir).toBe(join(root, 'addons', 'hud'));

  // The root package is the marker plus a description: the realms own their
  // manifests, and `pack` copies the description into the published package.
  const pkg = readJson(join(dir, 'package.json'));
  expect(pkg['name']).toBe('night-city-hud');
  expect(pkg['description']).toBe('CyberMP addon `hud`.');
  expect(pkg['devDependencies']).toBeUndefined();
  expect(pkg['dependencies']).toBeUndefined();
  expect(pkg['scripts']).toBeUndefined();
  const marker = pkg['cybermp'] as Record<string, unknown>;
  expect(marker['resource']).toBe('hud');
  const build = marker['build'] as Record<string, Record<string, string>>;
  expect(build['client']?.['entry']).toBe('client/src/index.ts');
  expect(build['server']?.['entry']).toBe('server/src/index.ts');

  // One package per realm, each with its own typecheck script and type pin.
  const client = readJson(join(dir, 'client/package.json'));
  expect(client['name']).toBe('night-city-hud-client');
  expect((client['scripts'] as Record<string, string>)['typecheck']).toBe('tsc --noEmit');
  const clientDev = devDependencies(dir, 'client');
  expect(clientDev['@cybermp/client-types']).toBe(`^${official()['client-types']}`);
  expect(clientDev['typescript']).toBeDefined();
  expect(clientDev['@types/node']).toBeUndefined();

  const server = readJson(join(dir, 'server/package.json'));
  expect(server['name']).toBe('night-city-hud-server');
  const serverDev = devDependencies(dir, 'server');
  expect(serverDev['@cybermp/server-types']).toBe(`^${official()['server-types']}`);
  expect(serverDev['typescript']).toBeDefined();
  expect(serverDev['@types/node']).toBeDefined();

  // No single-package leftovers: no addon-root tsconfig, no unselected realms.
  expect(existsSync(join(dir, 'tsconfig.json'))).toBe(false);
  expect(existsSync(join(dir, 'shared'))).toBe(false);
  expect(existsSync(join(dir, 'browser'))).toBe(false);

  for (const realm of ['client', 'server']) {
    expect(existsSync(join(dir, `${realm}/src/index.ts`))).toBe(true);
    const tsconfig = readJson(join(dir, `${realm}/tsconfig.json`));
    expect(tsconfig['extends']).toBe(
      '@cybermp-community/resource-builder/tsconfig.base.json',
    );
    expect(tsconfig['include']).toEqual(['src/**/*.ts']);
  }
});

it('scaffolds the shipped-types pipeline with the shared realm', async () => {
  const root = project('ship-types');
  const dir = await createAddon({ name: 'hud', dir: root, shipTypes: true, install: false });

  // `shared` is implied by the pipeline even though `--realms` did not name it.
  expect(existsSync(join(dir, 'shared/src/index.ts'))).toBe(true);
  const shared = readJson(join(dir, 'shared/package.json'));
  expect((shared['scripts'] as Record<string, string>)['types:emit']).toBe(
    'tsc -p tsconfig.build.json',
  );

  const build = readJson(join(dir, 'shared/tsconfig.build.json'));
  expect(build['extends']).toBe('./tsconfig.json');
  expect(build['compilerOptions']).toEqual({
    noEmit: false,
    declaration: true,
    emitDeclarationOnly: true,
    rootDir: './src',
    outDir: '../types/generated',
  });

  const entry = readFileSync(join(dir, 'types/index.d.ts'), 'utf8');
  expect(entry).toContain("export * from './generated/index.js';");
});

it('emits the shipped types through the package manager', async () => {
  const root = project('ship-types-emit', 'night-city', 'pnpm');
  await createAddon({ name: 'hud', dir: root, shipTypes: true });

  expect(packageManagerCalls()).toEqual(
    expect.arrayContaining([expect.stringContaining('night-city-hud-shared')]),
  );
  const emit = packageManagerCalls().find((line) => line.includes('types:emit'));
  expect(emit).toBeDefined();
  expect(emit).toContain('--filter');
});

it('pins versions from types.json, per realm', async () => {
  const root = project('pins');
  const dir = await createAddon({ name: 'hud', dir: root, install: false });

  expect(devDependencies(dir, 'client')['@cybermp/client-types']).toBe(
    `^${official()['client-types']}`,
  );
  expect(devDependencies(dir, 'server')['@cybermp/server-types']).toBe(
    `^${official()['server-types']}`,
  );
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
  const officialClient = devDependencies(officialDir, 'client');
  const officialServer = devDependencies(officialDir, 'server');
  expect(officialClient['@cybermp/client-types']).toBe(`^${official()['client-types']}`);
  expect(officialServer['@cybermp/server-types']).toBe(`^${official()['server-types']}`);
  expect(
    Object.keys({ ...officialClient, ...officialServer }).some((name) =>
      name.startsWith('@cybermp-community/'),
    ),
  ).toBe(false);
  expect(readFileSync(join(officialDir, 'client/src/global.d.ts'), 'utf8')).toContain(
    "from '@cybermp/client-types'",
  );

  // The client realm follows the gate: refused while `blocked.client-types` is
  // set, pinned to the community package once the gate clears it.
  const blocked = ((readJson(TYPES_JSON) as Record<string, unknown>)['blocked'] ??
    {}) as Record<string, string>;
  const communityAddon = createAddon({
    name: 'hud2',
    dir: project('types-community'),
    realms: ['client', 'server'],
    types: 'community',
    install: false,
  });

  if (blocked['client-types'] !== undefined) {
    await expect(communityAddon).rejects.toThrowError(/types\.blocked/);
  } else {
    const dir = await communityAddon;
    expect(devDependencies(dir, 'client')['@cybermp-community/client-types']).toBe(
      `^${community()['client-types']}`,
    );
  }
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

  expect(devDependencies(dir, 'server')['@cybermp-community/server-types']).toBe(
    `^${community()['server-types']}`,
  );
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

  // No realm package — client, server or the rendered browser page — declares
  // an mp type package, and each one declares `mp` as `unknown`.
  for (const realm of ['client', 'server', 'browser']) {
    const dev = devDependencies(dir, realm);
    expect(Object.keys(dev).some((name) => name.endsWith('-types'))).toBe(false);
    const browserDev = realm === 'browser' ? dev : {};
    expect(browserDev['@cybermp/browser-types']).toBeUndefined();

    const global = readFileSync(join(dir, `${realm}/src/global.d.ts`), 'utf8');
    expect(global).toContain('const mp: unknown;');
    expect(global).not.toContain('@cybermp');
  }

  // The realm tsconfig extends the package's base config; linking the package
  // into the scratch project is what `pnpm install` would provide.
  const scoped = join(root, 'node_modules', '@cybermp-community');
  mkdirSync(scoped, { recursive: true });
  symlinkSync(PACKAGE_DIR, join(scoped, 'resource-builder'), 'dir');

  // The browser package is a Vite app, so its program needs `vite` installed;
  // the untyped client and server programs compile with nothing installed.
  for (const realm of ['client', 'server']) {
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

it('extends the package tsconfig base from every realm program', async () => {
  const root = project('tsconfig');
  const dir = await createAddon({ name: 'hud', dir: root, install: false });

  // The options live in the package's base config, one place for every realm.
  const base = readJson(join(PACKAGE_DIR, 'tsconfig.base.json'));
  const options = base['compilerOptions'] as Record<string, unknown>;
  expect(options['moduleResolution']).toBe('bundler');
  expect(options['module']).toBe('ESNext');
  expect(options['skipLibCheck']).toBe(true);
  expect(options['noEmit']).toBe(true);

  // Each realm has its own program: the `mp` global is typed differently per
  // realm, so one program cannot include two declarations.
  for (const realm of ['client', 'server']) {
    const config = readJson(join(dir, `${realm}/tsconfig.json`));
    expect(config['extends']).toBe('@cybermp-community/resource-builder/tsconfig.base.json');
  }
  expect(existsSync(join(dir, 'tsconfig.json'))).toBe(false);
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
  expect(existsSync(join(dir, 'browser/src/main.ts'))).toBe(true);
  expect(existsSync(join(dir, 'server'))).toBe(false);
  expect(existsSync(join(dir, 'shared'))).toBe(false);

  expect(devDependencies(dir, 'client')['@cybermp/client-types']).toBe(
    `^${official()['client-types']}`,
  );
  expect(devDependencies(dir, 'browser')['@cybermp/browser-types']).toBe(
    `^${official()['browser-types']}`,
  );
  expect(existsSync(join(dir, 'server/package.json'))).toBe(false);
  expect(readJson(join(dir, 'browser/package.json'))['name']).toBe('night-city-hud-browser');

  const marker = readJson(join(dir, 'package.json'))['cybermp'] as Record<string, unknown>;
  const build = marker['build'] as Record<string, unknown>;
  expect(build['client']).toBeDefined();
  expect(build['server']).toBeUndefined();

  const toml = readFileSync(join(dir, 'resource.toml'), 'utf8');
  expect(toml).toContain('client_script');
  expect(toml).not.toContain('server_script');
});

it('includes the shared realm with --shared and imports it by package name', async () => {
  const root = project('shared');
  const dir = await createAddon({ name: 'hud', dir: root, shared: true, install: false });

  const shared = readJson(join(dir, 'shared/package.json'));
  expect(shared['name']).toBe('night-city-hud-shared');
  expect(shared['main']).toBe('./src/index.ts');
  expect(shared['types']).toBe('./src/index.ts');
  expect((shared['scripts'] as Record<string, string>)['typecheck']).toBe('tsc --noEmit');
  expect((shared['devDependencies'] as Record<string, string>)['typescript']).toBeDefined();
  expect(Object.keys(devDependencies(dir, 'shared')).some((name) => name.endsWith('-types'))).toBe(
    false,
  );

  // npm takes a plain wildcard dependency; pnpm wires the workspace protocol.
  expect(dependencies(dir, 'client')['night-city-hud-shared']).toBe('*');
  expect(dependencies(dir, 'server')['night-city-hud-shared']).toBe('*');

  // The shared realm is wired in by package name, not a relative path.
  for (const realm of ['client', 'server']) {
    const source = readFileSync(join(dir, `${realm}/src/index.ts`), 'utf8');
    expect(source).toContain("from 'night-city-hud-shared'");
    expect(source).toContain('greeting()');
  }

  // Without the shared realm nothing imports it and no realm depends on it.
  const plainRoot = project('shared-off');
  const plain = await createAddon({ name: 'hud', dir: plainRoot, install: false });
  expect(readFileSync(join(plain, 'client/src/index.ts'), 'utf8')).not.toContain('shared');
  expect(dependencies(plain, 'client')['night-city-hud-shared']).toBeUndefined();
});

it('uses workspace:* for the shared package on pnpm and bun', async () => {
  for (const pm of ['pnpm', 'bun'] as const) {
    const root = project(`shared-${pm}`, 'night-city', pm);
    const dir = await createAddon({ name: 'hud', dir: root, shared: true, install: false });
    expect(dependencies(dir, 'client')['night-city-hud-shared']).toBe('workspace:*');
    expect(dependencies(dir, 'server')['night-city-hud-shared']).toBe('workspace:*');
  }
});

it('declares cef_url and file for the browser realm', async () => {
  const root = project('browser-react');
  const dir = await createAddon({
    name: 'hud',
    dir: root,
    realms: ['client', 'browser'],
    browser: 'react',
    install: false,
  });

  const manifest = readFileSync(join(dir, 'resource.toml'), 'utf8');
  expect(manifest).toContain('cef_url = "./browser/index.html"');
  expect(manifest).toContain('file = ["./browser/**/*"]');
  expect(readFileSync(join(dir, 'browser/package.json'), 'utf8')).toContain(
    '@vitejs/plugin-react',
  );
  expect(existsSync(join(dir, 'browser/src/App.tsx'))).toBe(true);
});

it('defaults the browser flavor to html', async () => {
  const root = project('browser-default');
  const dir = await createAddon({
    name: 'hud',
    dir: root,
    realms: ['browser'],
    install: false,
  });

  expect(existsSync(join(dir, 'browser/src/main.ts'))).toBe(true);
  expect(readFileSync(join(dir, 'browser/index.html'), 'utf8')).toContain('<div id="app"></div>');
  const dev = devDependencies(dir, 'browser');
  expect(dev['vue']).toBeUndefined();
  expect(dev['react']).toBeUndefined();
  expect(dev['svelte']).toBeUndefined();
  expect(dev['vite']).toBeDefined();
});

it('renders the flavor named by --browser and implies the browser realm', async () => {
  const root = project('browser-vue');
  const dir = await createAddon({
    name: 'hud',
    dir: root,
    browser: 'vue',
    install: false,
  });

  // The default realms still apply, plus browser from the flavor flag.
  expect(existsSync(join(dir, 'client/src/index.ts'))).toBe(true);
  expect(existsSync(join(dir, 'server/src/index.ts'))).toBe(true);
  expect(existsSync(join(dir, 'browser/src/App.vue'))).toBe(true);
  expect(readFileSync(join(dir, 'browser/package.json'), 'utf8')).toContain('"vue"');
});

it('adds workspace globs once and refuses a duplicate package name', async () => {
  const root = project('workspace', 'night-city', 'pnpm');
  await createAddon({ name: 'hud', dir: root, install: false });
  await createAddon({ name: 'economy', dir: root, install: false });

  const ws = readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8');
  expect(ws.match(/- "addons\/\*\/client"/g)).toHaveLength(1);
  expect(ws.match(/- "addons\/\*\/shared"/g)).toHaveLength(1);

  // `hud-client` would take the package name the hud addon's client realm
  // already owns, so it is refused before anything is written.
  const workspaceBefore = readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8');
  const configBefore = readFileSync(join(root, 'cybermp.config.json'), 'utf8');
  await expect(
    createAddon({ name: 'hud-client', dir: root, install: false }),
  ).rejects.toMatchObject({ code: 'create.duplicate-name' });
  expect(existsSync(join(root, 'addons/hud-client'))).toBe(false);
  expect(readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8')).toBe(workspaceBefore);
  expect(readFileSync(join(root, 'cybermp.config.json'), 'utf8')).toBe(configBefore);
});

it('extends an indentless pnpm workspace instead of corrupting it', async () => {
  const root = project('indentless-workspace', 'night-city', 'pnpm');
  writeFileSync(
    join(root, 'pnpm-workspace.yaml'),
    'packages:\n- "addons/*"\n\nallowBuilds:\n  esbuild: true\n',
  );

  const dir = await createAddon({ name: 'hud', dir: root, install: false });
  expect(existsSync(join(dir, 'client/src/index.ts'))).toBe(true);

  const ws = readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8');
  // The original entry and every appended one stay in the project's indentless
  // style; an indented entry would make the sequence inconsistent and pnpm
  // refuses to parse it.
  expect(ws).toContain('- "addons/*"\n- "addons/*/browser"\n');
  expect(ws).not.toMatch(/^\s+- /m);
  expect(ws).toContain('allowBuilds:\n  esbuild: true');
  expect(ws.match(/- "addons\/\*\/client"/g)).toHaveLength(1);
});

it('refuses an unsupported pnpm workspace sequence before writing the addon', async () => {
  const root = project('unsupported-workspace', 'night-city', 'pnpm');
  const workspaceText = 'packages:\n  - "addons/*"\n  - [nested]\n';
  writeFileSync(join(root, 'pnpm-workspace.yaml'), workspaceText);
  const configBefore = readFileSync(join(root, 'cybermp.config.json'), 'utf8');

  await expect(
    createAddon({ name: 'other', dir: root, install: false }),
  ).rejects.toMatchObject({ code: 'workspace.unsupported' });

  expect(existsSync(join(root, 'addons/other'))).toBe(false);
  expect(readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8')).toBe(workspaceText);
  expect(readFileSync(join(root, 'cybermp.config.json'), 'utf8')).toBe(configBefore);
});

it('refuses a reserved resource name and writes nothing', async () => {
  const root = project('reserved');
  const before = readFileSync(join(root, 'cybermp.config.json'), 'utf8');

  for (const name of ['final_redscripts', 'core', 'mp', 'resources']) {
    await expect(createAddon({ name, dir: root, install: false })).rejects.toThrowError(
      /create\.reserved-name/,
    );
    expect(existsSync(join(root, 'addons', name))).toBe(false);
  }
  expect(readFileSync(join(root, 'cybermp.config.json'), 'utf8')).toBe(before);
});

it('creates an addon named hotreload', async () => {
  const root = project('hotreload-free');
  await createAddon({ name: 'hotreload', dir: root, realms: ['server'], install: false });
  expect(existsSync(join(root, 'addons/hotreload/package.json'))).toBe(true);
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

it('leaves addons.local alone when a glob already covers the addon', async () => {
  const root = project('config-covered');
  await createAddon({ name: 'hud', dir: root, install: false });

  const config = readJson(join(root, 'cybermp.config.json'));
  expect((config['addons'] as Record<string, unknown>)['local']).toEqual(['addons/*']);

  // A literal entry for the addon is not duplicated either.
  const literalRoot = project('config-literal');
  writeFileSync(
    join(literalRoot, 'cybermp.config.json'),
    `${JSON.stringify({ addons: { local: ['addons/*', './addons/hud'] } }, null, 2)}\n`,
  );
  await createAddon({ name: 'hud', dir: literalRoot, install: false });
  const literal = readJson(join(literalRoot, 'cybermp.config.json'));
  expect((literal['addons'] as Record<string, unknown>)['local']).toEqual([
    'addons/*',
    './addons/hud',
  ]);
});

it('appends the addon to addons.local when no glob covers it', async () => {
  const root = project('config-append');
  writeFileSync(
    join(root, 'cybermp.config.json'),
    `${JSON.stringify(
      {
        $schema: './schema.json',
        addons: { local: ['packs/*'], order: ['gamemode'] },
        redscripts: { enabled: false },
      },
      null,
      2,
    )}\n`,
  );

  await createAddon({ name: 'hud', dir: root, install: false });
  await createAddon({ name: 'economy', dir: root, install: false });

  const config = readJson(join(root, 'cybermp.config.json'));
  expect((config['addons'] as Record<string, unknown>)['local']).toEqual([
    'packs/*',
    './addons/hud',
    './addons/economy',
  ]);
  expect((config['addons'] as Record<string, unknown>)['order']).toEqual(['gamemode']);
  expect((config['redscripts'] as Record<string, unknown>)['enabled']).toBe(false);
  expect(config['$schema']).toBe('./schema.json');
});

it('scopes the package name after the project, or prefixes it', async () => {
  const scopedRoot = project('scoped', '@night-city/gamemode');
  const scoped = await createAddon({ name: 'hud', dir: scopedRoot, shared: true, install: false });
  expect(readJson(join(scoped, 'package.json'))['name']).toBe('@night-city/hud');
  expect(readJson(join(scoped, 'client/package.json'))['name']).toBe('@night-city/hud-client');
  expect(readJson(join(scoped, 'shared/package.json'))['name']).toBe('@night-city/hud-shared');

  const plainRoot = project('plain', 'night-city');
  const plain = await createAddon({ name: 'hud', dir: plainRoot, install: false });
  expect(readJson(join(plain, 'package.json'))['name']).toBe('night-city-hud');
  expect(readJson(join(plain, 'client/package.json'))['name']).toBe('night-city-hud-client');

  expect(realmPackageName('@night-city/gamemode', 'hud', 'server')).toBe('@night-city/hud-server');
  expect(realmPackageName('night-city', 'hud', 'shared')).toBe('night-city-hud-shared');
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
  const dir = await createAddon({
    name: 'hud',
    dir: root,
    realms: ['client', 'server', 'browser'],
    install: false,
  });

  const validation = await validateAddon(dir, { kind: 'source' });
  // `file = ["./browser/**/*"]` sweeps up directories too, which the validator
  // reports as a warning; the addon itself is valid.
  expect(validation.issues.filter((issue) => issue.level === 'error')).toEqual([]);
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
  return `const { appendFileSync } = require('node:fs');

const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_PM_LOG, '${name}\\t' + process.cwd() + '\\t' + args.join(' ') + '\\n');
process.exit(0);
`;
}
