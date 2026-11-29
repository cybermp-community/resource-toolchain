/**
 * `cybermp pack` — one source addon assembled into a publishable prebuilt
 * package directory.
 *
 * The tests build a throwaway project on disk (a local `hud` source addon with
 * client/server entries, a `.reds` source and a data asset, plus a prebuilt
 * addon) and assert on what the pack actually left behind: the distribution
 * `package.json`, the file list, the validator's verdict, and that the project
 * tree itself — `resources/`, `server.toml`, the lock file, the build record —
 * was never touched.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { validateAddon } from '@cybermp-community/addon';
import { packAddon, type PackReport } from '../src/commands/pack.js';
import { prependToPath, writeFakeBinary } from './fixtures/fakeBinary.js';

/** The scratch project every test packs from. */
let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'cybermp-pack-')));
  writeProject(root);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

it('packs a source addon into a valid prebuilt package', async () => {
  const report = await packAddon(root, 'hud');
  const pkg = readPackage(report.dir);

  expect(report.dir).toBe(join(root, '.cybermp', 'pack', 'hud'));
  expect(pkg['private']).toBeUndefined();
  expect(pkg['cybermp']).toEqual({ resource: 'hud', build: false });
  expect(pkg['files']).toEqual(expect.arrayContaining(['resource.toml', 'client.js']));
  expect(pkg['type']).toBe('module');
  expect(pkg['scripts']).toBeUndefined();
  expect(pkg['dependencies']).toBeUndefined();
  expect(pkg['name']).toBe('@acme/cybermp-hud');
  expect(pkg['version']).toBe('1.1.0');
  expect(pkg['description']).toBe('Heads-up display for the pack tests.');

  // The staging tree and its now-empty parent are gone.
  expect(existsSync(join(root, '.cybermp', 'pack', '.staging'))).toBe(false);

  const validation = await validateAddon(report.dir, { kind: 'prebuilt' });
  expect(validation.issues).toEqual([]);
  expect(validation.ok).toBe(true);
});

it('ships redscript sources and data assets', async () => {
  const report = await packAddon(root, 'hud');
  const pkg = readPackage(report.dir);

  expect(report.files).toEqual(
    expect.arrayContaining(['scripts/hud.reds', 'data/table.json', 'server.js']),
  );
  expect(pkg['files']).toEqual(expect.arrayContaining(['scripts/hud.reds', 'data/table.json']));
  expect(existsSync(join(report.dir, 'scripts/hud.reds'))).toBe(true);
  expect(existsSync(join(report.dir, 'data/table.json'))).toBe(true);
  // The file list is the produced tree, not the source tree: no realm sources,
  // no package marker of the source addon, no build leftovers.
  expect(report.files).not.toContain('client/src/index.ts');
  expect(report.files).not.toContain('package.json');
  expect(report.files).toEqual(readPackage(report.dir)['files']);
});

it('omits the description when the addon package has none', async () => {
  const pkgFile = join(root, 'addons', 'hud', 'package.json');
  const pkg = JSON.parse(readFileSync(pkgFile, 'utf8')) as Record<string, unknown>;
  delete pkg['description'];
  writeFileSync(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`);

  const report = await packAddon(root, 'hud');
  expect('description' in readPackage(report.dir)).toBe(false);
});

it('refuses a prebuilt addon', async () => {
  await expect(packAddon(root, 'installed')).rejects.toMatchObject({ code: 'pack.not-source' });
});

it('refuses an addon name that matches nothing', async () => {
  await expect(packAddon(root, 'ghost')).rejects.toMatchObject({ code: 'pack.unknown-addon' });
});

it('writes nothing outside the pack directory and leaves the project alone', async () => {
  const serverToml = readFileSync(join(root, 'server.toml'), 'utf8');

  await packAddon(root, 'hud');

  expect(readFileSync(join(root, 'server.toml'), 'utf8')).toBe(serverToml);
  expect(existsSync(join(root, 'resources'))).toBe(false);
  expect(existsSync(join(root, 'cybermp.lock.json'))).toBe(false);
  expect(existsSync(join(root, '.cybermp', 'built.json'))).toBe(false);
  expect(existsSync(join(root, '.cybermp', '.addons.json'))).toBe(false);
});

it('prints the package without writing with --dry-run', async () => {
  const report = await packAddon(root, 'hud', { dryRun: true });

  expect(report.dir).toBe(join(root, '.cybermp', 'pack', 'hud'));
  expect(existsSync(report.dir)).toBe(false);
  expect(existsSync(join(root, '.cybermp', 'pack', '.staging'))).toBe(false);
  expect(existsSync(join(root, 'resources'))).toBe(false);
  expect(report.files).toEqual(expect.arrayContaining(['resource.toml', 'client.js']));
  expect(report.packageJson['files']).toEqual(report.files);
  expect(report.packageJson['cybermp']).toEqual({ resource: 'hud', build: false });
});

it('moves the package to --out instead of the work directory', async () => {
  const out = join(root, 'dist', 'hud-package');
  const report = await packAddon(root, 'hud', { out });

  expect(report.dir).toBe(out);
  expect(existsSync(join(out, 'resource.toml'))).toBe(true);
  expect(existsSync(join(root, '.cybermp', 'pack', 'hud'))).toBe(false);
  expect(report.files).toContain('client.js');
});

it('replaces a previous package instead of merging into it', async () => {
  const first = await packAddon(root, 'hud');
  writeFileSync(join(first.dir, 'stale.txt'), 'from an older pack\n');

  const second = await packAddon(root, 'hud');

  expect(existsSync(join(second.dir, 'stale.txt'))).toBe(false);
  expect(existsSync(join(second.dir, 'client.js'))).toBe(true);
});

it('fails before keeping output when a referenced file is missing', async () => {
  await expect(packAddon(root, 'broken')).rejects.toMatchObject({ code: 'pack.missing' });

  expect(existsSync(join(root, '.cybermp', 'pack', 'broken'))).toBe(false);
  expect(existsSync(join(root, '.cybermp', 'pack', '.staging', 'broken'))).toBe(false);
});

it('packs a tarball with the project package manager', async () => {
  const bin = join(root, 'bin');
  const log = join(root, 'pm.log');
  writeFakeBinary(
    bin,
    'npm',
    `const { writeFileSync } = require('node:fs');
writeFileSync(${JSON.stringify(log)}, JSON.stringify({
  cwd: process.cwd(),
  args: process.argv.slice(2),
}));
writeFileSync('hud-1.1.0.tgz', 'tarball');
`,
  );

  const restore = prependToPath(bin);
  let report: PackReport;
  try {
    report = await packAddon(root, 'hud', { name: 'hud', tarball: true });
  } finally {
    restore();
  }

  expect(report.dir).toBe(join(root, '.cybermp', 'pack', 'hud'));
  expect(report.tarball).toBe(join(report.dir, 'hud-1.1.0.tgz'));
  expect(existsSync(report.tarball ?? '')).toBe(true);
  const pkg = readPackage(report.dir);
  expect(pkg['name']).toBe('hud');
  expect(JSON.parse(readFileSync(log, 'utf8'))).toEqual({ cwd: report.dir, args: ['pack'] });
}, 20_000);

/** The distribution `package.json` of a packed directory. */
function readPackage(dir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, unknown>;
}

/** A project with the `hud`, `installed` and `broken` addons. */
function writeProject(dir: string): void {
  writeJson(join(dir, 'cybermp.config.json'), {
    addons: { local: ['addons/*'] },
    redscripts: { enabled: false },
  });
  writeText(join(dir, 'server.toml'), 'tcp_host = "0.0.0.0:7777"\n\nresources = []\n');

  writeAddon(dir, 'hud', {
    packageName: '@acme/cybermp-hud',
    description: 'Heads-up display for the pack tests.',
    manifest: [
      'client_script = ["./client.js"]',
      'server_script = ["./server.js"]',
      'file = ["scripts/*.reds", "data/*.json"]',
      '',
      'author = "pack tests"',
      'version = "1.1.0"',
      '',
    ].join('\n'),
    files: {
      'client/src/index.ts': "// client entry\nconsole.log('hud client');\nexport {};\n",
      'server/src/index.ts': "// server entry\nconsole.log('hud server');\nexport {};\n",
      'scripts/hud.reds': 'module HUD\n',
      'data/table.json': '{"rows":[]}\n',
    },
  });

  writeAddon(dir, 'installed', {
    version: '2.0.0',
    prebuilt: true,
    manifest: 'file = ["./data.json"]\n',
    files: { 'data.json': '{}\n' },
  });

  writeAddon(dir, 'broken', {
    manifest: 'client_script = ["./client.js"]\n',
  });
}

interface AddonFixture {
  packageName?: string;
  version?: string;
  description?: string;
  manifest: string;
  files?: Record<string, string>;
  prebuilt?: boolean;
}

/** One local addon on disk: `package.json`, `resource.toml` and its sources. */
function writeAddon(project: string, name: string, fixture: AddonFixture): void {
  const addonDir = join(project, 'addons', name);
  const marker: Record<string, unknown> = { resource: name };
  if (fixture.prebuilt === true) marker['build'] = false;

  writeJson(join(addonDir, 'package.json'), {
    name: fixture.packageName ?? `@acme/cybermp-${name}`,
    version: fixture.version ?? '1.1.0',
    private: true,
    ...(fixture.description === undefined ? {} : { description: fixture.description }),
    cybermp: marker,
  });
  writeText(join(addonDir, 'resource.toml'), fixture.manifest);

  for (const [relative, text] of Object.entries(fixture.files ?? {})) {
    writeText(join(addonDir, relative), text);
  }
}

function writeJson(file: string, value: unknown): void {
  writeText(file, `${JSON.stringify(value, null, 2)}\n`);
}

function writeText(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}
