/**
 * Browser builds dispatched by the project's package manager, and the
 * `--verbose` output of the browser build command.
 *
 * A generated project keeps its `packageManager`/lockfile at the workspace
 * root; the generated browser package declares neither. The browser build must
 * therefore fall back to the project root before the npm default, while a
 * browser-local declaration or lockfile still wins. These tests use a
 * throwaway copy of `project-basic` and cross-platform manager shims, so they
 * do not need a real pnpm/npm install and never touch the network.
 */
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
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedAddon } from '../src/addons/types.js';
import { buildProject } from '../src/build/index.js';
import { buildLocalAddon } from '../src/build/local.js';
import { createAddon } from '../src/commands/create.js';
import { packAddon } from '../src/commands/pack.js';
import type { ProjectConfig } from '../src/config.js';
import type { ProgressReporter } from '../src/progress.js';
import { prependToPath, writeFakeBinary } from './fixtures/fakeBinary.js';
import { ensureProjectRealmPackages } from './fixtures/realmLayout.js';

const PROJECT_BASIC = fileURLToPath(new URL('./fixtures/project-basic', import.meta.url));

const created: string[] = [];

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** A writable copy of `project-basic` with the realm packages layout wants. */
function copyProject(label: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `cybermp-browser-dispatch-${label}-`)));
  cpSync(PROJECT_BASIC, dir, { recursive: true, verbatimSymlinks: true });
  ensureProjectRealmPackages(dir);
  created.push(dir);
  return dir;
}

/** Declare the project manager the way a generated workspace does. */
function writeProjectManager(root: string, manager: 'npm' | 'pnpm'): void {
  writeFileSync(
    join(root, 'package.json'),
    `${JSON.stringify(
      { name: 'night-city', private: true, packageManager: `${manager}@1.0.0` },
      null,
      2,
    )}\n`,
  );
}

/** A browser package with a build script and, optionally, its own manager state. */
function writeBrowser(
  root: string,
  options: { manager?: 'npm' | 'pnpm'; lockfile?: string } = {},
): void {
  const dir = join(root, 'addons', 'hud', 'browser');
  mkdirSync(dir, { recursive: true });
  const manifest: Record<string, unknown> = {
    name: 'hud-browser',
    private: true,
    scripts: { build: 'node build.mjs' },
  };
  if (options.manager !== undefined) manifest['packageManager'] = `${options.manager}@1.0.0`;
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  if (options.lockfile !== undefined) writeFileSync(join(dir, options.lockfile), '');
}

/** Shims for both managers, so a wrong dispatch is observed instead of masked. */
function installShims(
  root: string,
  chatter = false,
): { bin: string; logs: Record<string, string> } {
  const bin = join(root, 'bin');
  const logs: Record<string, string> = {
    npm: join(root, 'npm.log'),
    pnpm: join(root, 'pnpm.log'),
  };
  for (const manager of ['npm', 'pnpm'] as const) {
    writeFakeBinary(
      bin,
      manager,
      `const { appendFileSync, mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logs[manager])}, args.join(' ') + '\\n');
mkdirSync('dist', { recursive: true });
writeFileSync(join('dist', 'index.html'), '<!doctype html><title>${manager}</title>\\n');
${
  chatter
    ? `process.stdout.write('out-one\\nout-');
process.stdout.write('two-ü');
process.stderr.write('err-one\\nerr-two\\n');`
    : ''
}
`,
    );
  }
  return { bin, logs };
}

/** A `ProgressReporter` that records `trace` lines and ignores stages. */
function recorder(): { progress: ProgressReporter; lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    progress: {
      stage() {},
      update() {},
      done() {},
      fail() {},
      trace(line) {
        lines.push(line);
      },
    },
  };
}

/** The config `buildProject` would hand to {@link buildLocalAddon}. */
function projectConfig(root: string): ProjectConfig {
  return {
    root,
    resourcesDir: join(root, 'resources'),
    workDir: join(root, '.cybermp'),
    addons: {
      local: ['addons/*'],
      order: [],
      overrides: {},
      disabled: [],
      extraResources: [],
    },
    redscripts: {
      enabled: false,
      compilerVersion: '0.5.31',
      baseline: 'core',
      output: 'final_redscripts',
    },
    server: { platforms: ['linux'] },
  };
}

function hudAddon(root: string): ResolvedAddon {
  return {
    name: 'hud',
    dir: join(root, 'addons', 'hud'),
    version: '1.1.0',
    source: 'local',
    requires: ['gamemode'],
    kind: 'source',
  };
}

/** Run one build through `buildLocalAddon` with the shims on PATH. */
async function buildWithShims(root: string, bin: string): Promise<void> {
  const restore = prependToPath(bin);
  try {
    await buildLocalAddon(hudAddon(root), projectConfig(root).resourcesDir, projectConfig(root));
  } finally {
    restore();
  }
}

describe('browser package manager dispatch', () => {
  it.each(['pnpm', 'npm'] as const)('builds a generated browser package with %s', async (manager) => {
    const root = copyProject(`${manager}-project`);
    writeProjectManager(root, manager);
    await createAddon({ dir: root, name: 'web', realms: ['browser'], types: 'none', install: false });
    const { bin, logs } = installShims(root);
    const restore = prependToPath(bin);
    try {
      await buildProject(root, {});
    } finally {
      restore();
    }

    const otherManager = manager === 'pnpm' ? 'npm' : 'pnpm';
    expect(readFileSync(logs[manager] ?? '', 'utf8')).toBe('run build\n');
    expect(existsSync(logs[otherManager] ?? '')).toBe(false);
    expect(readFileSync(join(root, 'resources/web/browser/index.html'), 'utf8')).toContain(manager);
  });

  it('falls back to the project lockfile when no packageManager is declared', async () => {
    const root = copyProject('pnpm-lock-project');
    writeFileSync(join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
    writeBrowser(root);
    const { bin, logs } = installShims(root);
    await buildWithShims(root, bin);

    expect(readFileSync(logs['pnpm'] ?? '', 'utf8')).toBe('run build\n');
    expect(existsSync(logs['npm'] ?? '')).toBe(false);
  });

  it('keeps a browser-local packageManager over the project manager', async () => {
    const root = copyProject('local-manager');
    writeProjectManager(root, 'pnpm');
    writeBrowser(root, { manager: 'npm' });
    const { bin, logs } = installShims(root);
    await buildWithShims(root, bin);

    expect(readFileSync(logs['npm'] ?? '', 'utf8')).toBe('run build\n');
    expect(existsSync(logs['pnpm'] ?? '')).toBe(false);
  });

  it('keeps a browser-local lockfile over the project manager', async () => {
    const root = copyProject('local-lock');
    writeProjectManager(root, 'pnpm');
    writeBrowser(root, { lockfile: 'package-lock.json' });
    const { bin, logs } = installShims(root);
    await buildWithShims(root, bin);

    expect(readFileSync(logs['npm'] ?? '', 'utf8')).toBe('run build\n');
    expect(existsSync(logs['pnpm'] ?? '')).toBe(false);
  });

  it('defaults to npm when neither the browser nor the project declares a manager', async () => {
    const root = copyProject('default-npm');
    writeBrowser(root);
    const { bin, logs } = installShims(root);
    await buildWithShims(root, bin);

    expect(readFileSync(logs['npm'] ?? '', 'utf8')).toBe('run build\n');
    expect(existsSync(logs['pnpm'] ?? '')).toBe(false);
  });
});

describe('browser build --verbose', () => {
  it('streams both child streams as whole traced lines and keeps stdout clean', async () => {
    const root = copyProject('verbose');
    writeProjectManager(root, 'pnpm');
    writeBrowser(root);
    const { bin } = installShims(root, true);
    const { progress, lines } = recorder();
    const stdout = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation((() => true) as typeof process.stdout.write);

    const restore = prependToPath(bin);
    try {
      await buildLocalAddon(hudAddon(root), projectConfig(root).resourcesDir, projectConfig(root), {
        verbose: true,
        progress,
      });
    } finally {
      restore();
    }

    // Both streams share stderr, so their interleaving is up to the OS; each
    // stream's own lines must arrive whole and in order, including the flushed
    // partial UTF-8 line.
    expect(lines.filter((line) => line.startsWith('out-'))).toEqual(['out-one', 'out-two-ü']);
    expect(lines.filter((line) => line.startsWith('err-'))).toEqual(['err-one', 'err-two']);
    const printed = stdout.mock.calls.map((call) => String(call[0])).join('');
    expect(printed).not.toContain('out-one');
    expect(printed).not.toContain('err-one');
  });

  it('keeps streaming useful and reports the error tail when the command fails', async () => {
    const root = copyProject('verbose-fail');
    writeProjectManager(root, 'npm');
    writeBrowser(root);
    const bin = join(root, 'bin');
    writeFakeBinary(
      bin,
      'npm',
      `process.stderr.write('first-line\\nfatal-tail-Ω\\n');
process.exitCode = 1;
`,
    );
    const { progress, lines } = recorder();

    const restore = prependToPath(bin);
    let failure: unknown;
    try {
      await buildLocalAddon(hudAddon(root), projectConfig(root).resourcesDir, projectConfig(root), {
        verbose: true,
        progress,
      });
    } catch (error) {
      failure = error;
    } finally {
      restore();
    }

    expect(failure).toMatchObject({ code: 'build.browser-failed' });
    expect(String((failure as Error).message)).toContain('fatal-tail-Ω');
    expect(lines).toEqual(['first-line', 'fatal-tail-Ω']);
  });

  it('forwards --verbose to the browser build pack runs', async () => {
    const root = copyProject('pack-verbose');
    writeProjectManager(root, 'pnpm');
    writeBrowser(root);
    const { bin, logs } = installShims(root, true);
    const { progress, lines } = recorder();

    const restore = prependToPath(bin);
    try {
      await packAddon(root, 'hud', { verbose: true, progress });
    } finally {
      restore();
    }

    expect(readFileSync(logs['pnpm'] ?? '', 'utf8')).toBe('run build\n');
    expect(lines.filter((line) => line.startsWith('out-'))).toEqual(['out-one', 'out-two-ü']);
    expect(lines.filter((line) => line.startsWith('err-'))).toEqual(['err-one', 'err-two']);
  });
});
