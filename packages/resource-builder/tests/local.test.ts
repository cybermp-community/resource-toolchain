import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveLocalAddons } from '../src/addons/local.js';
import { resolveProject } from '../src/project.js';

const FIXTURES = fileURLToPath(new URL('./fixtures', import.meta.url));
const ROOT = join(FIXTURES, 'project-basic');

let ROOT2: string;
let ROOT3: string;

const created: string[] = [];

afterAll(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

beforeAll(() => {
  ROOT2 = tempProject();
  writeJson(ROOT2, 'addons/vendored/package.json', {
    name: '@cybermp-fixtures/vendored',
    version: '2.0.0',
    private: true,
    cybermp: { resource: 'vendored', build: false },
  });
  writeText(ROOT2, 'addons/vendored/resource.toml', 'file = ["./vendor.js"]\n');
  writeText(ROOT2, 'addons/vendored/vendor.js', '// vendored by its author\n');

  ROOT3 = tempProject();
  writeJson(ROOT3, 'addons/not-an-addon/package.json', {
    name: 'not-an-addon',
    version: '1.0.0',
    private: true,
  });
});

function tempProject(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cybermp-local-')));
  created.push(dir);
  return dir;
}

function writeText(root: string, relative: string, text: string): void {
  const file = join(root, relative);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function writeJson(root: string, relative: string, value: unknown): void {
  writeText(root, relative, `${JSON.stringify(value, null, 2)}\n`);
}

describe('resolveLocalAddons', () => {
  it('finds addons by glob and marks them as source', async () => {
    const list = await resolveLocalAddons(ROOT, ['addons/*']);
    expect(list.map((a) => a.name).sort()).toEqual(['gamemode', 'hud']);
    expect(list.every((a) => a.kind === 'source')).toBe(true);
  });

  it('marks an addon with build:false as prebuilt', async () => {
    const list = await resolveLocalAddons(ROOT2, ['addons/*']);
    expect(list.find((a) => a.name === 'vendored')?.kind).toBe('prebuilt');
  });

  it('rejects a directory without a cybermp marker', async () => {
    await expect(resolveLocalAddons(ROOT3, ['addons/*'])).rejects.toThrowError(
      /package\.missing-marker/,
    );
  });

  it('returns absolute real paths and the marker fields', async () => {
    const list = await resolveLocalAddons(ROOT, ['addons/*']);
    const hud = list.find((a) => a.name === 'hud');
    if (hud === undefined) throw new Error('hud was not resolved');

    expect(hud).toEqual({
      name: 'hud',
      dir: realpathSync(join(ROOT, 'addons/hud')),
      version: '1.1.0',
      source: 'local',
      requires: ['gamemode'],
      kind: 'source',
    });
    expect(isAbsolute(hud.dir)).toBe(true);
    expect(list.find((a) => a.name === 'gamemode')?.requires).toEqual([]);
  });

  it('counts a directory matched by overlapping globs once', async () => {
    const list = await resolveLocalAddons(ROOT, ['addons/*', 'addons/hud']);
    expect(list.map((a) => a.name)).toEqual(['gamemode', 'hud']);
  });

  it('collapses a symlinked addon directory reached by two patterns', async () => {
    const list = await resolveLocalAddons(ROOT, ['addons/hud', 'addons/alias-hud']);
    expect(list.map((a) => a.name)).toEqual(['hud']);
  });

  it('rejects a matched directory that resolves outside the project root', async () => {
    const outside = tempProject();
    writeJson(outside, 'package.json', {
      name: '@cybermp-fixtures/outside',
      version: '1.0.0',
      private: true,
      cybermp: { resource: 'outside' },
    });
    const project = tempProject();
    mkdirSync(join(project, 'addons'), { recursive: true });
    symlinkSync(outside, join(project, 'addons/escape'), 'dir');

    await expect(resolveLocalAddons(project, ['addons/*'])).rejects.toThrowError(
      /addons\.outside-root/,
    );
  });

  it('names the directory that failed to parse', async () => {
    await expect(resolveLocalAddons(ROOT3, ['addons/*'])).rejects.toThrowError(/not-an-addon/);
  });
});

describe('resolveProject', () => {
  it('returns the config and the local addons', async () => {
    const project = await resolveProject(ROOT);
    expect(project.config.root).toBe(realpathSync(ROOT));
    expect(project.config.addons.local).toEqual(['addons/*']);
    expect(project.addons.map((a) => a.name)).toEqual(['gamemode', 'hud']);
  });
});
