import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { ResolvedAddon } from '../src/addons/types.js';
import { buildLocalAddon } from '../src/build/local.js';
import type { ProjectConfig } from '../src/config.js';
import { prependToPath, writeFakeBinary } from './fixtures/fakeBinary.js';
import { ensureRealmPackages } from './fixtures/realmLayout.js';

const BUILD_DIR = realpathSync(fileURLToPath(new URL('./fixtures/project-build', import.meta.url)));

/** Temp scratch root: the output dir and writable copies of the fixtures. */
let ROOT: string;
let OUT: string;

beforeEach(() => {
  ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'cybermp-build-')));
  OUT = join(ROOT, 'out');
});

afterEach(() => {
  // Windows can hold a handle on a directory a timed-out child just left, so a
  // single removal can fail with EBUSY/EPERM. Retry briefly instead of failing
  // the test on cleanup.
  rmSync(ROOT, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

function sourceAddon(dir: string, name: string): ResolvedAddon {
  // The committed `project-build` fixtures predate the realm split: build a
  // writable copy with the realm manifests the layout now requires.
  const addonDir = dir === BUILD_DIR ? copiedFixture(name) : join(dir, name);
  return {
    name,
    dir: addonDir,
    version: '0.0.0',
    source: 'local',
    requires: [],
    kind: 'source',
  };
}

/**
 * A writable copy of a fixture, for builds whose command writes into its own
 * directory (a `dist/`, a pid file). Building the committed copy would leave
 * those behind in the working tree.
 */
function copiedAddon(name: string): ResolvedAddon {
  return sourceAddon(BUILD_DIR, name);
}

/** Copy one committed fixture addon into the scratch tree and migrate it. */
function copiedFixture(name: string): string {
  const target = join(ROOT, 'addons', name);
  cpSync(join(BUILD_DIR, name), target, { recursive: true });
  ensureRealmPackages(target);
  return target;
}

function config(): ProjectConfig {
  return {
    root: BUILD_DIR,
    resourcesDir: OUT,
    workDir: join(BUILD_DIR, '.cybermp'),
    addons: {
      local: ['addons/*'],
      order: [],
      overrides: {},
      disabled: [],
      extraResources: [],
    },
    redscripts: {
      enabled: true,
      compilerVersion: '0.5.31',
      baseline: 'core',
      output: 'final_redscripts',
    },
    server: { platforms: ['linux'] },
  };
}

it('bundles client and server entries into the output dir', async () => {
  await buildLocalAddon(sourceAddon(BUILD_DIR, 'hud'), OUT, config());
  const client = readFileSync(join(OUT, 'hud/client.js'), 'utf8');
  expect(client).toContain('Client initialized');
  expect(readFileSync(join(OUT, 'hud/server.js'), 'utf8')).toContain('Server initialized');
});

it('skips entries that do not exist', async () => {
  await buildLocalAddon(sourceAddon(BUILD_DIR, 'serveronly'), OUT, config());
  expect(existsSync(join(OUT, 'serveronly/client.js'))).toBe(false);
});

it('honours a custom entry from the addon package', async () => {
  await buildLocalAddon(sourceAddon(BUILD_DIR, 'custom'), OUT, config());
  expect(existsSync(join(OUT, 'custom/server.js'))).toBe(true);
});

it('copies static browser files when no build command exists', async () => {
  await buildLocalAddon(sourceAddon(BUILD_DIR, 'static'), OUT, config());
  expect(existsSync(join(OUT, 'static/browser/index.html'))).toBe(true);
});

it('fails with a clear code when the browser build command fails', async () => {
  await expect(buildLocalAddon(sourceAddon(BUILD_DIR, 'badbrowser'), OUT, config()))
    .rejects.toThrowError(/build\.browser-failed/);
});

it('copies the built dist instead of the source browser directory', async () => {
  await buildLocalAddon(copiedAddon('web'), OUT, config());
  expect(readFileSync(join(OUT, 'web/browser/index.html'), 'utf8')).toContain('built by the addon');
  expect(existsSync(join(OUT, 'web/browser/only-source.txt'))).toBe(false);
});

it('substitutes define values into the bundle', async () => {
  await buildLocalAddon(sourceAddon(BUILD_DIR, 'custom'), OUT, config());
  const server = readFileSync(join(OUT, 'custom/server.js'), 'utf8');
  expect(server).toContain('custom');
  expect(server).not.toContain('CUSTOM_BUILD');
});

it('writes a source map when the addon asks for one', async () => {
  await buildLocalAddon(sourceAddon(BUILD_DIR, 'mapped'), OUT, config());
  expect(existsSync(join(OUT, 'mapped/client.js'))).toBe(true);
  expect(existsSync(join(OUT, 'mapped/client.js.map'))).toBe(true);
});

it('fails when the browser command succeeds without producing dist', async () => {
  await expect(buildLocalAddon(sourceAddon(BUILD_DIR, 'nodist'), OUT, config()))
    .rejects.toThrowError(/build\.browser-dist[\s\S]*nodist[\\/]browser[\\/]dist/);
});

it('runs scripts.build through the package manager the app declares', async () => {
  // A browser app that only names pnpm by lockfile: the command must be
  // `pnpm run build`, not the npm default. The fake binary on PATH proves which
  // one the build actually spawned.
  const addonDir = join(ROOT, 'addons', 'pnpmbrowser');
  mkdirSync(join(addonDir, 'browser'), { recursive: true });
  writeFileSync(
    join(addonDir, 'package.json'),
    `${JSON.stringify({
      name: '@acme/pnpmbrowser',
      version: '1.0.0',
      cybermp: { resource: 'pnpmbrowser' },
    })}\n`,
  );
  writeFileSync(join(addonDir, 'resource.toml'), 'author = "acme"\n');
  writeFileSync(
    join(addonDir, 'browser/package.json'),
    `${JSON.stringify({ name: 'ui', scripts: { build: 'node build.mjs' } })}\n`,
  );
  writeFileSync(join(addonDir, 'browser/pnpm-lock.yaml'), 'lockfileVersion: 9\n');

  const bin = join(ROOT, 'bin');
  mkdirSync(bin, { recursive: true });
  const log = join(ROOT, 'pm.log');
  writeFakeBinary(
    bin,
    'pnpm',
    `const { appendFileSync, mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n');
mkdirSync('dist', { recursive: true });
writeFileSync(join('dist', 'index.html'), '<!doctype html><title>pnpm</title>\\n');
`,
  );

  const restorePath = prependToPath(bin);
  try {
    await buildLocalAddon(sourceAddon(join(ROOT, 'addons'), 'pnpmbrowser'), OUT, config());
  } finally {
    restorePath();
  }

  expect(readFileSync(join(OUT, 'pnpmbrowser/browser/index.html'), 'utf8')).toContain('pnpm');
  expect(readFileSync(log, 'utf8')).toContain('run build');
}, 15_000);

it('kills a browser build command that exceeds its timeout', async () => {
  await expect(buildLocalAddon(sourceAddon(BUILD_DIR, 'slow'), OUT, config()))
    .rejects.toThrowError(/addon `[^`]*slow`\) timed out after 200 ms/);
}, 15_000);

// Windows has no process groups: killing the shell leaves the grandchildren it
// started alive, so "the tree is gone" is a POSIX-only assertion.
it.skipIf(process.platform === 'win32')(
  'does not settle a timed-out build while its process tree still runs',
  async () => {
    const addon = copiedAddon('stubborn');

    await expect(buildLocalAddon(addon, OUT, config())).rejects.toThrowError(
      /timed out after 500 ms/,
    );

    const pid = Number(readFileSync(join(addon.dir, 'browser/grandchild.pid'), 'utf8').trim());
    expect(Number.isInteger(pid)).toBe(true);
    expect(() => process.kill(pid, 0)).toThrow();
  },
  15_000,
);
