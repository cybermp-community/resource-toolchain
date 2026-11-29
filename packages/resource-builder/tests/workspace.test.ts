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

/**
 * Assert `text`'s `packages:` value is one block sequence at `indent` listing
 * exactly {@link WORKSPACE_PATTERNS} in order.
 *
 * An offline structural check instead of a YAML parse: the property the editor
 * has to keep is a single consistent entry indentation, which is what a mixed
 * indentless/indented file breaks. `indent` is `''` for the indentless form.
 */
function assertBlockSequence(text: string, indent: string): void {
  const lines = text.split('\n');
  const header = lines.findIndex((line) => /^packages\s*:/.test(line));
  expect(header).toBeGreaterThanOrEqual(0);
  expect(lines[header]?.trim()).toBe('packages:');

  const listed: string[] = [];
  for (const line of lines.slice(header + 1)) {
    if (line.trim() === '' || line.trim().startsWith('#')) continue;
    if (!line.startsWith(`${indent}- `)) break;
    const value = line.slice(indent.length + 2).trim();
    expect(value).toMatch(/^".*"$/);
    listed.push(value.slice(1, -1));
  }
  expect(listed).toEqual([...WORKSPACE_PATTERNS]);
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

  it('keeps an indentless packages sequence indentless', () => {
    const text = 'packages:\n- "addons/*"\n\nallowBuilds:\n  esbuild: true\n';
    const out = addPatternsToPnpmWorkspace(text, WORKSPACE_PATTERNS);
    expect(out).toBe(
      'packages:\n- "addons/*"\n- "addons/*/browser"\n- "addons/*/client"\n' +
        '- "addons/*/server"\n- "addons/*/shared"\n\nallowBuilds:\n  esbuild: true\n',
    );
  });

  it('refuses a sequence entry that is not a scalar it can extend', () => {
    // `- key: value` is a mapping entry, `- [x]` a nested sequence and `- |` a
    // block scalar: appending a scalar next to any of them would either
    // mis-parse or silently drop the existing workspace membership.
    for (const entry of ['glob: "addons/*"', '[addons/*]', '|', '&globs x']) {
      const text = `packages:\n  - "addons/*"\n  - ${entry}\n`;
      expect(() => addPatternsToPnpmWorkspace(text, WORKSPACE_PATTERNS)).toThrowError(
        /workspace\.unsupported/,
      );
    }
  });

  it('accepts a quoted wildcard glob even though an unquoted one is an alias', () => {
    const out = addPatternsToPnpmWorkspace('packages:\n  - "*"\n', ['addons/*']);
    expect(out).toContain('  - "*"');
    expect(out).toContain('  - "addons/*"');
  });

  it('extends a block sequence across an unindented comment', () => {
    const input = 'packages:\n  - "addons/*"\n# plugin roots\n  - "plugins/*"\n';
    expect(addPatternsToPnpmWorkspace(input, ['addons/*/client'])).toBe(
      `${input}  - "addons/*/client"\n`,
    );
  });

  it('refuses nested packages values instead of inserting a second value', () => {
    expect(() => addPatternsToPnpmWorkspace('packages:\n  ["addons/*"]\n', ['addons/*/client']))
      .toThrow(/workspace\.unsupported/);
  });

  it('extends a quoted packages key without adding a duplicate key', () => {
    expect(addPatternsToPnpmWorkspace('"packages":\n- "addons/*"\n', ['addons/*/client']))
      .toBe('"packages":\n- "addons/*"\n- "addons/*/client"\n');
  });

  it('safely quotes a flow entry that contains double quotes', () => {
    expect(addPatternsToPnpmWorkspace(`packages: ['my"plugin/*']\n`, ['addons/*']))
      .toBe(`packages:\n  - "my\\"plugin/*"\n  - "addons/*"\n`);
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
  it('extends an indentless pnpm packages sequence without corrupting it', async () => {
    const root = project();
    const before = 'packages:\n- "addons/*"\n\nallowBuilds:\n  esbuild: true\n';
    writeFileSync(join(root, 'pnpm-workspace.yaml'), before);

    const added = await ensureWorkspacePatterns(root, 'pnpm');
    expect(added).toEqual([
      'addons/*/browser',
      'addons/*/client',
      'addons/*/server',
      'addons/*/shared',
    ]);

    const text = read(root, 'pnpm-workspace.yaml');
    // Offline structural check: the block sequence stays at column 0, which is
    // the style pnpm accepted before the edit; an indented entry here would
    // make the file's sequence internally inconsistent.
    assertBlockSequence(text, '');
    expect(text).toContain('allowBuilds:\n  esbuild: true');
    expect(text).not.toMatch(/^\s+- /m);

    expect(await ensureWorkspacePatterns(root, 'pnpm')).toEqual([]);
    expect(read(root, 'pnpm-workspace.yaml')).toBe(text);
  });

  it('refuses unsupported pnpm sequence syntax without writing', async () => {
    const root = project();
    const text = 'packages:\n  - "addons/*"\n  - [nested]\n';
    writeFileSync(join(root, 'pnpm-workspace.yaml'), text);

    await expect(ensureWorkspacePatterns(root, 'pnpm')).rejects.toMatchObject({
      code: 'workspace.unsupported',
    });
    expect(read(root, 'pnpm-workspace.yaml')).toBe(text);
  });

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
    assertBlockSequence(text, '  ');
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
