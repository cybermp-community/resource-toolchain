import { expect, it } from 'vitest';
import { isIgnoredWatchPath } from '../src/build/watch/ignore.js';

it('watches source and manifest files', () => {
  expect(isIgnoredWatchPath('client/src/index.ts')).toBe(false);
  expect(isIgnoredWatchPath('resource.toml')).toBe(false);
  expect(isIgnoredWatchPath('assets/reds/test.reds')).toBe(false);
});

it('ignores dependency and repository directories at any depth', () => {
  expect(isIgnoredWatchPath('client/node_modules/pkg/index.js')).toBe(true);
  expect(isIgnoredWatchPath('node_modules/pkg/index.js')).toBe(true);
  expect(isIgnoredWatchPath('.git/index')).toBe(true);
});

it('ignores the browser realm and generated output', () => {
  expect(isIgnoredWatchPath('browser/src/app.ts')).toBe(true);
  expect(isIgnoredWatchPath('dist/index.js')).toBe(true);
  expect(isIgnoredWatchPath('types/generated/index.d.ts')).toBe(true);
});

it('normalises Windows separators', () => {
  expect(isIgnoredWatchPath('client\\src\\index.ts')).toBe(false);
  expect(isIgnoredWatchPath('client\\node_modules\\pkg\\index.js')).toBe(true);
});
