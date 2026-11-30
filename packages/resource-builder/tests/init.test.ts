/**
 * `init` is a filesystem and process contract: it writes a project tree,
 * adjusts it for the package manager and the lint choice, and runs
 * `<pm> install`. The suite therefore scaffolds into throwaway directories and
 * puts a fake package manager on `PATH` — no template is fetched and no
 * dependency is installed.
 *
 * The end-to-end assertion is `cybermp check`: the scaffold must be a valid
 * project the moment it exists, not after a build has repaired `server.toml`.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { checkProject } from '../src/check.js';
import { initNextSteps, initPackageManager, initProject } from '../src/commands/init.js';
import { renderTemplate } from '../src/scaffold/render.js';
import { prependToPath, writeFakeBinary } from './fixtures/fakeBinary.js';

/** The type table `init` pins the community packages from. */
const TYPES_JSON = fileURLToPath(new URL('../templates/types.json', import.meta.url));

/** Versions the fake package managers report from `--version`. */
const PM_VERSIONS: Record<string, string> = {
  pnpm: '12.15.0',
  npm: '11.6.0',
  yarn: '1.22.22',
  bun: '1.2.22',
};

let TEMP: string;
let FAKE_PM_LOG: string;
/** Puts `PATH` back the way it was; from `prependToPath`. */
let restorePath: () => void;

beforeAll(() => {
  TEMP = mkdtempSync(join(tmpdir(), 'cybermp-init-'));
  FAKE_PM_LOG = join(TEMP, 'pm.log');
  writeFileSync(FAKE_PM_LOG, '');

  const bin = join(TEMP, 'bin');
  for (const [pm, version] of Object.entries(PM_VERSIONS)) {
    writeFakeBinary(bin, pm, fakePackageManager(pm, version));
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

/** A fresh target path; `init` creates it. */
function target(label: string): string {
  return join(TEMP, label);
}

/** The JSON file at `path`, parsed. */
function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
}

it('creates the default project skeleton', async () => {
  const dir = target('skeleton');
  await initProject({ dir, install: false });

  for (const file of [
    'package.json',
    'cybermp.config.json',
    'server.toml',
    '.gitignore',
    'addons/gamemode/resource.toml',
  ]) {
    expect(existsSync(join(dir, file))).toBe(true);
  }
});

it('scaffolds the shipped-types pipeline into the template addon', async () => {
  const dir = target('ship-types');
  await initProject({ dir, install: false, shipTypes: true });

  const addon = join(dir, 'addons', 'gamemode');
  const entry = readFileSync(join(addon, 'types/index.d.ts'), 'utf8');
  expect(entry).toContain("export * from './generated/index.js';");

  const shared = readJson(join(addon, 'shared/package.json'));
  expect((shared['scripts'] as Record<string, string>)['types:emit']).toBe(
    'tsc -p tsconfig.build.json',
  );
  expect(readJson(join(addon, 'shared/tsconfig.build.json'))['compilerOptions']).toMatchObject({
    emitDeclarationOnly: true,
    rootDir: './src',
    outDir: '../types/generated',
  });
});

it('emits the shipped types through the package manager', async () => {
  const dir = target('ship-types-emit');
  await initProject({ dir, shipTypes: true });

  const sharedName = readJson(join(dir, 'addons', 'gamemode', 'shared', 'package.json'))['name'];
  const emit = packageManagerCalls().find((line) => line.includes('types:emit'));
  expect(emit).toBeDefined();
  expect(emit).toContain(String(sharedName));
  expect(emit).toContain('--filter');
});

it('types both realms and the example REDscript class', async () => {
  const dir = target('typing');
  await initProject({ dir, install: false });

  const addon = join(dir, 'addons', 'gamemode');
  const client = readFileSync(join(addon, 'client/src/global.d.ts'), 'utf8');
  expect(client).toContain('MpClient');
  // The class is declared once, in the shared realm, and imported here.
  expect(client).toContain("import type { TestReds } from '");
  expect(readFileSync(join(addon, 'server/src/global.d.ts'), 'utf8')).toContain('MpServer');

  const reds = readFileSync(join(addon, 'shared/src/reds.ts'), 'utf8');
  expect(reds).toContain('export interface TestReds');
  // The shared entry re-exports the shapes, which is what `types:emit` publishes.
  expect(readFileSync(join(addon, 'shared/src/index.ts'), 'utf8')).toContain(
    "export * from './reds.js';",
  );
});

it('substitutes the project name', async () => {
  const dir = target('cybermp-project');
  await initProject({ dir, install: false });

  expect(readFileSync(join(dir, 'package.json'), 'utf8')).toContain('"name": "cybermp-project"');
});

it('names the project after the directory it scaffolds into', async () => {
  const dir = target('night-city');
  await initProject({ dir, install: false });

  const manifest = readJson(join(dir, 'package.json'));
  expect(manifest['name']).toBe('night-city');
  // The package manager is asked for its version instead of guessing a pin.
  expect(manifest['packageManager']).toBe('pnpm@12.15.0');
  // The example addon follows the same unscoped naming rule as `create addon`:
  // `<project>-<addon>` for the root and `<project>-<addon>-<realm>` per realm.
  expect(readJson(join(dir, 'addons/gamemode/package.json'))['name']).toBe(
    'night-city-gamemode',
  );
  expect(readJson(join(dir, 'addons/gamemode/client/package.json'))['name']).toBe(
    'night-city-gamemode-client',
  );
  expect(readJson(join(dir, 'addons/gamemode/server/package.json'))['name']).toBe(
    'night-city-gamemode-server',
  );
  expect(readJson(join(dir, 'addons/gamemode/shared/package.json'))['name']).toBe(
    'night-city-gamemode-shared',
  );
  expect(readJson(join(dir, 'addons/gamemode/browser/package.json'))['name']).toBe(
    'night-city-gamemode-browser',
  );
  // A realm's source imports the shared package by the same generated name.
  expect(read(dir, 'addons/gamemode/client/src/index.ts')).toContain(
    "from 'night-city-gamemode-shared'",
  );
});

it('refuses to write into a non-empty directory', async () => {
  const dir = target('existing');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'keep.txt'), 'x');

  await expect(initProject({ dir, install: false })).rejects.toThrowError(
    /init\.directory-not-empty/,
  );
  // A rejected target is untouched, not partially scaffolded.
  expect(readdirSync(dir)).toEqual(['keep.txt']);
});

it('scaffolds into a non-empty directory with --force', async () => {
  const dir = target('forced');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'keep.txt'), 'x');

  await initProject({ dir, install: false, force: true });

  expect(existsSync(join(dir, 'keep.txt'))).toBe(true);
  expect(existsSync(join(dir, 'server.toml'))).toBe(true);
});

/** The workspace globs a realm-package project lists. */
const WORKSPACES = [
  'addons/*',
  'addons/*/browser',
  'addons/*/client',
  'addons/*/server',
  'addons/*/shared',
];

/** A file in the scaffolded project. */
function read(dir: string, path: string): string {
  return readFileSync(join(dir, path), 'utf8');
}

it('scaffolds a project that passes cybermp check', async () => {
  const dir = target('checked');
  await initProject({ dir, install: false });

  // The template itself ships the realm packages: no fixture may repair it.
  const result = await checkProject(dir);
  expect(result.ok).toBe(true);
  expect(result.issues.filter((issue) => issue.level === 'error')).toEqual([]);
  // No layout finding comes back from the template's real addon tree.
  expect(result.issues.filter((issue) => issue.code === 'layout.legacy')).toEqual([]);
  // The addon validator walks `file = ["./browser/**/*"]`; directories matched
  // by a broad glob are containers, not shipped files, so the check is silent
  // when the same glob also matches real files.
  expect(result.issues).toEqual([]);
});

it('treats `.` as the current directory', async () => {
  // The package directory is not empty, so the scaffold is refused — but only
  // after `.` has been resolved, and with nothing written into it.
  await expect(initProject({ dir: '.', install: false })).rejects.toThrowError(
    `\`${process.cwd()}\` is not empty`,
  );
});

it('scaffolds for bun with --pm and detects it from the lockfile', async () => {
  const dir = target('bun-project');
  await initProject({ dir, install: false, pm: 'bun' });

  const manifest = readJson(join(dir, 'package.json'));
  expect(manifest['packageManager']).toBe('bun@1.2.22');
  expect(manifest['workspaces']).toEqual(WORKSPACES);
  expect(existsSync(join(dir, 'pnpm-workspace.yaml'))).toBe(false);

  const locked = target('bun-locked');
  mkdirSync(locked, { recursive: true });
  writeFileSync(join(locked, 'bun.lock'), '{}\n');
  expect(initPackageManager(locked)).toBe('bun');
});

it('honours --pm and writes the workspace where pnpm would not', async () => {
  const dir = target('yarn-project');
  await initProject({ dir, install: false, pm: 'yarn' });

  const manifest = readJson(join(dir, 'package.json'));
  expect(manifest['packageManager']).toBe('yarn@1.22.22');
  expect(manifest['workspaces']).toEqual(WORKSPACES);
  expect(existsSync(join(dir, 'pnpm-workspace.yaml'))).toBe(false);
});

it('rejects a package manager it cannot drive', async () => {
  const dir = target('deno-project');

  await expect(initProject({ dir, install: false, pm: 'deno' })).rejects.toThrowError(
    /init\.package-manager/,
  );
  expect(existsSync(dir)).toBe(false);
});

it('rejects a template the package does not ship', async () => {
  const dir = target('missing-template');

  await expect(
    initProject({ dir, install: false, template: '../project-default' }),
  ).rejects.toThrowError(/init\.template/);
  expect(existsSync(dir)).toBe(false);
});

it('writes an example addon with a cybermp marker and build settings', async () => {
  const dir = target('marker');
  await initProject({ dir, install: false });

  const addon = readJson(join(dir, 'addons/gamemode/package.json'));
  const marker = addon['cybermp'] as Record<string, Record<string, Record<string, string>>>;
  expect(marker['resource']).toBe('gamemode');
  expect(marker['build']?.['client']?.['entry']).toBe('client/src/index.ts');
  expect(marker['build']?.['server']?.['entry']).toBe('server/src/index.ts');
  // The root is the marker plus a description: no browser build key (the
  // browser is a package the layout check discovers from its directory), no
  // dependencies, no scripts and no type packages.
  expect(addon['description']).toBe(
    'Example CyberMP addon: client, server and shared realm packages with a browser page.',
  );
  expect(Object.keys(marker['build'] ?? {}).sort()).toEqual(['client', 'server']);
  expect(addon['dependencies']).toBeUndefined();
  expect(addon['devDependencies']).toBeUndefined();
  expect(addon['scripts']).toBeUndefined();
});

it('pins the official set by default', async () => {
  const dir = target('types');
  await initProject({ dir, install: false });

  const table = readJson(TYPES_JSON) as Record<string, Record<string, string>>;
  const official = table['official'] as Record<string, string>;

  const client = readJson(join(dir, 'addons/gamemode/client/package.json'))[
    'devDependencies'
  ] as Record<string, string>;
  const server = readJson(join(dir, 'addons/gamemode/server/package.json'))[
    'devDependencies'
  ] as Record<string, string>;
  const browser = readJson(join(dir, 'addons/gamemode/browser/package.json'))[
    'devDependencies'
  ] as Record<string, string>;

  expect(client['@cybermp/client-types']).toBe(`^${official['client-types']}`);
  expect(server['@cybermp/server-types']).toBe(`^${official['server-types']}`);
  expect(browser['@cybermp/browser-types']).toBe(`^${official['browser-types']}`);
  expect(client['@cybermp-community/client-types']).toBeUndefined();
  expect(server['@cybermp-community/server-types']).toBeUndefined();
  expect(browser['@cybermp-community/browser-types']).toBeUndefined();

  // The global declaration imports exactly the package that was pinned.
  expect(read(dir, 'addons/gamemode/client/src/global.d.ts')).toContain(
    "from '@cybermp/client-types'",
  );
  expect(read(dir, 'addons/gamemode/server/src/global.d.ts')).toContain(
    "from '@cybermp/server-types'",
  );
});

it('pins one set for every realm with --types', async () => {
  const dir = target('official');
  await initProject({ dir, install: false, types: 'official' });

  const table = readJson(TYPES_JSON) as Record<string, Record<string, string>>;
  const official = table['official'] as Record<string, string>;
  const client = readJson(join(dir, 'addons/gamemode/client/package.json'))[
    'devDependencies'
  ] as Record<string, string>;
  const server = readJson(join(dir, 'addons/gamemode/server/package.json'))[
    'devDependencies'
  ] as Record<string, string>;
  const browser = readJson(join(dir, 'addons/gamemode/browser/package.json'))[
    'devDependencies'
  ] as Record<string, string>;

  expect(client['@cybermp/client-types']).toBe(`^${official['client-types']}`);
  expect(server['@cybermp/server-types']).toBe(`^${official['server-types']}`);
  expect(browser['@cybermp/browser-types']).toBe(`^${official['browser-types']}`);
  // Not a single community type package survives the official set.
  for (const manifest of [client, server, browser]) {
    expect(Object.keys(manifest).some((name) => name.startsWith('@cybermp-community/'))).toBe(
      false,
    );
  }
});

it('follows the gate for the community set', async () => {
  const table = readJson(TYPES_JSON) as Record<string, Record<string, string>>;
  const blocked = (table['blocked'] ?? {}) as Record<string, string>;
  const reasons = Object.entries(blocked);

  if (reasons.length === 0) {
    // Nothing is blocked: the community set scaffolds like any other.
    const dir = target('types-community-open');
    await initProject({ dir, install: false, types: 'community' });
    const community = table['community'] as Record<string, string>;
    const client = readJson(join(dir, 'addons/gamemode/client/package.json'))[
      'devDependencies'
    ] as Record<string, string>;
    expect(client['@cybermp-community/client-types']).toBe(`^${community['client-types']}`);
    return;
  }

  const dir = target('types-community-blocked');
  const [suffix, reason] = reasons[0] as [string, string];
  const refusal = initProject({ dir, install: false, types: 'community' });
  await expect(refusal).rejects.toThrowError(/types\.blocked/);
  // The message names the blocker and the way out of it.
  await expect(refusal).rejects.toThrowError(
    new RegExp(`types\\.blocked.*${suffix}.*--types=official`),
  );
  await expect(refusal).rejects.toThrowError(reason.slice(0, 20));
  expect(existsSync(dir)).toBe(false);
});

it('extends the package base tsconfig from every realm, not the root', async () => {
  const dir = target('tsconfig');
  await initProject({ dir, install: false });

  for (const realm of ['client', 'server', 'shared']) {
    const tsconfig = readJson(join(dir, `addons/gamemode/${realm}/tsconfig.json`));
    expect(tsconfig['extends']).toBe('@cybermp-community/resource-builder/tsconfig.base.json');
  }
  // The root tsconfig described the old single-package layout; a realm package
  // owns its config now.
  expect(existsSync(join(dir, 'tsconfig.json'))).toBe(false);
  expect(existsSync(join(dir, 'addons/gamemode/tsconfig.json'))).toBe(false);
  expect(existsSync(fileURLToPath(new URL('../tsconfig.base.json', import.meta.url)))).toBe(true);
});

it('renders the full core block', async () => {
  const dir = target('core-block');
  await initProject({ dir, install: false });
  const toml = read(dir, 'server.toml');

  expect(toml).toContain('[core.overrides]');
  expect(toml).toContain('disable_no_combat = true');
  expect(toml).toContain('ArchiveXL');
  expect(toml).toContain('default_gameplay_restrictions = true');
  expect(toml).toContain('disable_player_inventory_encumbrance = true');
  expect(toml).toContain('disable_no_combat = true');
});

it('renders dev and prod, not run', async () => {
  const dir = target('scripts');
  await initProject({ dir, install: false });
  const pkg = readJson(join(dir, 'package.json'));
  const scripts = pkg['scripts'] as Record<string, string>;

  expect(scripts['dev']).toBe('cybermp run');
  expect(scripts['prod']).toBe('cybermp run --prod');
  expect(scripts['run']).toBeUndefined();
  for (const script of ['build', 'check', 'download', 'lint']) {
    expect(scripts[script]).toBeDefined();
  }
});

it('keeps only biome and the builder at the project root', async () => {
  const dir = target('root-deps');
  await initProject({ dir, install: false });

  const devDependencies = readJson(join(dir, 'package.json'))['devDependencies'] as Record<
    string,
    string
  >;
  expect(Object.keys(devDependencies).sort()).toEqual([
    '@biomejs/biome',
    '@cybermp-community/resource-builder',
  ]);
});

it('scaffolds a realm package with its own toolchain', async () => {
  const dir = target('realm-packages');
  await initProject({ dir, install: false });

  const client = readJson(join(dir, 'addons/gamemode/client/package.json'));
  const server = readJson(join(dir, 'addons/gamemode/server/package.json'));
  const shared = readJson(join(dir, 'addons/gamemode/shared/package.json'));

  expect(client['name']).toBe('realm-packages-gamemode-client');
  expect(server['name']).toBe('realm-packages-gamemode-server');
  expect(shared['name']).toBe('realm-packages-gamemode-shared');

  expect(shared['main']).toBe('./src/index.ts');
  expect(shared['types']).toBe('./src/index.ts');

  for (const manifest of [client, server, shared]) {
    expect(manifest['private']).toBe(true);
    expect(manifest['type']).toBe('module');
    expect((manifest['scripts'] as Record<string, string>)['typecheck']).toBe('tsc --noEmit');
    expect((manifest['devDependencies'] as Record<string, string>)['typescript']).toBeDefined();
  }
  expect((server['devDependencies'] as Record<string, string>)['@types/node']).toBeDefined();
  expect((client['devDependencies'] as Record<string, string>)['@types/node']).toBeUndefined();
  expect((shared['devDependencies'] as Record<string, string>)['@types/node']).toBeUndefined();
});

it('links the shared package with the manager workspace spec', async () => {
  const specs: ReadonlyArray<readonly [string, string]> = [
    ['pnpm', 'workspace:*'],
    ['bun', 'workspace:*'],
    ['npm', '*'],
    ['yarn', '*'],
  ];

  for (const [pm, spec] of specs) {
    const dir = target(`shared-spec-${pm}`);
    await initProject({ dir, install: false, pm });

    for (const realm of ['client', 'server']) {
      const dependencies = readJson(join(dir, `addons/gamemode/${realm}/package.json`))[
        'dependencies'
      ] as Record<string, string>;
      expect(dependencies[`shared-spec-${pm}-gamemode-shared`]).toBe(spec);
    }
  }
});

it('renders the recursive typecheck script the manager understands', async () => {
  const forms: ReadonlyArray<readonly [string, string]> = [
    ['pnpm', 'pnpm -r --if-present run typecheck'],
    ['npm', 'npm run typecheck --workspaces --if-present'],
    ['bun', "bun run --filter '*' typecheck"],
    ['yarn', 'yarn workspaces run typecheck'],
  ];

  for (const [pm, form] of forms) {
    const dir = target(`typecheck-${pm}`);
    await initProject({ dir, install: false, pm });
    const scripts = readJson(join(dir, 'package.json'))['scripts'] as Record<string, string>;
    expect(scripts['typecheck']).toBe(form);
  }
});

it('picks the yarn typecheck form from the major init pins', async () => {
  const classic = target('yarn-classic');
  await initProject({ dir: classic, install: false, pm: 'yarn' });
  const classicScripts = readJson(join(classic, 'package.json'))['scripts'] as Record<
    string,
    string
  >;
  expect(classicScripts['typecheck']).toBe('yarn workspaces run typecheck');

  // Berry is a different manager: the fake on PATH decides the major init pins.
  const berryBin = join(TEMP, 'bin-berry');
  writeFakeBinary(berryBin, 'yarn', fakePackageManager('yarn', '4.9.1'));
  const restore = prependToPath(berryBin);
  try {
    const berry = target('yarn-berry');
    await initProject({ dir: berry, install: false, pm: 'yarn' });
    const manifest = readJson(join(berry, 'package.json'));
    expect(manifest['packageManager']).toBe('yarn@4.9.1');
    expect((manifest['scripts'] as Record<string, string>)['typecheck']).toBe(
      'yarn workspaces foreach -A run typecheck',
    );
  } finally {
    restore();
  }
});

it('lists every workspace glob where the manager reads it', async () => {
  const pnpmDir = target('workspaces-pnpm');
  await initProject({ dir: pnpmDir, install: false });

  const yaml = read(pnpmDir, 'pnpm-workspace.yaml');
  for (const pattern of WORKSPACES) {
    expect(yaml).toContain(`- "${pattern}"`);
  }
  expect(yaml).toContain('allowBuilds:');
  expect(readJson(join(pnpmDir, 'package.json'))['workspaces']).toBeUndefined();

  const npmDir = target('workspaces-npm');
  await initProject({ dir: npmDir, install: false, pm: 'npm' });
  expect(readJson(join(npmDir, 'package.json'))['workspaces']).toEqual(WORKSPACES);
  expect(existsSync(join(npmDir, 'pnpm-workspace.yaml'))).toBe(false);
});

it('materializes the chosen browser flavor and CEF manifest lines', async () => {
  const dir = target('browser-vue');
  await initProject({ dir, install: false, browser: 'vue' });

  const browser = readJson(join(dir, 'addons/gamemode/browser/package.json'));
  expect(read(dir, 'addons/gamemode/browser/package.json')).toContain('"vue"');
  expect(browser['name']).toBe('browser-vue-gamemode-browser');

  const manifest = read(dir, 'addons/gamemode/resource.toml');
  expect(manifest).toContain('cef_url = "./browser/index.html"');
  expect(manifest).toContain('file = ["./browser/**/*", "./assets/**/*"]');
});

it('ships the REDscript example and wires it into the client', async () => {
  const dir = target('reds');
  await initProject({ dir, install: false });

  const reds = read(dir, 'addons/gamemode/assets/reds/TestReds.reds');
  expect(reds).toContain('public class TestReds');

  const client = read(dir, 'addons/gamemode/client/src/index.ts');
  expect(client).toContain('mp.game.onGameLoaded');
  expect(client).toContain('mp.game?.TestReds?.Hello?.()');
  expect(client).not.toContain('resourceStart');
});

it('replaces the previous flavor on a --force scaffold', async () => {
  const dir = target('browser-switch');
  const browserDir = join(dir, 'addons/gamemode/browser');
  await initProject({ dir, install: false, browser: 'vue' });
  expect(existsSync(join(browserDir, 'src/App.vue'))).toBe(true);

  await initProject({ dir, install: false, browser: 'react', force: true });

  // The stale flavor is gone, not left beside the new one.
  expect(existsSync(join(browserDir, 'src/App.vue'))).toBe(false);
  expect(existsSync(join(browserDir, 'src/App.tsx'))).toBe(true);

  const browser = readJson(join(browserDir, 'package.json'));
  expect(browser['name']).toBe('browser-switch-gamemode-browser');
  expect((browser['scripts'] as Record<string, string>)['typecheck']).toBe('tsc --noEmit');
  expect((browser['dependencies'] as Record<string, string>)['react']).toBeDefined();
  expect(
    (browser['devDependencies'] as Record<string, string>)['@vitejs/plugin-react'],
  ).toBeDefined();
});

it('defaults to the html browser flavor', async () => {
  const dir = target('browser-default');
  await initProject({ dir, install: false });

  const browser = readJson(join(dir, 'addons/gamemode/browser/package.json'));
  expect(browser['name']).toBe('browser-default-gamemode-browser');
  // Vanilla TypeScript: no framework dependency.
  expect(browser['dependencies']).toBeUndefined();
  expect(read(dir, 'addons/gamemode/resource.toml')).toContain('cef_url');
});

it('omits the browser realm with --no-browser', async () => {
  const dir = target('browser-none');
  await initProject({ dir, install: false, browser: false });

  expect(existsSync(join(dir, 'addons/gamemode/browser'))).toBe(false);
  const manifest = read(dir, 'addons/gamemode/resource.toml');
  expect(manifest).not.toContain('cef_url');
  expect(manifest).not.toContain('./browser/**/*');
  // The REDscript example still ships without a browser realm.
  expect(manifest).toContain('file = ["./assets/**/*"]');
  // The remaining realms still pass the layout check.
  const result = await checkProject(dir);
  expect(result.issues).toEqual([]);
});

it('ignores every generated directory in biome', async () => {
  const dir = target('biome');
  await initProject({ dir, install: false });

  const config = readJson(join(dir, 'biome.json'));
  const files = config['files'] as Record<string, unknown>;
  expect(files['includes']).toEqual([
    '**',
    '!**/resources',
    '!**/.cybermp',
    '!**/dist',
    '!**/logs',
    '!**/crashdumps',
    '!**/cache',
    '!**/mp',
  ]);
});

it('drops the lint wiring with --no-lint', async () => {
  const dir = target('no-lint');
  await initProject({ dir, install: false, lint: false });

  expect(existsSync(join(dir, 'biome.json'))).toBe(false);
  const pkg = readJson(join(dir, 'package.json'));
  expect((pkg['scripts'] as Record<string, string>)['lint']).toBeUndefined();
  expect(
    (pkg['devDependencies'] as Record<string, string>)['@biomejs/biome'],
  ).toBeUndefined();
});

it('installs dependencies with the detected package manager', async () => {
  const dir = target('installed');
  const report = await initProject({ dir });

  expect(report.installed).toBe(true);
  expect(report.packageManager).toBe('pnpm');
  expect(packageManagerCalls()).toContain(`pnpm\t${dir}\tinstall`);
});

it('skips the package manager with --no-install', async () => {
  const dir = target('no-install');
  const report = await initProject({ dir, install: false });

  expect(report.installed).toBe(false);
  expect(packageManagerCalls().filter((call) => call.includes('\tinstall'))).toEqual([]);
});

it('prints the next steps', async () => {
  const dir = target('next-steps');
  const report = await initProject({ dir, install: false });
  const text = initNextSteps(report);

  for (const step of ['cybermp download', 'cybermp build', 'cybermp run']) {
    expect(text).toContain(step);
  }
  expect(text).toContain('pnpm install');
});

it('prints the next steps without a type-set note', async () => {
  const dir = target('next-steps-note');
  const report = await initProject({ dir, install: false });
  const text = initNextSteps(report);

  // The default pins the official set for every realm, so nothing is substituted.
  expect(text).not.toContain('blocked by the typecheck gate');
  expect(initNextSteps(report)).not.toContain('@cybermp-community/');
});

it('refuses --types=none: the project template always carries typed addons', async () => {
  const dir = target('types-none');

  await expect(initProject({ dir, install: false, types: 'none' })).rejects.toThrowError(
    /init\.types.*create addon/,
  );
  expect(existsSync(dir)).toBe(false);
});

it('renders dotfiles from underscore names in the template', async () => {
  const src = join(TEMP, 'template-dots');
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, '_gitignore'), 'node_modules/\n');
  const dest = join(TEMP, 'rendered-dots');

  await renderTemplate(src, dest, {});

  expect(readFileSync(join(dest, '.gitignore'), 'utf8')).toBe('node_modules/\n');
});

it('refuses a template token it has no value for', async () => {
  const src = join(TEMP, 'template-token');
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, 'README.md'), '# __PROJECT_NAME__ of __MISSING__\n');

  // A token that reaches a generated project is a broken scaffold, so the
  // render fails instead of shipping `__MISSING__` to the user.
  await expect(renderTemplate(src, join(TEMP, 'rendered-token'), { PROJECT_NAME: 'x' })).rejects
    .toThrowError(/init\.template-invalid/);
});

/**
 * A package manager stand-in: records every call, answers `--version` with the
 * version it pretends to be, and otherwise exits 0 without installing anything.
 */
function fakePackageManager(name: string, version: string): string {
  return `const { appendFileSync } = require('node:fs');

const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_PM_LOG, '${name}\\t' + process.cwd() + '\\t' + args.join(' ') + '\\n');

if (args.length === 1 && args[0] === '--version') {
  process.stdout.write('${version}\\n');
  process.exit(0);
}

process.exit(0);
`;
}
