import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { validateAddon } from '../src/validate.js';

const OK_DIR = fileURLToPath(new URL('./fixtures/addon-ok', import.meta.url));
const UNPACKED_DIR = fileURLToPath(new URL('./fixtures/addon-unpacked', import.meta.url));
const EMPTY_DIR = fileURLToPath(new URL('./fixtures/addon-empty', import.meta.url));
const CACHE_DIR = fileURLToPath(new URL('./fixtures/addon-cache', import.meta.url));
const BOOLS_DIR = fileURLToPath(new URL('./fixtures/addon-bools', import.meta.url));
const META_BAD_DIR = fileURLToPath(new URL('./fixtures/addon-meta-bad', import.meta.url));
const BROKEN_DIR = fileURLToPath(new URL('./fixtures/addon-broken', import.meta.url));
const NO_MANIFEST_DIR = fileURLToPath(new URL('./fixtures/addon-no-manifest', import.meta.url));
const NO_MARKER_DIR = fileURLToPath(new URL('./fixtures/addon-no-marker', import.meta.url));
const SOURCE_DIR = fileURLToPath(new URL('./fixtures/addon-source', import.meta.url));
const SOURCE_MISSING_DIR = fileURLToPath(new URL('./fixtures/addon-source-missing', import.meta.url));

const created: string[] = [];

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A throwaway addon package; `files` are written relative to its root. */
function tempAddon(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'cybermp-addon-'));
  created.push(dir);
  for (const [name, content] of Object.entries(files)) {
    const path = join(dir, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  return dir;
}

/** A minimal package marker for `resource`, with no build settings. */
function marker(resource: string): string {
  return `${JSON.stringify({ name: '@acme/' + resource, version: '1.0.0', cybermp: { resource } })}\n`;
}

describe('validateAddon', () => {
  it('passes a complete addon', async () => {
    const r = await validateAddon(OK_DIR);
    expect(r.issues.filter((i) => i.level === 'error')).toEqual([]);
    expect(r.ok).toBe(true);
  });
  it('fails when a referenced file is missing from the tarball', async () => {
    const r = await validateAddon(UNPACKED_DIR, { pack: true });
    expect(r.issues).toContainEqual(expect.objectContaining({ code: 'pack.missing-file' }));
    expect(r.ok).toBe(false);
  });
  it('warns but does not fail on an empty resource', async () => {
    const r = await validateAddon(EMPTY_DIR);
    expect(r.issues).toContainEqual(expect.objectContaining({ code: 'addon.empty', level: 'warning' }));
    expect(r.ok).toBe(true);
  });
  it('rejects compiled redscript caches', async () => {
    const r = await validateAddon(CACHE_DIR);
    expect(r.issues).toContainEqual(expect.objectContaining({ code: 'redscripts.cache-present', level: 'error' }));
    expect(r.ok).toBe(false);
  });
});

describe('validateAddon contract', () => {
  it('composes the path issues of a broken manifest', async () => {
    const r = await validateAddon(BROKEN_DIR);
    expect(r.issues).toContainEqual(
      expect.objectContaining({ code: 'path.missing', path: './nope.js', level: 'error' }),
    );
    expect(r.ok).toBe(false);
  });

  it('reports every compiled cache under the package, at any depth', async () => {
    const r = await validateAddon(CACHE_DIR);
    const paths = r.issues.filter((i) => i.code === 'redscripts.cache-present').map((i) => i.path);
    expect(paths).toEqual(['browser/stale.redscript', 'final.redscripts']);
  });

  it('reports a missing resource.toml', async () => {
    const r = await validateAddon(NO_MANIFEST_DIR);
    expect(r.issues).toContainEqual(
      expect.objectContaining({ code: 'manifest.missing', level: 'error', path: 'resource.toml' }),
    );
    expect(r.ok).toBe(false);
  });

  it('reports a package without the cybermp marker', async () => {
    const r = await validateAddon(NO_MARKER_DIR);
    expect(r.issues).toContainEqual(
      expect.objectContaining({ code: 'package.missing-marker', level: 'error' }),
    );
    expect(r.ok).toBe(false);
  });

  it('reports an unreadable addon directory instead of throwing', async () => {
    const r = await validateAddon(fileURLToPath(new URL('./fixtures/does-not-exist', import.meta.url)));
    expect(r.issues.length).toBeGreaterThan(0);
    expect(r.ok).toBe(false);
  });
});

describe('validateAddon boolean fields', () => {
  it('accepts boolean use_game_natives and hotreload', async () => {
    const r = await validateAddon(OK_DIR);
    expect(r.issues.filter((i) => i.code === 'manifest.bad-type')).toEqual([]);
  });

  it('reports a non-boolean use_game_natives', async () => {
    const r = await validateAddon(BOOLS_DIR);
    expect(r.issues).toContainEqual(
      expect.objectContaining({
        code: 'manifest.bad-type',
        level: 'error',
        message: expect.stringContaining('use_game_natives'),
      }),
    );
  });

  it('reports a non-boolean hotreload', async () => {
    const r = await validateAddon(BOOLS_DIR);
    expect(r.issues).toContainEqual(
      expect.objectContaining({
        code: 'manifest.bad-type',
        level: 'error',
        message: expect.stringContaining('hotreload'),
      }),
    );
    expect(r.ok).toBe(false);
  });

  it('reports both bad booleans, not just the first', async () => {
    const r = await validateAddon(BOOLS_DIR);
    const badTypes = r.issues.filter((i) => i.code === 'manifest.bad-type');
    expect(badTypes).toHaveLength(2);
  });
});

describe('validateAddon metadata fields', () => {
  it('accepts string author and version', async () => {
    const r = await validateAddon(OK_DIR);
    const metadata = r.issues.filter(
      (issue) => issue.code === 'manifest.bad-type' && /`(author|version)`/.test(issue.message),
    );
    expect(metadata).toEqual([]);
  });

  it('reports a non-string author', async () => {
    const r = await validateAddon(META_BAD_DIR);
    expect(r.issues).toContainEqual(
      expect.objectContaining({
        code: 'manifest.bad-type',
        level: 'error',
        message: expect.stringContaining('author'),
      }),
    );
  });

  it('reports a non-string version', async () => {
    const r = await validateAddon(META_BAD_DIR);
    expect(r.issues).toContainEqual(
      expect.objectContaining({
        code: 'manifest.bad-type',
        level: 'error',
        message: expect.stringContaining('version'),
      }),
    );
    expect(r.ok).toBe(false);
  });

  it('reports both bad metadata fields, not just the first', async () => {
    const r = await validateAddon(META_BAD_DIR);
    const badTypes = r.issues.filter(
      (issue) => issue.code === 'manifest.bad-type' && /`(author|version)`/.test(issue.message),
    );
    expect(badTypes).toHaveLength(2);
  });
});

describe('validateAddon source addons', () => {
  it('accepts a source addon whose scripts are build outputs', async () => {
    const r = await validateAddon(SOURCE_DIR, { kind: 'source' });
    expect(r.issues.filter((i) => i.level === 'error')).toEqual([]);
    expect(r.ok).toBe(true);
  });

  it('reports build.entry-missing when a source addon has no build entry', async () => {
    const r = await validateAddon(SOURCE_MISSING_DIR, { kind: 'source' });
    expect(r.issues).toContainEqual(
      expect.objectContaining({ code: 'build.entry-missing', level: 'error' }),
    );
    expect(r.ok).toBe(false);
  });

  it('still requires scripts to exist when kind is absent', async () => {
    const r = await validateAddon(SOURCE_DIR);
    expect(r.issues).toContainEqual(
      expect.objectContaining({ code: 'path.missing', path: './client.js', level: 'error' }),
    );
  });

  it('rejects shared_script on a source addon', async () => {
    // The build produces `client.js` and `server.js` only, so this line would
    // point at a file that never exists. Rejecting it here is what keeps
    // `cybermp check` and the build from disagreeing about the manifest.
    const dir = tempAddon({
      'package.json': marker('shared'),
      'resource.toml': 'shared_script = "shared.js"\n',
    });

    const r = await validateAddon(dir, { kind: 'source' });
    expect(r.issues).toContainEqual(
      expect.objectContaining({
        code: 'build.shared-unsupported',
        level: 'error',
        path: 'shared.js',
      }),
    );
    expect(r.ok).toBe(false);
  });

  it('keeps shared_script support for a prebuilt addon', async () => {
    const dir = tempAddon({
      'package.json': marker('shared'),
      'resource.toml': 'shared_script = ["./shared.js"]\n',
      'shared.js': '// shared\n',
    });

    const r = await validateAddon(dir, { kind: 'prebuilt' });
    expect(r.issues.filter((i) => i.level === 'error')).toEqual([]);
    expect(r.ok).toBe(true);
  });
});

describe('validateAddon packing', () => {
  it('does not run npm pack unless asked', async () => {
    const r = await validateAddon(UNPACKED_DIR);
    expect(r.issues.filter((i) => i.code.startsWith('pack.'))).toEqual([]);
  });

  it('reports every omitted entry, scripts and glob matches alike', async () => {
    const r = await validateAddon(UNPACKED_DIR, { pack: true });
    const missing = r.issues.filter((i) => i.code === 'pack.missing-file').map((i) => i.path);
    expect(missing).toEqual(['./client.js', 'assets/logo.txt']);
  });

  it('accepts a tarball that ships every referenced file', async () => {
    const r = await validateAddon(OK_DIR, { pack: true });
    expect(r.issues.filter((i) => i.code === 'pack.missing-file')).toEqual([]);
    expect(r.ok).toBe(true);
  });
});
