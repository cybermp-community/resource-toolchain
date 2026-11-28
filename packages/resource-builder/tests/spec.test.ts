/**
 * `parseAddonSpec` resolves a bare name against the project root the caller
 * gives it. The process working directory is the wrong base: `cybermp add
 * addons/hud` run from a package subdirectory must still see the addon the
 * project's config will register.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { parseAddonSpec } from '../src/addons/sources/spec.js';

const created: string[] = [];

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it('reads a bare path relative to the project root, not the process cwd', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cybermp-spec-')));
  created.push(root);
  mkdirSync(join(root, 'addons', 'hud'), { recursive: true });
  mkdirSync(join(root, 'nested'), { recursive: true });

  const cwd = process.cwd();
  process.chdir(join(root, 'nested'));
  try {
    // From a subdirectory `addons/hud` does not exist relative to the cwd, so
    // the parser would call it an npm name (and refuse the slash)...
    expect(() => parseAddonSpec('addons/hud')).toThrowError(/spec\.npm/);
    // ...but it does relative to the project root, which is what gets registered.
    expect(parseAddonSpec('addons/hud', { root })).toEqual({
      kind: 'path',
      path: 'addons/hud',
    });
  } finally {
    process.chdir(cwd);
  }
});
