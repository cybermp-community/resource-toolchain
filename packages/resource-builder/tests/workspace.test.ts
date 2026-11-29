/**
 * Workspace globs are what make a realm package a workspace member: without
 * the shared realm glob in the workspace file a scaffolded realm's `workspace:*`
 * dependency does not resolve. The pure editor is tested on strings; the IO
 * entry point is tested on throwaway projects, one per package-manager flavour.
 *
 * Nothing here touches the network or runs a package manager.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  addPatternsToPnpmWorkspace,
  ensureWorkspacePatterns,
  WORKSPACE_PATTERNS,
} from '../src/scaffold/workspace.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A fresh empty project root. */
function project(): string {
  const root = mkdtempSync(join(tmpdir(), 'cybermp-workspace-'));
  roots.push(root);
  return root;
}

function read(root: string, file: string): string {
  return readFileSync(join(root, file), 'utf8');
}

describe('addPatternsToPnpmWorkspace', () => {
  it('appends missing patterns under packages: and keeps comments', () => {
    const text = 'packages:\n  - "addons/*"\n\nallowBuilds:\n  esbuild: true\n';
    const out = addPatternsToPnpmWorkspace(text, WORKSPACE_PATTERNS);
    expect(out).toContain('  - "addons/*/client"');
    expect(out).toContain('  - "addons/*/shared"');
    expect(out).toContain('allowBuilds:\n  esbuild: true');
    expect(out.match(/- "addons\/\*"/g)).toHaveLength(1);
  });

  it('returns the text unchanged when every pattern is present', () => {
    const text = `packages:\n${WORKSPACE_PATTERNS.map((p) => `  - "${p}"`).join('\n')}\n`;
    expect(addPatternsToPnpmWorkspace(text, WORKSPACE_PATTERNS)).toBe(text);
  });

  it('creates the packages list when the file has none', () => {
    const out = addPatternsToPnpmWorkspace('allowBuilds:\n  esbuild: true\n', WORKSPACE_PATTERNS);
    expect(out.startsWith('packages:')).toBe(true);
    expect(out).toContain('  - "addons/*"');
    expect(out).toContain('allowBuilds:');
  });

  it('preserves CRLF line endings and the existing indentation', () => {
    const text = 'packages:\r\n    - "addons/*"\r\n\r\nallowBuilds:\r\n  esbuild: true\r\n';
    const out = addPatternsToPnpmWorkspace(text, ['addons/*', 'addons/*/shared']);
    expect(out).toContain('    - "addons/*/shared"');
    expect(out.split('\r\n')).toHaveLength(text.split('\r\n').length + 1);
    expect(out).not.toMatch(/[^\r]\n/);
  });

  it('reads a block entry with a trailing comment as its glob', () => {
    const text = 'packages:\n  - "addons/*" # core workspace\n\nallowBuilds:\n  esbuild: true\n';
    const out = addPatternsToPnpmWorkspace(text, WORKSPACE_PATTERNS);

    // `addons/*` is already listed; only the missing globs are appended, and
    // the commented line survives as written.
    expect(out).toContain('  - "addons/*" # core workspace');
    expect(out.match(/- "addons\/\*"/g)).toHaveLength(1);
    expect(out).toContain('  - "addons/*/client"');
    expect(out).toContain('allowBuilds:');
  });

  it('returns a commented list unchanged when every pattern is present', () => {
    const text = `packages:\n${WORKSPACE_PATTERNS.map((p) => `  - "${p}" # realm`).join('\n')}\n`;
    expect(addPatternsToPnpmWorkspace(text, WORKSPACE_PATTERNS)).toBe(text);
  });

  it('reads the value of a packages header with space before the colon', () => {
    const block = addPatternsToPnpmWorkspace('packages :\n  - "addons/*"\n', [
      'addons/*',
      'addons/*/shared',
    ]);
    expect(block.startsWith('packages :\n')).toBe(true);
    expect(block).toContain('  - "addons/*/shared"');
    expect(block.match(/- "addons\/\*"/g)).toHaveLength(1);

    const flow = addPatternsToPnpmWorkspace('packages : ["addons/*"]\n', [
      'addons/*',
      'addons/*/shared',
    ]);
    expect(flow.startsWith('packages :\n')).toBe(true);
    expect(flow).toContain('  - "addons/*"');
    expect(flow).toContain('  - "addons/*/shared"');
  });

  it('turns an empty flow list into a block list', () => {
    const out = addPatternsToPnpmWorkspace(
      'packages: []\n\nallowBuilds:\n  esbuild: true\n',
      ['addons/*'],
    );
    expect(out.startsWith('packages:\n')).toBe(true);
    expect(out).toContain('  - "addons/*"');
    expect(out).toContain('allowBuilds:');
  });
});

describe('ensureWorkspacePatterns', () => {
  it('appends the missing globs to pnpm-workspace.yaml exactly once', async () => {
    const root = project();
    writeFileSync(
      join(root, 'pnpm-workspace.yaml'),
      'packages:\n  - "addons/*"\n  - "addons/*/browser"\n\nallowBuilds:\n  esbuild: true\n',
    );

    const added = await ensureWorkspacePatterns(root, 'pnpm');
    expect(added).toEqual(['addons/*/client', 'addons/*/server', 'addons/*/shared']);

    const text = read(root, 'pnpm-workspace.yaml');
    for (const pattern of WORKSPACE_PATTERNS) {
      expect(text.match(new RegExp(`- "${pattern.replace(/\*/g, '\\*')}"`, 'g'))).toHaveLength(1);
    }
    expect(text).toContain('allowBuilds:\n  esbuild: true');

    expect(await ensureWorkspacePatterns(root, 'pnpm')).toEqual([]);
    expect(read(root, 'pnpm-workspace.yaml')).toBe(text);
  });

  it('keeps extra globs from a flow-style packages list', async () => {
    const root = project();
    writeFileSync(
      join(root, 'pnpm-workspace.yaml'),
      'packages: ["addons/*", "my-plugin/*"]\n\nallowBuilds:\n  esbuild: true\n',
    );

    const added = await ensureWorkspacePatterns(root, 'pnpm');
    expect(added).toEqual([
      'addons/*/browser',
      'addons/*/client',
      'addons/*/server',
      'addons/*/shared',
    ]);

    const text = read(root, 'pnpm-workspace.yaml');
    expect(text).toContain('  - "addons/*"');
    expect(text).toContain('  - "my-plugin/*"');
    for (const pattern of WORKSPACE_PATTERNS) {
      expect(text.match(new RegExp(`- "${pattern.replace(/\*/g, '\\*')}"`, 'g'))).toHaveLength(1);
    }
    expect(text).toContain('allowBuilds:\n  esbuild: true');

    expect(await ensureWorkspacePatterns(root, 'pnpm')).toEqual([]);
    expect(read(root, 'pnpm-workspace.yaml')).toBe(text);
  });

  it('creates pnpm-workspace.yaml when the project has none', async () => {
    const root = project();

    const added = await ensureWorkspacePatterns(root, 'pnpm');
    expect(added).toEqual([...WORKSPACE_PATTERNS]);
    const text = read(root, 'pnpm-workspace.yaml');
    for (const pattern of WORKSPACE_PATTERNS) {
      expect(text).toContain(`  - "${pattern}"`);
    }
  });

  it('merges every pattern once into package.json#workspaces for npm', async () => {
    const root = project();
    writeFileSync(
      join(root, 'package.json'),
      `${JSON.stringify(
        { name: 'night-city', private: true, workspaces: ['addons/*'], scripts: { build: 'tsc' } },
        null,
        2,
      )}\n`,
    );

    const added = await ensureWorkspacePatterns(root, 'npm');
    expect(added).toEqual(['addons/*/browser', 'addons/*/client', 'addons/*/server', 'addons/*/shared']);

    const manifest = JSON.parse(read(root, 'package.json')) as {
      private?: boolean;
      scripts?: Record<string, string>;
      workspaces?: string[];
    };
    expect(manifest.private).toBe(true);
    expect(manifest.scripts).toEqual({ build: 'tsc' });
    expect(manifest.workspaces).toEqual([...WORKSPACE_PATTERNS]);
    expect(new Set(manifest.workspaces).size).toBe(manifest.workspaces?.length);

    expect(await ensureWorkspacePatterns(root, 'npm')).toEqual([]);
  });

  it('creates the workspaces array for yarn and bun', async () => {
    for (const pm of ['yarn', 'bun'] as const) {
      const root = project();
      writeFileSync(join(root, 'package.json'), '{\n  "name": "night-city"\n}\n');

      expect(await ensureWorkspacePatterns(root, pm)).toEqual([...WORKSPACE_PATTERNS]);
      const manifest = JSON.parse(read(root, 'package.json')) as { workspaces?: string[] };
      expect(manifest.workspaces).toEqual([...WORKSPACE_PATTERNS]);
    }
  });

  it('fails with a stable code when package.json is not valid JSON', async () => {
    const root = project();
    writeFileSync(join(root, 'package.json'), '{');

    await expect(ensureWorkspacePatterns(root, 'npm')).rejects.toMatchObject({
      code: 'workspace.parse',
    });
  });
});
