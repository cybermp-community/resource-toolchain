import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  claimOwnedDir,
  cleanOwnedDirs,
  dropOwnedDir,
  materializeAddon,
  REGISTRY_FILENAME,
} from '../src/addons/materialize.js';
import type { ResolvedAddon } from '../src/addons/types.js';

const FIXTURES = fileURLToPath(new URL('./fixtures/materialize', import.meta.url));
const OK_DIR = join(FIXTURES, 'ok');
const STRING_FILE_DIR = join(FIXTURES, 'string-file');
const EMPTY_DIR = join(FIXTURES, 'empty');
const ESCAPE_DIR = join(FIXTURES, 'escape');

// `workDir/resources` stands in for the project's `<root>/.cybermp` and
// `<root>/resources` pair: the registry lives in the work dir, never inside the
// resources dir, and the caller passes its path explicitly.
let WORK: string;
let OUT: string;
let REGISTRY: string;

beforeEach(() => {
  WORK = realpathSync(mkdtempSync(join(tmpdir(), 'cybermp-materialize-')));
  OUT = join(WORK, 'resources');
  REGISTRY = join(WORK, REGISTRY_FILENAME);
});

afterEach(() => {
  rmSync(WORK, { recursive: true, force: true });
});

/** A resolved addon; `prebuilt` by default so the `browser/` fixture is copied. */
function addon(dir: string, name: string, overrides: Partial<ResolvedAddon> = {}): ResolvedAddon {
  return {
    name,
    dir,
    version: '1.0.0',
    source: 'local',
    requires: [],
    kind: 'prebuilt',
    ...overrides,
  };
}

/** The registry file as written: one `{ name, owner }` per claim. */
function readRegistryFile(): Array<{ name: string; owner: string }> {
  return JSON.parse(readFileSync(REGISTRY, 'utf8')) as Array<{ name: string; owner: string }>;
}

describe('materializeAddon', () => {
  it('copies the manifest and referenced files only', async () => {
    const files = await materializeAddon(addon(OK_DIR, 'hud'), OUT, REGISTRY);
    expect(files).toContain('resource.toml');
    expect(files).toContain('browser/index.html');
    expect(existsSync(join(OUT, 'hud/src/secret.ts'))).toBe(false);
  });

  it('materializes an addon whose file key is a single string', async () => {
    const files = await materializeAddon(addon(STRING_FILE_DIR, 'single'), OUT, REGISTRY);
    expect(files).toContain('browser/index.html');
  });

  it('materializes a metadata-only addon', async () => {
    const files = await materializeAddon(addon(EMPTY_DIR, 'meta'), OUT, REGISTRY);
    expect(files).toEqual(['resource.toml']);
  });

  it('applies cef_url overrides to the copy, not the source', async () => {
    await materializeAddon(addon(OK_DIR, 'hud'), OUT, REGISTRY, {
      cef_url: 'http://localhost:5173',
    });
    expect(readFileSync(join(OUT, 'hud/resource.toml'), 'utf8')).toContain('http://localhost:5173');
    expect(readFileSync(join(OK_DIR, 'resource.toml'), 'utf8')).not.toContain('localhost');
  });

  it('adds an override the manifest does not declare', async () => {
    await materializeAddon(addon(EMPTY_DIR, 'meta'), OUT, REGISTRY, { hotreload: true });
    expect(readFileSync(join(OUT, 'meta/resource.toml'), 'utf8')).toContain('hotreload = true');
  });

  it('refuses to overwrite a directory it does not own', async () => {
    mkdirSync(join(OUT, 'hud'), { recursive: true });
    await expect(materializeAddon(addon(OK_DIR, 'hud'), OUT, REGISTRY)).rejects.toThrowError(
      /materialize\.not-owned/,
    );
  });

  it('rebuilds a directory it owns and keeps the registry sorted', async () => {
    await materializeAddon(addon(OK_DIR, 'hud'), OUT, REGISTRY);
    await materializeAddon(addon(EMPTY_DIR, 'meta'), OUT, REGISTRY);
    expect(existsSync(join(OUT, REGISTRY_FILENAME))).toBe(false);
    expect(readRegistryFile()).toEqual([
      { name: 'hud', owner: 'addon' },
      { name: 'meta', owner: 'addon' },
    ]);

    await materializeAddon(addon(EMPTY_DIR, 'hud'), OUT, REGISTRY);
    expect(existsSync(join(OUT, 'hud/browser'))).toBe(false);
    expect(existsSync(join(OUT, 'hud/resource.toml'))).toBe(true);
  });

  it('cleans only owned dirs', async () => {
    await materializeAddon(addon(OK_DIR, 'hud'), OUT, REGISTRY);
    mkdirSync(join(OUT, 'manual'), { recursive: true });
    cleanOwnedDirs(REGISTRY, OUT);
    expect(existsSync(join(OUT, 'hud'))).toBe(false);
    expect(existsSync(join(OUT, 'manual'))).toBe(true);
  });

  it('cleans only the named subset of owned directories', async () => {
    await materializeAddon(addon(OK_DIR, 'hud'), OUT, REGISTRY);
    await materializeAddon(addon(EMPTY_DIR, 'meta'), OUT, REGISTRY);
    cleanOwnedDirs(REGISTRY, OUT, new Set(['hud']));
    expect(existsSync(join(OUT, 'hud'))).toBe(false);
    expect(existsSync(join(OUT, 'meta'))).toBe(true);
  });

  it('prunes a registry entry once its directory is removed', async () => {
    await materializeAddon(addon(OK_DIR, 'hud'), OUT, REGISTRY);
    cleanOwnedDirs(REGISTRY, OUT);
    expect(readRegistryFile()).toEqual([]);
  });

  it('keeps a registry entry whose directory is already gone', async () => {
    await materializeAddon(addon(OK_DIR, 'hud'), OUT, REGISTRY);
    await materializeAddon(addon(EMPTY_DIR, 'meta'), OUT, REGISTRY);
    rmSync(join(OUT, 'meta'), { recursive: true, force: true });

    cleanOwnedDirs(REGISTRY, OUT);
    expect(readRegistryFile()).toEqual([{ name: 'meta', owner: 'addon' }]);
  });

  it('treats a hand-made directory under a pruned name as foreign', async () => {
    await materializeAddon(addon(OK_DIR, 'hud'), OUT, REGISTRY);
    cleanOwnedDirs(REGISTRY, OUT);
    mkdirSync(join(OUT, 'hud'), { recursive: true });

    await expect(materializeAddon(addon(OK_DIR, 'hud'), OUT, REGISTRY)).rejects.toThrowError(
      /materialize\.not-owned/,
    );
    expect(existsSync(join(OUT, 'hud'))).toBe(true);
  });
});

describe('materializeAddon kind and path rules', () => {
  it('skips the browser subtree and scripts for source addons', async () => {
    const files = await materializeAddon(addon(OK_DIR, 'hud', { kind: 'source' }), OUT, REGISTRY);
    expect(files).toEqual(['resource.toml']);
    expect(existsSync(join(OUT, 'hud/browser'))).toBe(false);
    expect(existsSync(join(OUT, 'hud/client.js'))).toBe(false);
  });

  it('refuses a path that escapes the addon directory', async () => {
    await expect(materializeAddon(addon(ESCAPE_DIR, 'escape'), OUT, REGISTRY)).rejects.toThrowError(
      /materialize\.path-outside/,
    );
    expect(existsSync(join(OUT, 'escape/../outside.js'))).toBe(false);
  });

  it('refuses a file pattern that names the addon root', async () => {
    // `file = "."` passes as a glob match on the root; the validator reports it
    // as path.outside-package and the builder refuses it with its own area.
    const addonDir = join(WORK, 'addons/rootfile');
    mkdirSync(addonDir, { recursive: true });
    writeFileSync(join(addonDir, 'resource.toml'), 'file = ["."]\n');

    await expect(materializeAddon(addon(addonDir, 'rootfile'), OUT, REGISTRY)).rejects.toThrowError(
      /materialize\.path-outside.*names no file/,
    );
    expect(existsSync(join(OUT, 'rootfile'))).toBe(false);
  });

  it('refuses a glob match that is a symlink out of the addon', async () => {
    const addonDir = join(WORK, 'addons/linked');
    mkdirSync(addonDir, { recursive: true });
    writeFileSync(join(addonDir, 'resource.toml'), 'file = ["./linked.js"]\n');
    writeFileSync(join(WORK, 'outside.js'), '// outside the addon\n');
    symlinkSync(join(WORK, 'outside.js'), join(addonDir, 'linked.js'), 'file');

    await expect(materializeAddon(addon(addonDir, 'linked'), OUT, REGISTRY)).rejects.toThrowError(
      /materialize\.path-outside/,
    );
    expect(existsSync(join(OUT, 'linked/linked.js'))).toBe(false);
    expect(readFileSync(join(WORK, 'outside.js'), 'utf8')).toContain('outside the addon');
  });

  it('ignores a node_modules match whose symlink resolves outside the addon', async () => {
    // The shape `pnpm install` leaves in a realm package: a real `browser/`
    // plus `browser/node_modules/<pkg>` links into a store outside the addon.
    // The glob matches the links, but an installed dependency tree is never
    // shipped, so it must neither fail the copy nor appear in the result.
    const addonDir = join(WORK, 'addons/installed');
    mkdirSync(join(addonDir, 'browser/node_modules'), { recursive: true });
    writeFileSync(join(addonDir, 'resource.toml'), 'file = ["./browser/**/*"]\n');
    writeFileSync(join(addonDir, 'browser/index.html'), '<!doctype html><title>ui</title>\n');
    mkdirSync(join(WORK, 'store/vite'), { recursive: true });
    writeFileSync(join(WORK, 'store/vite/index.js'), 'export {};\n');
    symlinkSync(join(WORK, 'store/vite'), join(addonDir, 'browser/node_modules/vite'), 'dir');

    const files = await materializeAddon(addon(addonDir, 'installed'), OUT, REGISTRY);

    expect(files).toEqual(['resource.toml', 'browser/index.html']);
    expect(existsSync(join(OUT, 'installed/browser/index.html'))).toBe(true);
    expect(existsSync(join(OUT, 'installed/browser/node_modules'))).toBe(false);
  });

  it('keeps a remote cef_url out of the copy', async () => {
    const files = await materializeAddon(addon(STRING_FILE_DIR, 'single'), OUT, REGISTRY, {
      cef_url: 'https://cef.example.test/index.html',
    });
    expect(files).not.toContain('cef.example.test');
    expect(readFileSync(join(OUT, 'single/resource.toml'), 'utf8')).toContain(
      'https://cef.example.test/index.html',
    );
  });
});

describe('ownership registry', () => {
  it('records the owner of every claim', async () => {
    await materializeAddon(addon(OK_DIR, 'hud'), OUT, REGISTRY);
    await claimOwnedDir(REGISTRY, OUT, 'final_redscripts', 'redscripts');

    expect(readRegistryFile()).toEqual([
      { name: 'final_redscripts', owner: 'redscripts' },
      { name: 'hud', owner: 'addon' },
    ]);
  });

  it('reads a names-only registry from an older build as addon copies', async () => {
    writeFileSync(REGISTRY, '["hud"]\n');
    await claimOwnedDir(REGISTRY, OUT, 'final_redscripts', 'redscripts');

    expect(readRegistryFile()).toEqual([
      { name: 'final_redscripts', owner: 'redscripts' },
      { name: 'hud', owner: 'addon' },
    ]);
  });

  it('drops a directory once its last claim is gone', async () => {
    await materializeAddon(addon(OK_DIR, 'hud'), OUT, REGISTRY);
    await dropOwnedDir(REGISTRY, OUT, 'hud', 'addon');

    expect(existsSync(join(OUT, 'hud'))).toBe(false);
    expect(readRegistryFile()).toEqual([]);
  });

  it('keeps a directory another owner still claims', async () => {
    // The build refuses this pairing (`config.bad-value`), but the registry
    // itself must never let one stage delete another stage's directory.
    await materializeAddon(addon(OK_DIR, 'hud'), OUT, REGISTRY);
    await claimOwnedDir(REGISTRY, OUT, 'hud', 'redscripts');

    await dropOwnedDir(REGISTRY, OUT, 'hud', 'redscripts');

    expect(existsSync(join(OUT, 'hud/resource.toml'))).toBe(true);
    expect(readRegistryFile()).toEqual([{ name: 'hud', owner: 'addon' }]);
  });

  it('leaves a foreign directory alone when it holds no claim', async () => {
    mkdirSync(join(OUT, 'manual'), { recursive: true });
    await dropOwnedDir(REGISTRY, OUT, 'manual', 'redscripts');

    expect(existsSync(join(OUT, 'manual'))).toBe(true);
  });

  it('refuses a claim that is not a single path segment', async () => {
    await expect(
      claimOwnedDir(REGISTRY, OUT, '../escape', 'redscripts'),
    ).rejects.toThrowError(/redscripts\.bad-name/);
  });
});
