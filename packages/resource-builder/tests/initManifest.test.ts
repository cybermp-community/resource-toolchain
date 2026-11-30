/**
 * The browser toggle edits the shipped manifest as text. A CLI packaged from a
 * checkout with CRLF line endings must still find the CEF declaration and the
 * file list, so these tests feed the real template converted to CRLF into the
 * pure editor and assert both the content and the preserved endings.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { applyBrowserToManifest } from '../src/commands/init.js';
import { renderTree } from '../src/scaffold/render.js';

const TEMPLATE = fileURLToPath(
  new URL('../templates/project-default/addons/gamemode/resource.toml', import.meta.url),
);

/** The real manifest with every line ending converted to CRLF. */
async function crlfTemplate(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'cybermp-crlf-'));
  try {
    writeFileSync(join(dir, 'resource.toml'), readFileSync(TEMPLATE, 'utf8').replace(/\r?\n/g, '\r\n'));
    const files = await renderTree(dir, { PROJECT_NAME: 'crlf-demo' });
    return files.get('resource.toml')!;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

it('adds the browser file glob to a CRLF template and keeps every CRLF', async () => {
  const text = applyBrowserToManifest(await crlfTemplate(), 'html');

  expect(text).toContain('cef_url = "./browser/index.html"');
  expect(text).toContain('file = ["./browser/**/*", "./assets/**/*"]');
  // Every LF still has its CR; the edit did not normalise the file.
  expect(text).not.toMatch(/[^\r]\n/);
});

it('removes the CEF declaration from a CRLF template without leaving a stray line', async () => {
  const text = applyBrowserToManifest(await crlfTemplate(), false);

  expect(text).not.toContain('cef_url');
  expect(text).toContain('file = ["./assets/**/*"]');
  expect(text).not.toMatch(/[^\r]\n/);
  expect(text).not.toMatch(/\r\r\n/);
});

it('is idempotent when the browser lines are already applied', () => {
  const once = applyBrowserToManifest(readFileSync(TEMPLATE, 'utf8'), 'html');
  expect(applyBrowserToManifest(once, 'html')).toBe(once);
});
