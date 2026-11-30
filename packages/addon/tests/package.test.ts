import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { isValidResourceName, readAddonPackage, RESERVED_RESOURCE_NAMES } from '../src/package.js';

const ROOT = mkdtempSync(join(tmpdir(), 'cybermp-addon-package-'));
let seq = 0;

/** A throwaway addon directory whose `package.json` holds exactly `fields`. */
function dirWith(fields: Record<string, unknown>): string {
  const dir = join(ROOT, `addon-${++seq}`);
  mkdirSync(dir);
  writeFileSync(join(dir, 'package.json'), JSON.stringify(fields));
  return dir;
}

/** A throwaway addon directory whose `package.json` holds `text` verbatim. */
function dirWithRaw(text: string): string {
  const dir = join(ROOT, `addon-${++seq}`);
  mkdirSync(dir);
  writeFileSync(join(dir, 'package.json'), text);
  return dir;
}

/** A throwaway directory without a `package.json`. */
function dirWithoutPackageJson(): string {
  const dir = join(ROOT, `addon-${++seq}`);
  mkdirSync(dir);
  return dir;
}

/** The reserved names, written out so a change to the constant is visible here. */
const RESERVED = ['final_redscripts', 'core', 'mp', 'resources'];

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

describe('readAddonPackage', () => {
  it('reads the cybermp marker', () => {
    const pkg = readAddonPackage(dirWith({ name: '@acme/hud', version: '1.2.0', cybermp: { resource: 'hud', requires: ['economy'] } }));
    expect(pkg.resource).toBe('hud');
    expect(pkg.requires).toEqual(['economy']);
  });
  it('rejects reserved names', () => {
    expect(() => readAddonPackage(dirWith({ cybermp: { resource: 'final_redscripts' } })))
      .toThrowError(/package\.reserved-name/);
  });
  it('rejects a missing marker', () => {
    expect(() => readAddonPackage(dirWith({}))).toThrowError(/package\.missing-marker/);
  });
  it('rejects an invalid resource name', () => {
    expect(isValidResourceName('Hud Core')).toBe(false);
  });
});

describe('package marker contract', () => {
  it('declares exactly the four reserved names', () => {
    expect([...RESERVED_RESOURCE_NAMES]).toEqual(RESERVED);
  });

  it('reports an absent package.json', () => {
    expect(() => readAddonPackage(dirWithoutPackageJson())).toThrowError(/package\.missing/);
  });

  it('reports malformed JSON', () => {
    expect(() => readAddonPackage(dirWithRaw('{'))).toThrowError(/package\.bad-json/);
  });

  it('reports a package.json that is not an object', () => {
    expect(() => readAddonPackage(dirWithRaw('"hud"'))).toThrowError(/package\.bad-json/);
    expect(() => readAddonPackage(dirWithRaw('[]'))).toThrowError(/package\.bad-json/);
  });

  it('reports a marker that is not an object', () => {
    expect(() => readAddonPackage(dirWith({ cybermp: 'hud' })))
      .toThrowError(/package\.missing-marker/);
    expect(() => readAddonPackage(dirWith({ cybermp: [] })))
      .toThrowError(/package\.missing-marker/);
  });

  it('reports a marker without a resource', () => {
    expect(() => readAddonPackage(dirWith({ cybermp: {} })))
      .toThrowError(/package\.missing-marker/);
  });

  it('rejects resource names that break the pattern', () => {
    for (const resource of ['Hud Core', '', '_hud', '-hud', 'HUD', 'hud!']) {
      expect(() => readAddonPackage(dirWith({ cybermp: { resource } })))
        .toThrowError(/package\.bad-resource-name/);
    }
  });

  it('rejects a non-string resource', () => {
    expect(() => readAddonPackage(dirWith({ cybermp: { resource: 7 } })))
      .toThrowError(/package\.bad-resource-name/);
  });

  it('rejects every reserved resource name', () => {
    for (const resource of RESERVED) {
      expect(() => readAddonPackage(dirWith({ cybermp: { resource } })))
        .toThrowError(/package\.reserved-name/);
    }
  });

  it('accepts the community hotreload resource name', () => {
    const pkg = readAddonPackage(dirWith({ cybermp: { resource: 'hotreload' } }));
    expect(pkg.resource).toBe('hotreload');
  });

  it('rejects a non-array requires', () => {
    expect(() => readAddonPackage(dirWith({ cybermp: { resource: 'hud', requires: 'economy' } })))
      .toThrowError(/package\.bad-requires/);
  });

  it('rejects non-string requires entries', () => {
    expect(() => readAddonPackage(dirWith({ cybermp: { resource: 'hud', requires: [1] } })))
      .toThrowError(/package\.bad-requires/);
    expect(() => readAddonPackage(dirWith({ cybermp: { resource: 'hud', requires: [null] } })))
      .toThrowError(/package\.bad-requires/);
  });

  it('rejects requires entries that break the pattern', () => {
    for (const entry of ['Hud Core', '', '_economy', 'HUD']) {
      expect(() => readAddonPackage(dirWith({ cybermp: { resource: 'hud', requires: [entry] } })))
        .toThrowError(/package\.bad-requires/);
    }
  });

  it('rejects reserved requires entries', () => {
    for (const entry of RESERVED) {
      expect(() => readAddonPackage(dirWith({ cybermp: { resource: 'hud', requires: [entry] } })))
        .toThrowError(/package\.bad-requires/);
    }
  });

  it('rejects duplicate requires entries', () => {
    expect(() =>
      readAddonPackage(dirWith({ cybermp: { resource: 'hud', requires: ['economy', 'economy'] } })),
    ).toThrowError(/package\.bad-requires/);
  });

  it('rejects a non-object build', () => {
    for (const build of ['esbuild', 0, null, true, []]) {
      expect(() => readAddonPackage(dirWith({ cybermp: { resource: 'hud', build } })))
        .toThrowError(/package\.bad-build/);
    }
  });

  it('keeps build: false as false', () => {
    expect(readAddonPackage(dirWith({ cybermp: { resource: 'hud', build: false } })).build).toBe(false);
  });

  it('rejects a non-positive or non-integer browser timeout', () => {
    for (const timeout of ['200', 0, -1, 1.5, null, true]) {
      const pkg = { cybermp: { resource: 'hud', build: { browser: { timeout } } } };
      expect(() => readAddonPackage(dirWith(pkg)))
        .toThrowError(/package\.bad-build.*browser\.timeout/);
    }
  });

  it('keeps a valid browser timeout', () => {
    const build = { browser: { build: 'npm run build', timeout: 1000 } };
    const pkg = readAddonPackage(dirWith({ cybermp: { resource: 'hud', build } }));
    expect(pkg.build).toEqual(build);
  });

  it('keeps a build object', () => {
    const build = { client: { entry: 'client/src/index.ts', format: 'iife' }, define: { DEV: '1' } };
    expect(readAddonPackage(dirWith({ cybermp: { resource: 'hud', build } })).build).toEqual(build);
  });

  it('defaults requires to [] and build to undefined', () => {
    const pkg = readAddonPackage(dirWith({ cybermp: { resource: 'hud' } }));
    expect(pkg.requires).toEqual([]);
    expect(pkg.build).toBeUndefined();
  });

  it('falls back to the resource name and 0.0.0 when name/version are missing', () => {
    const pkg = readAddonPackage(dirWith({ cybermp: { resource: 'hud' } }));
    expect(pkg.name).toBe('hud');
    expect(pkg.version).toBe('0.0.0');
  });

  it('falls back when name/version are not strings', () => {
    const pkg = readAddonPackage(dirWith({ name: 1, version: null, cybermp: { resource: 'hud' } }));
    expect(pkg.name).toBe('hud');
    expect(pkg.version).toBe('0.0.0');
  });

  it('keeps the npm name and version when present', () => {
    const pkg = readAddonPackage(
      dirWith({ name: '@acme/hud', version: '1.2.0', cybermp: { resource: 'hud' } }),
    );
    expect(pkg.name).toBe('@acme/hud');
    expect(pkg.version).toBe('1.2.0');
  });

  it('resolves dir to an absolute path', () => {
    const dir = dirWith({ cybermp: { resource: 'hud' } });
    expect(readAddonPackage(dir).dir).toBe(dir);
  });

  it('preserves requires order', () => {
    const pkg = readAddonPackage(
      dirWith({ cybermp: { resource: 'hud', requires: ['zeta', 'alpha'] } }),
    );
    expect(pkg.requires).toEqual(['zeta', 'alpha']);
  });

  it('accepts every legal name shape', () => {
    for (const name of ['hud', 'a', '9_9', 'hud-2_x']) {
      expect(isValidResourceName(name)).toBe(true);
      expect(readAddonPackage(dirWith({ cybermp: { resource: name } })).resource).toBe(name);
    }
  });
});
