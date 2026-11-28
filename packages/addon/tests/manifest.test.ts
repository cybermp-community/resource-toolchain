import { describe, expect, it } from 'vitest';
import { filePatterns, isRemoteCefUrl, parseManifest, scriptList } from '../src/manifest.js';

describe('manifest', () => {
  it('treats a single string file as one pattern', () => {
    expect(filePatterns(parseManifest('file = "./browser/**/*"'))).toEqual(['./browser/**/*']);
  });
  it('keeps array order for scripts', () => {
    expect(scriptList(parseManifest('server_script = ["./a.js", "./b.js"]'), 'server_script'))
      .toEqual(['./a.js', './b.js']);
  });
  it('rejects the legacy files key', () => {
    expect(() => parseManifest('files = ["./a"]')).toThrowError(/manifest\.legacy-files/);
  });
  it('rejects a non-string script value', () => {
    expect(() => parseManifest('server_script = 42')).toThrowError(/manifest\.bad-type/);
  });
  it('detects remote cef urls', () => {
    expect(isRemoteCefUrl('http://localhost:5173')).toBe(true);
    expect(isRemoteCefUrl('./browser/index.html')).toBe(false);
  });
});
