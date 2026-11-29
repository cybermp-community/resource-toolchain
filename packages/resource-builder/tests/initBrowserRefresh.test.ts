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
 *   anything is written or removed;
 * - the generated package records every file it owns (relative path + sha256),
 *   and only that record or an exact legacy template byte match authorizes a
 *   replacement or a removal; kept files are reported.
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { initNextSteps, initProject } from '../src/commands/init.js';
import { resolveInitAnswers, type Prompter } from '../src/prompts.js';
import {
  BROWSER_OWNERSHIP_FILE,
  browserFileDigest,
} from '../src/scaffold/browserOwnership.js';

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

/** Every regular file below `root`, relative and `/`-separated. */
function listFiles(root: string, prefix = ''): string[] {
  const paths: string[] = [];
  for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
    const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) paths.push(...listFiles(root, path));
    else paths.push(path);
  }
  return paths.sort();
}

/** The browser package directory of a scaffolded project. */
function browserDir(dir: string): string {
  return join(dir, 'addons/gamemode/browser');
}

/** The recorded browser ownership document. */
function ownership(dir: string): {
  version?: unknown;
  flavor?: unknown;
  files?: Record<string, string>;
} {
  return JSON.parse(
    readFileSync(join(browserDir(dir), BROWSER_OWNERSHIP_FILE), 'utf8'),
  ) as { version?: unknown; flavor?: unknown; files?: Record<string, string> };
}

/** A browser file path as the report names it, relative to the project. */
function browserPath(path: string): string {
  return `addons/gamemode/browser/${path}`;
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

it('records every generated browser file with its sha256', async () => {
  const dir = target('ownership-record');
  await initProject({ dir, install: false, browser: 'react' });

  const record = ownership(dir);
  expect(record.version).toBe(1);
  expect(record.flavor).toBe('react');
  expect(record.files).toBeTypeOf('object');

  const generated = listFiles(browserDir(dir)).filter((path) => path !== BROWSER_OWNERSHIP_FILE);
  expect(Object.keys(record.files ?? {}).sort()).toEqual(generated);
  for (const path of generated) {
    expect(record.files?.[path], path).toBe(
      browserFileDigest(readFileSync(join(browserDir(dir), path))),
    );
  }
  expect(record.files?.[BROWSER_OWNERSHIP_FILE]).toBeUndefined();
});

it('replaces a recorded generated file even when its bytes are not the current template', async () => {
  const dir = target('recorded-upgrade');
  await initProject({ dir, install: false, browser: 'html' });
  const entry = join(browserDir(dir), 'src/app.ts');
  // Pretend an older scaffold recorded a different generated body; the record,
  // not today's template, is what proves the path is disposable.
  const oldBody = 'export const generatedByAnOlderTemplate = true;\n';
  writeFileSync(entry, oldBody);
  const record = ownership(dir);
  record.files = { ...record.files, 'src/app.ts': browserFileDigest(oldBody) };
  writeFileSync(
    join(browserDir(dir), BROWSER_OWNERSHIP_FILE),
    `${JSON.stringify(record, null, 2)}\n`,
  );

  const report = await initProject({ dir, install: false, browser: 'html', force: true });

  expect(readFileSync(entry, 'utf8')).not.toBe(oldBody);
  expect(report.retained).toEqual([]);
  expect(ownership(dir).files?.['src/app.ts']).toBe(
    browserFileDigest(readFileSync(entry)),
  );
});

it('keeps a generated file the user changed on a same-flavor refresh and reports it', async () => {
  const dir = target('same-flavor-modified');
  await initProject({ dir, install: false, browser: 'html' });
  const entry = join(browserDir(dir), 'src/app.ts');
  const originalHash = ownership(dir).files?.['src/app.ts'];
  const edited = '// a local change\nexport const edited = true;\n';
  writeFileSync(entry, edited);

  const report = await initProject({ dir, install: false, browser: 'html', force: true });

  expect(readFileSync(entry, 'utf8')).toBe(edited);
  expect(report.retained).toContain(browserPath('src/app.ts'));
  expect(initNextSteps(report)).toContain(browserPath('src/app.ts'));
  // The old hash stays recorded: the edit is still recognizable next time.
  expect(ownership(dir).files?.['src/app.ts']).toBe(originalHash);
  expect(ownership(dir).files?.['src/app.ts']).not.toBe(browserFileDigest(edited));
});

it('keeps a modified generated page when --no-browser retires the flavor', async () => {
  const dir = target('no-browser-modified');
  await initProject({ dir, install: false, browser: 'html' });
  const entry = join(browserDir(dir), 'src/app.ts');
  const edited = '// keep this through retirement\nexport const edited = true;\n';
  writeFileSync(entry, edited);

  const report = await initProject({ dir, install: false, browser: false, force: true });

  expect(readFileSync(entry, 'utf8')).toBe(edited);
  expect(report.retained).toContain(browserPath('src/app.ts'));
  // Every untouched generated file is still retired.
  expect(existsSync(join(browserDir(dir), 'package.json'))).toBe(false);
  expect(existsSync(join(browserDir(dir), 'index.html'))).toBe(false);
  expect(existsSync(join(browserDir(dir), BROWSER_OWNERSHIP_FILE))).toBe(false);
  expect(manifest(dir)).not.toContain('cef_url');
});

it('keeps a modified previous-flavor file on a switch and reports it', async () => {
  const dir = target('switch-modified-stale');
  await initProject({ dir, install: false, browser: 'html' });
  const stale = join(browserDir(dir), 'src/app.ts');
  const edited = '// html only\nexport const edited = true;\n';
  writeFileSync(stale, edited);

  const report = await initProject({ dir, install: false, browser: 'react', force: true });

  expect(readFileSync(stale, 'utf8')).toBe(edited);
  expect(report.retained).toContain(browserPath('src/app.ts'));
  expect(existsSync(join(browserDir(dir), 'src/App.tsx'))).toBe(true);
  expect(ownership(dir).flavor).toBe('react');
  expect(ownership(dir).files?.['src/app.ts']).toBeUndefined();
});

it('keeps every legacy HTML file on --no-browser because ownership cannot be proven', async () => {
  const dir = target('legacy-bridge');
  await initProject({ dir, install: false, browser: 'html' });
  // A project scaffolded before ownership records existed: delete the record
  // and put back an app plus a hand-written helper the old template never had.
  rmSync(join(browserDir(dir), BROWSER_OWNERSHIP_FILE));
  const legacyApp = [
    'export function startApp(mount: HTMLElement): void {',
    "  mp.events.on('gamemode:sendToCef', (text: string) => {",
    '    mount.textContent = text;',
    '  });',
    '}',
    '',
  ].join('\n');
  const handWrittenBridge = [
    '// kept by the user, not generated by the old HTML template',
    'export function onCefMessage(listener: (text: string) => void): () => void {',
    "  mp.events.on('gamemode:sendToCef', listener);",
    "  return () => mp.events.off('gamemode:sendToCef', listener);",
    '}',
    '',
  ].join('\n');
  const custom = 'export const custom = true;\n';
  writeFileSync(join(browserDir(dir), 'src/app.ts'), legacyApp);
  writeFileSync(join(browserDir(dir), 'src/bridge.ts'), handWrittenBridge);
  writeFileSync(join(browserDir(dir), 'src/custom.ts'), custom);

  const report = await initProject({ dir, install: false, browser: false, force: true });

  // A legacy scaffold has no ownership record, so no file can be proven stale.
  // Every existing file survives and is reported, even one that still matches
  // today's template bytes.
  expect(readFileSync(join(browserDir(dir), 'src/bridge.ts'), 'utf8')).toBe(handWrittenBridge);
  expect(readFileSync(join(browserDir(dir), 'src/app.ts'), 'utf8')).toBe(legacyApp);
  expect(readFileSync(join(browserDir(dir), 'src/custom.ts'), 'utf8')).toBe(custom);
  expect(report.retained).toEqual(expect.arrayContaining([
    browserPath('src/app.ts'), browserPath('src/bridge.ts'), browserPath('src/custom.ts'),
    browserPath('src/style.css'), browserPath('package.json'),
  ]));
  expect(existsSync(join(browserDir(dir), 'src/style.css'))).toBe(true);
  expect(existsSync(join(browserDir(dir), 'package.json'))).toBe(true);
  expect(manifest(dir)).not.toContain('cef_url');
});

it('does not adopt or retire an unlisted file even when it equals today’s template', async () => {
  const dir = target('unlisted-template-match');
  await initProject({ dir, install: false, browser: 'html' });
  const record = ownership(dir);
  const marker = join(browserDir(dir), BROWSER_OWNERSHIP_FILE);
  const file = 'src/bridge.ts';
  const existing = readFileSync(join(browserDir(dir), file), 'utf8');
  delete record.files![file];
  writeFileSync(marker, JSON.stringify(record));

  const refreshed = await initProject({ dir, install: false, browser: 'html', force: true });
  expect(refreshed.retained).toContain(browserPath(file));
  expect(ownership(dir).files).not.toHaveProperty(file);

  await initProject({ dir, install: false, browser: false, force: true });
  expect(readFileSync(join(browserDir(dir), file), 'utf8')).toBe(existing);
});

it('refuses a switch that would overwrite a modified generated file', async () => {
  const dir = target('switch-modified-conflict');
  await initProject({ dir, install: false, browser: 'html' });
  const manifestFile = join(browserDir(dir), 'package.json');
  const pkg = JSON.parse(readFileSync(manifestFile, 'utf8')) as Record<string, unknown>;
  pkg['description'] = 'a local note';
  writeFileSync(manifestFile, `${JSON.stringify(pkg, null, 2)}\n`);
  const before = readFileSync(manifestFile, 'utf8');

  await expect(initProject({ dir, install: false, browser: 'react', force: true }))
    .rejects.toThrow(/init\.write.*package\.json/i);
  expect(readFileSync(manifestFile, 'utf8')).toBe(before);
  expect(existsSync(join(browserDir(dir), 'src/app.ts'))).toBe(true);
});

it('recognizes the prior flavor from the ownership record when package.json is edited', async () => {
  const dir = target('ownership-recognizes-flavor');
  await initProject({ dir, install: false, browser: 'svelte' });
  const packageFile = join(browserDir(dir), 'package.json');
  const pkg = JSON.parse(readFileSync(packageFile, 'utf8')) as Record<string, unknown>;
  pkg['description'] = 'still svelte';
  writeFileSync(packageFile, `${JSON.stringify(pkg, null, 2)}\n`);

  const answers = await resolveInitAnswers(
    { dir, force: true, noInput: true },
    silentPrompter,
  );

  expect(answers.browser).toBe('svelte');
});

it('keeps a non-record file at the ownership path on --no-browser', async () => {
  const dir = target('ownership-no-browser-user-file');
  await initProject({ dir, install: false, browser: 'html' });
  const record = join(browserDir(dir), BROWSER_OWNERSHIP_FILE);
  const userFile = 'hand-written notes, not a record\n';
  writeFileSync(record, userFile);

  const report = await initProject({ dir, install: false, browser: false, force: true });

  expect(readFileSync(record, 'utf8')).toBe(userFile);
  expect(report.retained).toContain(browserPath(BROWSER_OWNERSHIP_FILE));
  expect(report.retained).toContain(browserPath('package.json'));
  expect(existsSync(join(browserDir(dir), 'package.json'))).toBe(true);
  expect(manifest(dir)).not.toContain('cef_url');
});

it('refuses to overwrite a file that is not an ownership record', async () => {
  const dir = target('ownership-user-file');
  await initProject({ dir, install: false, browser: 'html' });
  const record = join(browserDir(dir), BROWSER_OWNERSHIP_FILE);
  writeFileSync(record, 'this is a user file, not a record\n');

  await expect(initProject({ dir, install: false, browser: 'html', force: true }))
    .rejects.toThrow(/init\.write.*ownership record/i);

  expect(readFileSync(record, 'utf8')).toBe('this is a user file, not a record\n');
  expect(existsSync(join(browserDir(dir), 'src/app.ts'))).toBe(true);
});

it('refuses to write the ownership record through a symlink', async () => {
  const dir = target('ownership-symlink');
  await initProject({ dir, install: false, browser: 'html' });
  const record = join(browserDir(dir), BROWSER_OWNERSHIP_FILE);
  const outside = join(TEMP, 'ownership-outside.json');
  const original = readFileSync(record, 'utf8');
  writeFileSync(outside, original);
  rmSync(record);
  symlinkSync(outside, record);

  await expect(initProject({ dir, install: false, browser: 'html', force: true }))
    .rejects.toThrow(/init\.write.*ownership record/i);

  expect(readFileSync(outside, 'utf8')).toBe(original);
  expect(lstatSync(record).isSymbolicLink()).toBe(true);
  expect(existsSync(join(browserDir(dir), 'src/app.ts'))).toBe(true);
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
