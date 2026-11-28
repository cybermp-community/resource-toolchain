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
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
import { checkProject } from '../src/check.js';
import { initNextSteps, initPackageManager, initProject } from '../src/commands/init.js';
import { renderTemplate } from '../src/scaffold/render.js';

/** The type table `init` pins the community packages from. */
const TYPES_JSON = fileURLToPath(new URL('../templates/types.json', import.meta.url));

/** Versions the fake package managers report from `--version`. */
const PM_VERSIONS: Record<string, string> = {
  pnpm: '12.15.0',
  npm: '11.6.0',
  yarn: '1.22.22',
  bun: '1.2.22',
};

const INITIAL_PATH = process.env.PATH;

let TEMP: string;
let FAKE_PM_LOG: string;

beforeAll(async () => {
  TEMP = mkdtempSync(join(tmpdir(), 'cybermp-init-'));
  FAKE_PM_LOG = join(TEMP, 'pm.log');
  writeFileSync(FAKE_PM_LOG, '');

  const bin = join(TEMP, 'bin');
  await mkdir(bin, { recursive: true });
  for (const [pm, version] of Object.entries(PM_VERSIONS)) {
    await writeFile(join(bin, `${pm}.cjs`), fakePackageManager(pm, version));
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
  expect(readJson(join(dir, 'addons/gamemode/package.json'))['name']).toBe('@night-city/gamemode');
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

it('scaffolds a project that passes cybermp check', async () => {
  const dir = target('checked');
  await initProject({ dir, install: false });

  const result = await checkProject(dir);
  expect(result.issues).toEqual([]);
  expect(result.ok).toBe(true);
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
  expect(manifest['workspaces']).toEqual(['addons/*', 'addons/*/browser']);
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
  expect(manifest['workspaces']).toEqual(['addons/*', 'addons/*/browser']);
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

  const marker = readJson(join(dir, 'addons/gamemode/package.json'))['cybermp'] as Record<
    string,
    Record<string, Record<string, string>>
  >;
  expect(marker['resource']).toBe('gamemode');
  expect(marker['build']?.['client']?.['entry']).toBe('client/src/index.ts');
  expect(marker['build']?.['server']?.['entry']).toBe('server/src/index.ts');
  expect(marker['build']?.['browser']?.['dist']).toBe('dist');
});

it('pins the mixed set: community packages, official where a realm is blocked', async () => {
  const dir = target('types');
  await initProject({ dir, install: false });

  const table = readJson(TYPES_JSON) as Record<string, Record<string, string>>;
  const community = table['community'] as Record<string, string>;
  const official = table['official'] as Record<string, string>;
  const blocked = table['blocked'] as Record<string, string>;
  expect(blocked['client-types']).toBeDefined();

  const addon = readJson(join(dir, 'addons/gamemode/package.json'))['devDependencies'] as Record<
    string,
    string
  >;
  const browser = readJson(join(dir, 'addons/gamemode/browser/package.json'))[
    'devDependencies'
  ] as Record<string, string>;

  // client is blocked in the community set, so the official package stands in.
  expect(addon['@cybermp/client-types']).toBe(`^${official['client-types']}`);
  expect(addon['@cybermp-community/client-types']).toBeUndefined();
  expect(addon['@cybermp-community/server-types']).toBe(`^${community['server-types']}`);
  expect(browser['@cybermp-community/browser-types']).toBe(`^${community['browser-types']}`);

  // The global declaration imports exactly the package that was pinned.
  expect(readFileSync(join(dir, 'addons/gamemode/client/src/global.d.ts'), 'utf8')).toContain(
    "from '@cybermp/client-types'",
  );
  expect(readFileSync(join(dir, 'addons/gamemode/server/src/global.d.ts'), 'utf8')).toContain(
    "from '@cybermp-community/server-types'",
  );
});

it('pins one set for every realm with --types', async () => {
  const dir = target('official');
  await initProject({ dir, install: false, types: 'official' });

  const table = readJson(TYPES_JSON) as Record<string, Record<string, string>>;
  const official = table['official'] as Record<string, string>;
  const addon = readJson(join(dir, 'addons/gamemode/package.json'))['devDependencies'] as Record<
    string,
    string
  >;
  const browser = readJson(join(dir, 'addons/gamemode/browser/package.json'))[
    'devDependencies'
  ] as Record<string, string>;

  expect(addon['@cybermp/client-types']).toBe(`^${official['client-types']}`);
  expect(addon['@cybermp/server-types']).toBe(`^${official['server-types']}`);
  expect(browser['@cybermp/browser-types']).toBe(`^${official['browser-types']}`);
  // Not a single community type package survives the official set.
  expect(Object.keys(addon).some((name) => name.startsWith('@cybermp-community/'))).toBe(false);
  expect(Object.keys(browser).some((name) => name.startsWith('@cybermp-community/'))).toBe(false);
});

it('refuses --types=community for a realm the gate blocked', async () => {
  const dir = target('blocked');
  const table = readJson(TYPES_JSON) as Record<string, Record<string, string>>;
  const reason = (table['blocked'] as Record<string, string>)['client-types'] ?? '';
  expect(reason).not.toBe('');

  await expect(initProject({ dir, install: false, types: 'community' })).rejects.toThrowError(
    /types\.blocked/,
  );
  // The message names the blocker and the way out of it.
  await expect(initProject({ dir, install: false, types: 'community' })).rejects.toThrowError(
    new RegExp(`client-types.*${reason}.*--types=official`),
  );
  expect(existsSync(dir)).toBe(false);
});

it('extends the package base tsconfig', async () => {
  const dir = target('tsconfig');
  await initProject({ dir, install: false });

  const tsconfig = readJson(join(dir, 'tsconfig.json'));
  expect(tsconfig['extends']).toBe('@cybermp-community/resource-builder/tsconfig.base.json');
  expect(existsSync(fileURLToPath(new URL('../tsconfig.base.json', import.meta.url)))).toBe(true);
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

it('says when the default type set fell back to the official package', async () => {
  const dir = target('fallback-note');
  const report = await initProject({ dir, install: false });

  expect(report.typeFallbacks.map((fallback) => fallback.realm)).toContain('client');
  const text = initNextSteps(report);
  expect(text).toContain('@cybermp-community/client-types');
  expect(text).toContain('@cybermp/client-types');
  expect(text).toMatch(/blocked by the typecheck gate/);

  // An explicit set is the caller's choice, not a fallback worth warning about.
  const official = await initProject({
    dir: target('fallback-official'),
    install: false,
    types: 'official',
  });
  expect(official.typeFallbacks).toEqual([]);
  expect(initNextSteps(official)).not.toContain('blocked by the typecheck gate');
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
  return `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');

const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_PM_LOG, '${name}\\t' + process.cwd() + '\\t' + args.join(' ') + '\\n');

if (args.length === 1 && args[0] === '--version') {
  process.stdout.write('${version}\\n');
  process.exit(0);
}

process.exit(0);
`;
}
