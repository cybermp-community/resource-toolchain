/**
 * Re-scaffolding a project must not turn `--force` into "delete the browser
 * realm". These tests pin the refresh contract:
 *
 * - a same-flavor refresh rewrites the files the flavor owns and keeps every
 *   other file, including hand-written sources;
 * - a flavor switch removes the previous flavor's files (and only those), so
 *   `src/App.vue` does not survive beside `src/App.tsx`;
 * - an explicit `--no-browser` removes the previous page files, while an
 *   omitted browser option keeps the choice the project already made;
 * - a symlink or a directory where a template file belongs is refused before
 *   anything is written or removed.
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { initProject } from '../src/commands/init.js';
import { resolveInitAnswers, type Prompter } from '../src/prompts.js';

const TEMP = mkdtempSync(join(tmpdir(), 'cybermp-browser-refresh-'));

function target(label: string): string {
  return join(TEMP, label);
}

afterAll(() => {
  rmSync(TEMP, { recursive: true, force: true });
});


/** The manifest, read as text; the browser toggle edits it in place. */
function manifest(dir: string): string {
  return readFileSync(join(dir, 'addons/gamemode/resource.toml'), 'utf8');
}

/** A prompter that fails if the resolver asks anything. */
const silentPrompter: Prompter = {
  input: () => Promise.reject(new Error('unexpected input prompt')),
  select: () => Promise.reject(new Error('unexpected select prompt')),
  checkbox: () => Promise.reject(new Error('unexpected checkbox prompt')),
  confirm: () => Promise.reject(new Error('unexpected confirm prompt')),
};

it('keeps hand-written browser files on a same-flavor refresh', async () => {
  const dir = target('same-flavor');
  await initProject({ dir, install: false, browser: 'html' });
  writeFileSync(
    join(dir, 'addons/gamemode/browser/src/custom.ts'),
    'export const custom = true;\n',
  );
  mkdirSync(join(dir, 'addons/gamemode/browser/notes'), { recursive: true });
  writeFileSync(join(dir, 'addons/gamemode/browser/notes/todo.md'), '# keep me\n');

  await initProject({ dir, install: false, browser: 'html', force: true });

  expect(existsSync(join(dir, 'addons/gamemode/browser/src/custom.ts'))).toBe(true);
  expect(existsSync(join(dir, 'addons/gamemode/browser/notes/todo.md'))).toBe(true);
  // The template files are still refreshed.
  expect(existsSync(join(dir, 'addons/gamemode/browser/src/app.ts'))).toBe(true);
  expect(existsSync(join(dir, 'addons/gamemode/browser/index.html'))).toBe(true);
});

it('removes the previous flavor on a switch and keeps unlisted files', async () => {
  const dir = target('switch');
  await initProject({ dir, install: false, browser: 'vue' });
  writeFileSync(join(dir, 'addons/gamemode/browser/src/custom.ts'), 'export const custom = 1;\n');

  await initProject({ dir, install: false, browser: 'react', force: true });

  const browser = join(dir, 'addons/gamemode/browser');
  expect(existsSync(join(browser, 'src/App.vue'))).toBe(false);
  expect(existsSync(join(browser, 'src/App.tsx'))).toBe(true);
  expect(existsSync(join(browser, 'src/custom.ts'))).toBe(true);
  const pkg = JSON.parse(readFileSync(join(browser, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
  };
  expect(pkg.dependencies?.['react']).toBeDefined();
});

it('removes the previous page on an explicit --no-browser and keeps user files', async () => {
  const dir = target('no-browser-existing');
  await initProject({ dir, install: false, browser: 'html' });
  writeFileSync(join(dir, 'addons/gamemode/browser/src/custom.ts'), 'export const custom = 1;\n');

  await initProject({ dir, install: false, browser: false, force: true });

  const browser = join(dir, 'addons/gamemode/browser');
  expect(existsSync(join(browser, 'index.html'))).toBe(false);
  expect(existsSync(join(browser, 'src/app.ts'))).toBe(false);
  expect(existsSync(join(browser, 'package.json'))).toBe(false);
  expect(existsSync(join(browser, 'src/custom.ts'))).toBe(true);

  const text = manifest(dir);
  expect(text).not.toContain('cef_url');
  expect(text).not.toContain('./browser/**/*');
});

it('prunes the browser tree when --no-browser leaves nothing behind', async () => {
  const dir = target('no-browser-clean');
  await initProject({ dir, install: false, browser: 'html' });

  await initProject({ dir, install: false, browser: false, force: true });

  expect(existsSync(join(dir, 'addons/gamemode/browser'))).toBe(false);
});

it('keeps the existing flavor when an --force refresh omits --browser', async () => {
  const dir = target('omitted-keeps-react');
  await initProject({ dir, install: false, browser: 'react' });

  await initProject({ dir, install: false, force: true });

  const browser = join(dir, 'addons/gamemode/browser');
  expect(existsSync(join(browser, 'src/App.tsx'))).toBe(true);
  expect(existsSync(join(browser, 'src/App.vue'))).toBe(false);
  expect(existsSync(join(browser, 'src/app.ts'))).toBe(false);
  const pkg = JSON.parse(readFileSync(join(browser, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
  };
  expect(pkg.dependencies?.['react']).toBeDefined();
});

it('resolves an omitted browser answer from the existing flavor', async () => {
  const dir = target('resolver-existing');
  await initProject({ dir, install: false, browser: 'react' });

  const answers = await resolveInitAnswers(
    { dir, force: true, noInput: true },
    silentPrompter,
  );

  expect(answers.browser).toBe('react');
});

it('resolves an omitted browser answer to no browser for a --no-browser project', async () => {
  const dir = target('resolver-none');
  await initProject({ dir, install: false, browser: false });

  const answers = await resolveInitAnswers(
    { dir, force: true, noInput: true },
    silentPrompter,
  );

  expect(answers.browser).toBe(false);
});

it('restores no-browser on an --force refresh of a project without a browser', async () => {
  const dir = target('omitted-keeps-none');
  await initProject({ dir, install: false, browser: false });

  await initProject({ dir, install: false, force: true });

  expect(existsSync(join(dir, 'addons/gamemode/browser'))).toBe(false);
  expect(manifest(dir)).not.toContain('cef_url');
});

it.skipIf(process.platform === 'win32')(
  'refuses to write through a symlinked browser directory',
  async () => {
    const dir = target('symlink');
    await initProject({ dir, install: false, browser: 'html' });
    const outside = target('symlink-outside');
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'sentinel.txt'), 'untouched\n');
    rmSync(join(dir, 'addons/gamemode/browser/src'), { recursive: true });
    symlinkSync(outside, join(dir, 'addons/gamemode/browser/src'), 'dir');

    await expect(
      initProject({ dir, install: false, browser: 'html', force: true }),
    ).rejects.toThrow(/init\.write|symbolic/i);

    expect(readFileSync(join(outside, 'sentinel.txt'), 'utf8')).toBe('untouched\n');
    expect(existsSync(join(outside, 'app.ts'))).toBe(false);
    // The symlink is still a symlink; it was not followed or replaced.
    expect(lstatSync(join(dir, 'addons/gamemode/browser/src')).isSymbolicLink()).toBe(true);
  },
);

it('refuses to replace a directory that sits on a template file path', async () => {
  const dir = target('dir-conflict');
  await initProject({ dir, install: false, browser: 'html' });
  const entry = join(dir, 'addons/gamemode/browser/src/app.ts');
  rmSync(entry, { recursive: true });
  mkdirSync(entry);
  writeFileSync(join(entry, 'keep.txt'), 'keep\n');

  await expect(
    initProject({ dir, install: false, browser: 'html', force: true }),
  ).rejects.toThrow(/init\.write/i);

  expect(readFileSync(join(entry, 'keep.txt'), 'utf8')).toBe('keep\n');
});

it('leaves the current manifest intact when a flavor switch cannot be staged', async () => {
  const dir = target('failed-switch');
  await initProject({ dir, install: false, browser: 'vue' });
  const before = `${manifest(dir)}# user note\n`;
  writeFileSync(join(dir, 'addons/gamemode/resource.toml'), before);
  const browser = join(dir, 'addons/gamemode/browser');
  mkdirSync(join(browser, 'src/App.tsx'));

  await expect(initProject({ dir, install: false, force: true, browser: 'react' }))
    .rejects.toThrow(/init\.write/);
  expect(manifest(dir)).toBe(before);
  expect(existsSync(join(browser, 'src/App.vue'))).toBe(true);
});

it('refuses a switch that would overwrite a user file on a new template path', async () => {
  const dir = target('user-entry-conflict');
  await initProject({ dir, install: false, browser: 'vue' });
  const browser = join(dir, 'addons/gamemode/browser');
  writeFileSync(join(browser, 'src/App.tsx'), 'user source\n');

  await expect(initProject({ dir, install: false, force: true, browser: 'react' }))
    .rejects.toThrow(/init\.write/);
  expect(readFileSync(join(browser, 'src/App.tsx'), 'utf8')).toBe('user source\n');
  expect(existsSync(join(browser, 'src/App.vue'))).toBe(true);
});

it('does not remove files from an unrecognized Vite project with --no-browser', async () => {
  const dir = target('custom-vite');
  const browser = join(dir, 'addons/gamemode/browser');
  mkdirSync(join(browser, 'src'), { recursive: true });
  const pkg = JSON.stringify({ name: 'my-page', scripts: { build: 'vite build' } });
  writeFileSync(join(browser, 'package.json'), pkg);
  writeFileSync(join(browser, 'src/app.ts'), 'custom\n');

  await initProject({ dir, install: false, force: true, browser: false });
  expect(readFileSync(join(browser, 'package.json'), 'utf8')).toBe(pkg);
  expect(readFileSync(join(browser, 'src/app.ts'), 'utf8')).toBe('custom\n');
});
