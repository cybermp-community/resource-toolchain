import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const created: string[] = [];

function tempProject(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cybermp-config-')));
  created.push(dir);
  return dir;
}

function emptyDir(): string {
  return tempProject();
}

function dirWithConfig(config: Record<string, unknown>): string {
  const dir = tempProject();
  writeFileSync(join(dir, 'cybermp.config.json'), JSON.stringify(config));
  return dir;
}

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The message `loadConfig` rejects with, or a failure when it accepts the config. */
async function loadError(config: Record<string, unknown>): Promise<string> {
  try {
    await loadConfig(dirWithConfig(config));
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error(`expected loadConfig to reject ${JSON.stringify(config)}`);
}

describe('loadConfig', () => {
  it('returns defaults without a config file', async () => {
    const root = emptyDir();
    const c = await loadConfig(root);
    expect(c.resourcesDir).toBe(join(realpathSync(root), 'resources'));
    expect(c.workDir).toBe(join(realpathSync(root), '.cybermp'));
    expect(c.addons.local).toEqual(['addons/*']);
    expect(c.redscripts.enabled).toBe(true);
  });

  it('rejects unknown config keys', async () => {
    await expect(loadConfig(dirWithConfig({ serverToml: 'x' }))).rejects.toThrowError(
      /config\.unknown-key/,
    );
  });

  it('rejects a build block in project config', async () => {
    await expect(loadConfig(dirWithConfig({ build: {} }))).rejects.toThrowError(
      /config\.unknown-key/,
    );
  });

  it('resolves relative paths against the project root', async () => {
    const dir = dirWithConfig({ resourcesDir: 'dist/res' });
    const c = await loadConfig(dir);
    expect(c.resourcesDir).toBe(join(realpathSync(dir), 'dist/res'));
  });

  it('fills every nested default', async () => {
    const c = await loadConfig(emptyDir());
    expect(c.addons.order).toEqual([]);
    expect(c.addons.overrides).toEqual({});
    expect(c.addons.disabled).toEqual([]);
    expect(c.addons.extraResources).toEqual([]);
    expect(c.redscripts.compilerVersion).toBe('0.5.31');
    expect(c.redscripts.baseline).toBe('core');
    expect(c.redscripts.output).toBe('final_redscripts');
    expect(c.redscripts.platform).toBeUndefined();
    expect(c.server.platforms).toEqual([process.platform === 'win32' ? 'win' : 'linux']);
    expect(c.server.version).toBeUndefined();
  });

  it('keeps a complete config and resolves workDir', async () => {
    const dir = dirWithConfig({
      resourcesDir: 'out/res',
      workDir: '.work',
      addons: {
        local: ['vendor/*', 'addons/*'],
        order: ['economy', 'hud'],
        overrides: { hud: { cef_url: 'http://localhost:5173', hotreload: true } },
        disabled: ['old'],
        extraResources: ['manual'],
      },
      redscripts: {
        enabled: false,
        compilerVersion: '1.0.2',
        platform: 'win',
        baseline: 'vendor/base.redscripts',
        output: 'reds',
      },
      server: { platforms: ['win', 'linux'], version: 'v4.0.5-beta.2' },
    });
    const c = await loadConfig(dir);
    expect(c.root).toBe(realpathSync(dir));
    expect(c.resourcesDir).toBe(join(realpathSync(dir), 'out/res'));
    expect(c.workDir).toBe(join(realpathSync(dir), '.work'));
    expect(c.addons).toEqual({
      local: ['vendor/*', 'addons/*'],
      order: ['economy', 'hud'],
      overrides: { hud: { cef_url: 'http://localhost:5173', hotreload: true } },
      disabled: ['old'],
      extraResources: ['manual'],
    });
    expect(c.redscripts).toEqual({
      enabled: false,
      compilerVersion: '1.0.2',
      platform: 'win',
      baseline: 'vendor/base.redscripts',
      output: 'reds',
    });
    expect(c.server).toEqual({ platforms: ['win', 'linux'], version: 'v4.0.5-beta.2' });
  });

  it('rejects an unknown nested key', async () => {
    await expect(loadConfig(dirWithConfig({ addons: { nope: true } }))).rejects.toThrowError(
      /config\.unknown-key/,
    );
  });

  it('rejects an unknown addon override field', async () => {
    await expect(
      loadConfig(dirWithConfig({ addons: { overrides: { hud: { file: 'x.js' } } } })),
    ).rejects.toThrowError(/config\.unknown-key/);
  });

  it('rejects a value of the wrong type', async () => {
    await expect(
      loadConfig(dirWithConfig({ redscripts: { enabled: 'yes' } })),
    ).rejects.toThrowError(/config\.bad-type/);
  });

  it('rejects malformed JSON', async () => {
    const dir = tempProject();
    writeFileSync(join(dir, 'cybermp.config.json'), '{ "resourcesDir": ');
    await expect(loadConfig(dir)).rejects.toThrowError(/config\.parse/);
  });

  it('rejects an addons.local glob with a parent segment', async () => {
    await expect(
      loadConfig(dirWithConfig({ addons: { local: ['../shared/*'] } })),
    ).rejects.toThrowError(/config\.bad-type.*\.\.\/shared/);
  });

  it('rejects an absolute addons.local glob', async () => {
    await expect(
      loadConfig(dirWithConfig({ addons: { local: ['/tmp/addons/*'] } })),
    ).rejects.toThrowError(/config\.bad-type.*\/tmp\/addons/);
  });

  it('rejects a redscripts.output that is not a resource name', async () => {
    for (const output of ['../evil', 'Core', 'a/b', '']) {
      const message = await loadError({ redscripts: { output } });
      expect(message).toMatch(/config\.bad-value/);
      // The message states the shape it accepts, so the fix is obvious.
      expect(message).toContain('^[a-z0-9][a-z0-9_-]*$');
    }
  });

  it('rejects a reserved redscripts.output', async () => {
    for (const output of ['core', 'mp', 'resources', 'hotreload']) {
      const message = await loadError({ redscripts: { output } });
      expect(message).toMatch(/config\.bad-value/);
      expect(message).toContain('reserved');
    }
  });
});

describe('redscripts.baseline none', () => {
  const saved = process.env.CYBERMP_REDSCRIPT_COMPILER;

  afterEach(() => {
    if (saved === undefined) delete process.env.CYBERMP_REDSCRIPT_COMPILER;
    else process.env.CYBERMP_REDSCRIPT_COMPILER = saved;
  });

  it('rejects none without a compiler override, naming the variable', async () => {
    delete process.env.CYBERMP_REDSCRIPT_COMPILER;

    const message = await loadError({ redscripts: { baseline: 'none' } });
    expect(message).toMatch(/config\.bad-value/);
    expect(message).toContain('0.5.31');
    expect(message).toContain('`-b`');
    expect(message).toContain('CYBERMP_REDSCRIPT_COMPILER');
  });

  it('accepts none when CYBERMP_REDSCRIPT_COMPILER is set', async () => {
    process.env.CYBERMP_REDSCRIPT_COMPILER = '/tmp/redscript-cli';

    const config = await loadConfig(dirWithConfig({ redscripts: { baseline: 'none' } }));
    expect(config.redscripts.baseline).toBe('none');
  });
});
