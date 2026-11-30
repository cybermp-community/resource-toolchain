import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveNpmAddons } from '../src/addons/npm.js';
import { runPackageManager } from '../src/addons/sources/npm.js';
import { prependToPath, writeFakeBinary } from './fixtures/fakeBinary.js';

const FIXTURES = fileURLToPath(new URL('./fixtures', import.meta.url));
const NPM_ROOT = join(FIXTURES, 'project-npm');
const MISSING_ROOT = join(FIXTURES, 'project-missing');
const EXPORTS_ROOT = join(FIXTURES, 'project-exports');
const PNPM_ROOT = join(FIXTURES, 'project-pnpm');
const CYCLE_ROOT = join(FIXTURES, 'project-cycle');
const OUTSIDE_ROOT = join(FIXTURES, 'project-outside-root', 'project');

const created: string[] = [];

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A throwaway project whose `package.json` declares `dependencies`. */
function tempProject(dependencies: Record<string, string>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cybermp-npm-')));
  created.push(root);
  writeFileSync(
    join(root, 'package.json'),
    `${JSON.stringify({ name: 'temp-npm-project', private: true, dependencies })}\n`,
  );
  return root;
}

/** Write a package's `package.json` under the project's `node_modules`. */
function writePackage(root: string, name: string, manifest: Record<string, unknown>): void {
  const dir = join(root, 'node_modules', ...name.split('/'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), `${JSON.stringify(manifest)}\n`);
}

describe('resolveNpmAddons', () => {
  it('finds direct and transitive addons', async () => {
    const list = await resolveNpmAddons(NPM_ROOT);
    expect(list.map((a) => a.name).sort()).toEqual(['economy', 'hud']);
  });

  it('ignores packages without a marker', async () => {
    const list = await resolveNpmAddons(NPM_ROOT);
    expect(list.some((a) => a.name === 'plain-lib')).toBe(false);
  });

  it('fails when a declared dependency is not installed', async () => {
    await expect(resolveNpmAddons(MISSING_ROOT)).rejects.toThrowError(
      /npm\.missing-dependency/,
    );
  });

  it('dedupes the same package reached by two paths', async () => {
    const list = await resolveNpmAddons(NPM_ROOT);
    expect(list.filter((a) => a.name === 'economy')).toHaveLength(1);
  });

  it('finds an addon whose exports map hides package.json', async () => {
    const list = await resolveNpmAddons(EXPORTS_ROOT);
    expect(list.map((a) => a.name)).toEqual(['exported']);
    expect(list[0]?.packageName).toBe('@cybermp-fixtures/exported-addon');
  });

  it('finds a dependency nested in the depending package', async () => {
    const list = await resolveNpmAddons(PNPM_ROOT);
    expect(list.map((a) => a.name).sort()).toEqual(['host', 'nested']);
  });

  it('terminates on a dependency cycle and returns each addon once', async () => {
    const list = await resolveNpmAddons(CYCLE_ROOT);
    expect(list.map((a) => a.name).sort()).toEqual(['alpha', 'bravo']);
    expect(list).toHaveLength(2);
  });

  it('does not resolve a dependency installed above the project root', async () => {
    await expect(resolveNpmAddons(OUTSIDE_ROOT)).rejects.toThrowError(/npm\.missing-dependency/);
  });

  it('ignores a cybermp field that is not an object', async () => {
    // `cybermp: false` is a package's own metadata, not a broken marker: it
    // used to fail the whole build with package.missing-marker.
    for (const value of [false, 'no', ['x'], null]) {
      const root = tempProject({ plain: '1.0.0' });
      writePackage(root, 'plain', { name: 'plain', version: '1.0.0', cybermp: value });

      await expect(resolveNpmAddons(root)).resolves.toEqual([]);
    }
  });
});

describe('runPackageManager --verbose', () => {
  const verboseDirs: string[] = [];
  const restores: Array<() => void> = [];

  afterEach(() => {
    for (const restore of restores.splice(0)) restore();
    for (const dir of verboseDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  /** A fake `npm` that prints one line on each stream, and a project to run it in. */
  function setup(): { root: string } {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'cybermp-pm-verbose-')));
    verboseDirs.push(root);
    const bin = join(root, 'bin');
    writeFakeBinary(
      bin,
      'npm',
      "process.stdout.write('fake-npm-out\\n');\nprocess.stderr.write('fake-npm-err\\n');\n",
    );
    restores.push(prependToPath(bin));
    return { root };
  }

  it('streams the captured output to stderr only when asked', async () => {
    const { root } = setup();
    const written: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);

    await runPackageManager(root, 'npm', ['install'], { verbose: true });
    expect(written.join('')).toContain('fake-npm-out');
    expect(written.join('')).toContain('fake-npm-err');

    written.length = 0;
    await runPackageManager(root, 'npm', ['install']);
    expect(written.join('')).not.toContain('fake-npm-out');
  });
});
