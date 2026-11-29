/**
 * Layout validation for source addons (spec: realm packages).
 *
 * A source addon is a root package with the `cybermp` marker and one package
 * per realm it ships. `collectLayoutIssues` reports the legacy single-package
 * layout as an issue for `check`, and `assertRealmPackages` turns it into a
 * build failure before anything is written. Prebuilt addons are file copies and
 * are never checked.
 */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { assertRealmPackages, collectLayoutIssues } from '../src/addons/layout.js';
import type { ResolvedAddon } from '../src/addons/types.js';
import { buildProject } from '../src/build/index.js';
import { checkProject } from '../src/check.js';
import { writeAddon, type AddonFixtureOptions, type FixtureFiles } from './fixtures/realmLayout.js';

const created: string[] = [];

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A fresh temp directory, removed after the test. */
function scratch(label: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `cybermp-layout-${label}-`)));
  created.push(dir);
  return dir;
}

/** A source addon written to a fresh directory. */
function sourceAddon(
  files: FixtureFiles = {},
  options: Omit<AddonFixtureOptions, 'dir' | 'name' | 'files'> = {},
): ResolvedAddon {
  return writeAddon({ dir: scratch('addon'), name: 'demo', files, ...options });
}

/** A prebuilt addon: no realm packages, and none needed. */
function prebuiltAddon(): ResolvedAddon {
  return writeAddon({ dir: scratch('prebuilt'), name: 'demo', build: false });
}

it('rejects a legacy single-package source addon', () => {
  const addon = sourceAddon({
    'client/src/index.ts': 'export {};',
    'server/src/index.ts': 'export {};',
  });

  expect(collectLayoutIssues(addon)).toContainEqual(
    expect.objectContaining({ code: 'layout.legacy', level: 'error' }),
  );
  expect(() => assertRealmPackages(addon)).toThrowError(/layout/);
});

it('accepts a client-only realm package addon', () => {
  const addon = sourceAddon({
    'client/package.json': '{"name":"@acme/x-client"}',
    'client/src/index.ts': 'export {};',
  });

  expect(collectLayoutIssues(addon)).toEqual([]);
});

it('accepts a prebuilt addon', () => {
  const addon = prebuiltAddon();

  expect(collectLayoutIssues(addon)).toEqual([]);
  expect(() => assertRealmPackages(addon)).not.toThrow();
});

it('reports a declared server realm whose directory is missing', () => {
  const addon = sourceAddon({}, { build: { server: { entry: 'server/src/index.ts' } } });

  const issues = collectLayoutIssues(addon);
  expect(issues).toContainEqual(expect.objectContaining({ code: 'layout.legacy', level: 'error' }));
  expect(issues.map((issue) => issue.message).join('\n')).toContain('server/package.json');
});

it('reports a declared entry that resolves at the addon root', () => {
  const addon = sourceAddon(
    {
      'server/package.json': { name: '@acme/x-server' },
      'src/main.ts': 'export {};',
    },
    { build: { server: { entry: 'src/main.ts' } } },
  );

  const issues = collectLayoutIssues(addon);
  expect(issues).toHaveLength(1);
  expect(issues[0]).toMatchObject({ code: 'layout.legacy', level: 'error', path: 'src/main.ts' });
  expect(issues[0]?.message).toContain('server/');
  expect(issues[0]?.message).toContain('cybermp create addon');
});

it('accepts realm directories that exist without a build key', () => {
  const addon = sourceAddon({
    'client/package.json': { name: '@acme/x-client' },
    'server/package.json': { name: '@acme/x-server' },
  });

  expect(collectLayoutIssues(addon)).toEqual([]);
});

it('reports a shared package without main and types', () => {
  const addon = sourceAddon({
    'shared/package.json': { name: '@acme/x-shared' },
    'shared/src/index.ts': 'export {};',
  });

  const issues = collectLayoutIssues(addon);
  expect(issues).toHaveLength(1);
  expect(issues[0]).toMatchObject({ code: 'layout.legacy', path: 'shared/package.json' });
  expect(issues[0]?.message).toContain('main');
  expect(issues[0]?.message).toContain('types');
});

it('accepts a shared package with main and types pointing at TypeScript', () => {
  const addon = sourceAddon({
    'shared/package.json': {
      name: '@acme/x-shared',
      main: './src/index.ts',
      types: './src/index.ts',
    },
    'shared/src/index.ts': 'export {};',
  });

  expect(collectLayoutIssues(addon)).toEqual([]);
});

it('reports a shared main that is not a TypeScript entry', () => {
  const addon = sourceAddon({
    'shared/package.json': {
      name: '@acme/x-shared',
      main: './src/index.js',
      types: './src/index.ts',
    },
  });

  const issues = collectLayoutIssues(addon);
  expect(issues).toHaveLength(1);
  expect(issues[0]?.message).toContain('main');
});

it('reports a browser directory without a package', () => {
  const addon = sourceAddon({ 'browser/index.html': '<!doctype html>' });

  const issues = collectLayoutIssues(addon);
  expect(issues).toHaveLength(1);
  expect(issues[0]?.message).toContain('browser/package.json');
});

it('accepts a static browser package without a build script', () => {
  const addon = sourceAddon({
    'browser/package.json': { name: '@acme/x-browser' },
    'browser/index.html': '<!doctype html>',
  });

  expect(collectLayoutIssues(addon)).toEqual([]);
});

it('reports a realm package whose name is empty', () => {
  const addon = sourceAddon({
    'client/package.json': { name: '' },
    'client/src/index.ts': 'export {};',
  });

  const issues = collectLayoutIssues(addon);
  expect(issues).toHaveLength(1);
  expect(issues[0]).toMatchObject({ code: 'layout.legacy', path: 'client/package.json' });
  expect(issues[0]?.message).toContain('name');
});

it('reports a realm package that is not valid JSON', () => {
  const addon = sourceAddon({
    'client/package.json': '{',
    'client/src/index.ts': 'export {};',
  });

  const issues = collectLayoutIssues(addon);
  expect(issues).toHaveLength(1);
  expect(issues[0]?.message).toContain('client/package.json');
});

it('lists every missing manifest in one message for a partial layout', () => {
  const addon = sourceAddon({
    'client/src/index.ts': 'export {};',
    'server/src/index.ts': 'export {};',
    'browser/index.html': '<!doctype html>',
  });

  const issues = collectLayoutIssues(addon);
  expect(issues).toHaveLength(1);
  const message = issues[0]?.message ?? '';
  expect(message).toContain('client/package.json');
  expect(message).toContain('server/package.json');
  expect(message).toContain('browser/package.json');
  expect(message).toContain('cybermp create addon');
});

it('unions declared realms with realm directories that exist', () => {
  const addon = sourceAddon(
    {
      'server/package.json': { name: '@acme/x-server' },
      'server/src/index.ts': 'export {};',
    },
    { build: { client: { entry: 'client/src/index.ts' } } },
  );

  const issues = collectLayoutIssues(addon);
  expect(issues).toHaveLength(1);
  expect(issues[0]?.message).toContain('client/package.json');
  expect(issues[0]?.message).not.toContain('server/package.json');
});

/** A throwaway project whose config globs `addons/*`. */
function project(label: string): string {
  const root = scratch(label);
  writeFileSync(
    join(root, 'cybermp.config.json'),
    `${JSON.stringify({ addons: { local: ['addons/*'] }, redscripts: { enabled: false } }, null, 2)}\n`,
  );
  writeFileSync(join(root, 'server.toml'), 'resources = ["demo"]\n');
  mkdirSync(join(root, 'addons'), { recursive: true });
  return root;
}

it('reports the layout as an issue in checkProject', async () => {
  const root = project('check');
  writeAddon({
    dir: join(root, 'addons', 'demo'),
    name: 'demo',
    files: { 'client/src/index.ts': 'export {};', 'server/src/index.ts': 'export {};' },
  });

  const result = await checkProject(root);
  expect(result.ok).toBe(false);
  expect(result.issues).toContainEqual(
    expect.objectContaining({ code: 'layout.legacy', level: 'error' }),
  );
});

it('does not report a layout issue for a prebuilt addon in checkProject', async () => {
  const root = project('check-prebuilt');
  writeAddon({
    dir: join(root, 'addons', 'demo'),
    name: 'demo',
    build: false,
    files: { 'resource.toml': 'author = "fixtures"\n' },
  });

  const result = await checkProject(root);
  expect(result.issues.filter((issue) => issue.code === 'layout.legacy')).toEqual([]);
});

it('refuses to build a legacy source addon before writing anything', async () => {
  const root = project('build');
  writeAddon({
    dir: join(root, 'addons', 'demo'),
    name: 'demo',
    files: { 'client/src/index.ts': 'export {};', 'server/src/index.ts': 'export {};' },
  });

  await expect(buildProject(root)).rejects.toMatchObject({ code: 'layout.legacy' });
  expect(existsSync(join(root, 'resources'))).toBe(false);
});
