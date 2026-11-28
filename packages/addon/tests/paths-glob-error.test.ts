/**
 * `checkManifestPaths` is total: a glob the globber refuses is reported as an
 * issue and the remaining patterns are still checked. Node's own `globSync` is
 * extremely forgiving, so the failure is injected here by wrapping the real
 * implementation rather than conjuring a pattern it rejects.
 */
import { vi, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    globSync: ((pattern: string, options?: { cwd?: string }) => {
      if (pattern === './boom') throw new Error('invalid glob');
      return (actual.globSync as (p: string, o?: { cwd?: string }) => string[])(pattern, options);
    }) as typeof actual.globSync,
  };
});

const { checkManifestPaths } = await import('../src/paths.js');

const OK_DIR = fileURLToPath(new URL('./fixtures/addon-ok', import.meta.url));

describe('checkManifestPaths totality', () => {
  it('reports a malformed glob and keeps checking the remaining patterns', () => {
    const issues = checkManifestPaths(OK_DIR, { file: ['./boom', './missing/**/*'] });
    expect(issues).toContainEqual(
      expect.objectContaining({ code: 'path.bad-pattern', level: 'error', path: './boom' }),
    );
    expect(issues).toContainEqual(
      expect.objectContaining({ code: 'file.pattern-empty', level: 'warning', path: './missing/**/*' }),
    );
  });

  it('reports a malformed glob alongside broken scripts', () => {
    const issues = checkManifestPaths(OK_DIR, { server_script: ['./nope.js'], file: ['./boom'] });
    expect(issues.map((issue) => issue.code)).toEqual(['path.missing', 'path.bad-pattern']);
  });
});
