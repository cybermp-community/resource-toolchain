import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { LockEntry } from '../src/addons/lock.js';
import { readLock, writeLock } from '../src/addons/lock.js';

let ROOT: string;
let EMPTY_ROOT: string;

beforeEach(() => {
  ROOT = mkdtempSync(join(tmpdir(), 'cybermp-lock-'));
  EMPTY_ROOT = mkdtempSync(join(tmpdir(), 'cybermp-lock-empty-'));
});

afterEach(() => {
  rmSync(ROOT, { recursive: true, force: true });
  rmSync(EMPTY_ROOT, { recursive: true, force: true });
});

function entry(): LockEntry {
  return { source: 'release', resolved: '1.2.0', tag: 'v1.2.0', integrity: 'sha256-abc' };
}

describe('lock file', () => {
  it('round-trips entries deterministically', () => {
    writeLock(ROOT, { version: 1, addons: { zeta: entry(), alpha: entry() } });
    expect(readFileSync(join(ROOT, 'cybermp.lock.json'), 'utf8').indexOf('"alpha"')).toBeLessThan(
      readFileSync(join(ROOT, 'cybermp.lock.json'), 'utf8').indexOf('"zeta"'),
    );
  });

  it('rejects an unsupported lock version', () => {
    writeFileSync(join(ROOT, 'cybermp.lock.json'), JSON.stringify({ version: 2, addons: {} }));
    expect(() => readLock(ROOT)).toThrowError(/lock\.unsupported-version/);
  });

  it('treats a missing lock as empty', () => {
    expect(readLock(EMPTY_ROOT)).toEqual({ version: 1, addons: {} });
  });
});

describe('writeLock', () => {
  it('writes two-space indented JSON with a trailing newline', () => {
    writeLock(ROOT, { version: 1, addons: { hud: entry() } });
    expect(readFileSync(join(ROOT, 'cybermp.lock.json'), 'utf8')).toBe(
      `{\n  "version": 1,\n  "addons": {\n    "hud": {\n      "source": "release",\n      "resolved": "1.2.0",\n      "integrity": "sha256-abc",\n      "tag": "v1.2.0"\n    }\n  }\n}\n`,
    );
  });

  it('writes entries sorted by resource name regardless of insertion order', () => {
    writeLock(ROOT, { version: 1, addons: { zeta: entry(), beta: entry(), alpha: entry() } });
    const lock = readLock(ROOT);
    expect(Object.keys(lock.addons)).toEqual(['alpha', 'beta', 'zeta']);
  });

  it('reads back what it wrote', () => {
    const lock = {
      version: 1 as const,
      addons: {
        local: { source: 'path' as const, resolved: '0.1.0', path: '../addons/local' },
        remote: {
          source: 'release' as const,
          resolved: '2.0.0',
          url: 'https://example.com/hud.zip',
          pinned: true,
        },
      },
    };
    writeLock(ROOT, lock);
    expect(readLock(ROOT)).toEqual(lock);
  });
});

describe('readLock', () => {
  it('reports malformed JSON as lock.parse', () => {
    writeFileSync(join(ROOT, 'cybermp.lock.json'), '{ not json');
    expect(() => readLock(ROOT)).toThrowError(/lock\.parse/);
  });

  it('rejects a version other than 1', () => {
    writeFileSync(join(ROOT, 'cybermp.lock.json'), JSON.stringify({ version: '1', addons: {} }));
    expect(() => readLock(ROOT)).toThrowError(/lock\.unsupported-version/);
  });

  it('rejects an addons value that is not a table', () => {
    writeFileSync(join(ROOT, 'cybermp.lock.json'), JSON.stringify({ version: 1, addons: [] }));
    expect(() => readLock(ROOT)).toThrowError(/lock\.parse/);
  });

  it('rejects an entry without a source', () => {
    writeFileSync(
      join(ROOT, 'cybermp.lock.json'),
      JSON.stringify({ version: 1, addons: { hud: { resolved: '1.0.0' } } }),
    );
    expect(() => readLock(ROOT)).toThrowError(/lock\.parse/);
  });

  it('rejects an unknown entry key instead of dropping it', () => {
    writeFileSync(
      join(ROOT, 'cybermp.lock.json'),
      JSON.stringify({
        version: 1,
        addons: { hud: { source: 'release', resolved: '1.0.0', integrityHash: 'sha256-abc' } },
      }),
    );
    expect(() => readLock(ROOT)).toThrowError(/lock\.parse.*unknown key `integrityHash`/);
  });

  it('rejects a misspelled root key instead of reading an empty lock', () => {
    writeFileSync(
      join(ROOT, 'cybermp.lock.json'),
      JSON.stringify({
        version: 1,
        addon: { hud: { source: 'release', resolved: '1.0.0' } },
      }),
    );
    expect(() => readLock(ROOT)).toThrowError(/lock\.parse.*unknown key `addon`/);
  });

  it('rejects null addons', () => {
    writeFileSync(
      join(ROOT, 'cybermp.lock.json'),
      JSON.stringify({ version: 1, addons: null }),
    );
    expect(() => readLock(ROOT)).toThrowError(/lock\.parse/);
  });

  it('rejects a key that is not a resource name', () => {
    for (const key of ['a/b', '../escape', 'Hud', '.']) {
      writeFileSync(
        join(ROOT, 'cybermp.lock.json'),
        JSON.stringify({ version: 1, addons: { [key]: { source: 'release', resolved: '1.0.0' } } }),
      );
      expect(() => readLock(ROOT)).toThrowError(/lock\.parse.*resource name/);
    }
  });

  it('rejects a key the toolchain reserves', () => {
    for (const key of ['final_redscripts', 'core']) {
      writeFileSync(
        join(ROOT, 'cybermp.lock.json'),
        JSON.stringify({ version: 1, addons: { [key]: { source: 'release', resolved: '1.0.0' } } }),
      );
      expect(() => readLock(ROOT)).toThrowError(/lock\.parse.*reserved/);
    }
  });
});
