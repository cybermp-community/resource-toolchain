/**
 * `hashAddonDirectory` is the identity a release installation is verified
 * against, so its exact output is part of the install contract. The other
 * suites seed the install record by calling the same function, which proves
 * nothing about the hash itself; this one compares a fixed tree with a digest
 * computed by hand once and pasted here.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { hashAddonDirectory } from '../src/addons/sources/path.js';

/** The one fixed tree: two files in two directories, sorted by path. */
const FILES: Record<string, string> = {
  'a.txt': 'alpha\n',
  'nested/b.txt': 'beta\n',
};

const created: string[] = [];

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it('hashes a fixed tree to the hand-computed digest', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cybermp-digest-'));
  created.push(dir);
  for (const [name, content] of Object.entries(FILES)) {
    const target = join(dir, name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }

  // sha256 over `file:a.txt\0alpha\n\0dir:nested\0file:nested/b.txt\0beta\n\0`,
  // confirmed once with `printf ... | sha256sum`.
  expect(await hashAddonDirectory(dir)).toBe(
    'sha256-fc597a55046823dca96c9ac24ec061717a648e691f435b85b528eeac11bd09c6',
  );
});
