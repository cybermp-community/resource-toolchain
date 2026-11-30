import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseManifest } from '../src/manifest.js';
import { checkManifestPaths, type Issue } from '../src/paths.js';

const OK_DIR = fileURLToPath(new URL('./fixtures/addon-ok', import.meta.url));
const BROKEN_DIR = fileURLToPath(new URL('./fixtures/addon-broken', import.meta.url));
const SYMLINK_DIR = fileURLToPath(new URL('./fixtures/addon-symlink', import.meta.url));

describe('checkManifestPaths', () => {
  it('accepts an existing script inside the package', () => {
    expect(checkManifestPaths(OK_DIR, { server_script: ['./server.js'] })).toEqual([]);
  });
  it('reports a missing script', () => {
    expect(checkManifestPaths(OK_DIR, { server_script: ['./nope.js'] }))
      .toContainEqual(expect.objectContaining({ code: 'path.missing', level: 'error' }));
  });
  it('rejects parent traversal', () => {
    expect(checkManifestPaths(OK_DIR, { file: ['../outside.js'] }))
      .toContainEqual(expect.objectContaining({ code: 'path.outside-package' }));
  });
  it('rejects a file pattern that names the package root', () => {
    for (const pattern of ['.', './', '']) {
      expect(checkManifestPaths(OK_DIR, { file: [pattern] })).toContainEqual(
        expect.objectContaining({ code: 'path.outside-package', level: 'error', path: pattern }),
      );
    }
  });
  it('rejects a glob with no matches', () => {
    expect(checkManifestPaths(OK_DIR, { file: ['./missing/**/*'] }))
      .toContainEqual(expect.objectContaining({ code: 'file.pattern-empty', level: 'warning' }));
  });
  it('accepts a remote cef url without touching the filesystem', () => {
    expect(checkManifestPaths(OK_DIR, { cef_url: 'http://localhost:5173' })).toEqual([]);
  });
  it('rejects a symlink that escapes the package', () => {
    expect(checkManifestPaths(SYMLINK_DIR, { file: ['./escape.js'] }))
      .toContainEqual(expect.objectContaining({ code: 'path.outside-package' }));
  });
  it('reports a missing local cef url target', () => {
    expect(checkManifestPaths(OK_DIR, { cef_url: './browser/missing.html' }))
      .toContainEqual(expect.objectContaining({ code: 'path.missing' }));
  });
});

describe('checkManifestPaths contract', () => {
  it('accepts every key of a fully valid manifest', () => {
    const manifest = parseManifest(
      readFileSync(new URL('./fixtures/addon-ok/resource.toml', import.meta.url), 'utf8'),
    );
    expect(checkManifestPaths(OK_DIR, manifest)).toEqual([]);
  });

  it('accepts an empty manifest', () => {
    expect(checkManifestPaths(OK_DIR, {})).toEqual([]);
  });

  it('checks client_script and shared_script too', () => {
    for (const key of ['client_script', 'shared_script'] as const) {
      expect(checkManifestPaths(OK_DIR, { [key]: ['./nope.js'] }))
        .toContainEqual(expect.objectContaining({ code: 'path.missing', path: './nope.js' }));
    }
  });

  it('accepts a local cef url that exists', () => {
    expect(checkManifestPaths(OK_DIR, { cef_url: './browser/index.html' })).toEqual([]);
  });

  it('rejects absolute paths in scripts and globs', () => {
    expect(checkManifestPaths(OK_DIR, { server_script: ['/etc/passwd'] }))
      .toContainEqual(expect.objectContaining({ code: 'path.outside-package', path: '/etc/passwd' }));
    expect(checkManifestPaths(OK_DIR, { file: ['/etc/**/*'] }))
      .toContainEqual(expect.objectContaining({ code: 'path.outside-package', path: '/etc/**/*' }));
  });

  it('rejects traversal in scripts, cef urls and globs', () => {
    for (const manifest of [
      { server_script: ['../server.js'] },
      { cef_url: '../browser/index.html' },
      { file: ['./browser/../../outside.js'] },
    ]) {
      expect(checkManifestPaths(OK_DIR, manifest))
        .toContainEqual(expect.objectContaining({ code: 'path.outside-package', level: 'error' }));
    }
  });

  it('rejects a directory where a file is required', () => {
    expect(checkManifestPaths(OK_DIR, { server_script: ['./browser'] }))
      .toContainEqual(
        expect.objectContaining({ code: 'path.missing', level: 'error', path: './browser' }),
      );
  });

  it('reports every broken path of a manifest, not just the first', () => {
    const issues = checkManifestPaths(OK_DIR, {
      client_script: ['./client.js'],
      server_script: ['./nope.js'],
      cef_url: './browser/missing.html',
    });
    expect(issues).toHaveLength(2);
    expect(issues.map((issue) => issue.code)).toEqual(['path.missing', 'path.missing']);
  });

  it('reads the addon-broken fixture as a missing server script', () => {
    const manifest = parseManifest(
      readFileSync(new URL('./fixtures/addon-broken/resource.toml', import.meta.url), 'utf8'),
    );
    expect(checkManifestPaths(BROKEN_DIR, manifest))
      .toContainEqual(expect.objectContaining({ code: 'path.missing', path: './nope.js' }));
  });

  it('walks an existing glob and stays silent about it', () => {
    expect(checkManifestPaths(OK_DIR, { file: ['./browser/*'] })).toEqual([]);
  });

  it('does not warn about directories when the same glob ships files', () => {
    expect(checkManifestPaths(OK_DIR, { file: ['./*'] })).toEqual([]);
  });

  it('warns once, not once per directory, when a glob ships only directories', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cybermp-addon-paths-'));
    try {
      mkdirSync(join(dir, 'assets', 'nested'), { recursive: true });
      const issues = checkManifestPaths(dir, { file: ['./assets/**/*'] });
      expect(issues).toHaveLength(1);
      expect(issues[0]).toMatchObject({
        code: 'file.pattern-not-file',
        level: 'warning',
        path: 'assets/nested',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stays silent when a nested glob matches a file among directories', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cybermp-addon-paths-'));
    try {
      mkdirSync(join(dir, 'assets', 'nested'), { recursive: true });
      writeFileSync(join(dir, 'assets', 'nested', 'map.bin'), 'x');
      expect(checkManifestPaths(dir, { file: ['./assets/**/*'] })).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ignores node_modules matches entirely', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cybermp-addon-paths-'));
    try {
      writeFileSync(join(dir, 'client.js'), 'x');
      mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true });
      writeFileSync(join(dir, 'node_modules', 'pkg', 'index.js'), 'x');
      expect(checkManifestPaths(dir, { file: ['./**/*'] })).toEqual([]);
      expect(checkManifestPaths(dir, { file: ['./node_modules/**/*'] }))
        .toContainEqual(expect.objectContaining({ code: 'file.pattern-empty', level: 'warning' }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('carries code, level, message and path on every issue', () => {
    for (const issue of checkManifestPaths(OK_DIR, { server_script: ['./nope.js'] })) {
      expectIssue(issue);
    }
  });

  it('returns an issue instead of throwing when the package directory is absent', () => {
    const missingDir = `${OK_DIR}/nope`;
    expect(checkManifestPaths(missingDir, { server_script: ['./server.js'] })).toEqual([
      expect.objectContaining({ code: 'path.missing', level: 'error', path: missingDir }),
    ]);
  });

  it('resolves paths written with windows separators', () => {
    expect(checkManifestPaths(OK_DIR, { server_script: ['browser\\index.html'] })).toEqual([]);
    expect(checkManifestPaths(OK_DIR, { cef_url: '.\\browser\\index.html' })).toEqual([]);
    expect(checkManifestPaths(OK_DIR, { file: ['./browser\\*.html'] })).toEqual([]);
  });

  it('rejects traversal written with windows separators', () => {
    expect(checkManifestPaths(OK_DIR, { server_script: ['..\\outside.js'] }))
      .toContainEqual(expect.objectContaining({ code: 'path.outside-package' }));
  });
});

function expectIssue(issue: Issue): void {
  expect(issue.code).toMatch(/^[a-z-]+\.[a-z-]+$/);
  expect(['error', 'warning']).toContain(issue.level);
  expect(issue.message.length).toBeGreaterThan(0);
  expect(typeof issue.path).toBe('string');
}
