/**
 * `listPackedFiles` must read the report npm prints, not just this machine's.
 *
 * The installed npm is v12, which prints an object keyed by package name; npm
 * <= 11 printed an array. The report shapes and failure modes below are
 * injected by replacing `execFile`, so every branch of the parser and every
 * error mapping is covered without depending on the installed npm.
 */
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** What the fake npm prints (or how it fails) on the next run. */
const npm = vi.hoisted(() => ({
  stdout: '',
  stderr: '',
  error: null as unknown,
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();

  const execFile = Object.assign(
    (
      _file: string,
      _args: readonly string[],
      _options: unknown,
      callback: (error: unknown, stdout: string, stderr: string) => void,
    ): void => {
      queueMicrotask(() => callback(npm.error, npm.stdout, npm.stderr));
    },
    {
      // The real `execFile` carries `util.promisify.custom`; keep that contract
      // so `promisify(execFile)` in `pack.ts` resolves `{ stdout, stderr }`.
      [promisify.custom]: async () => {
        if (npm.error) throw npm.error;
        return { stdout: npm.stdout, stderr: npm.stderr };
      },
    },
  );

  return { ...actual, execFile: execFile as unknown as typeof actual.execFile };
});

const { listPackedFiles } = await import('../src/pack.js');

const PACK_DIR = fileURLToPath(new URL('./fixtures/addon-pack', import.meta.url));

/** A report as npm <= 11 printed it: an array of package reports. */
function arrayReport(files: unknown[]): string {
  return JSON.stringify([{ name: '@cybermp-fixtures/addon-pack', version: '0.0.0', files }]);
}

beforeEach(() => {
  npm.stdout = '';
  npm.stderr = '';
  npm.error = null;
});

describe('listPackedFiles report parsing', () => {
  it('reads the array report of npm <= 11', async () => {
    npm.stdout = arrayReport([{ path: 'resource.toml' }, { path: 'client.js' }]);
    await expect(listPackedFiles(PACK_DIR)).resolves.toEqual(['resource.toml', 'client.js']);
  });

  it('reads the name-keyed report of npm >= 12', async () => {
    npm.stdout = JSON.stringify({
      '@cybermp-fixtures/addon-pack': { files: [{ path: 'resource.toml' }] },
    });
    await expect(listPackedFiles(PACK_DIR)).resolves.toEqual(['resource.toml']);
  });

  it('rejects a report without a `files` list', async () => {
    npm.stdout = JSON.stringify([{ name: '@cybermp-fixtures/addon-pack', version: '0.0.0' }]);
    await expect(listPackedFiles(PACK_DIR)).rejects.toMatchObject({ code: 'pack.parse' });
  });

  it('rejects a `files` entry without a path', async () => {
    npm.stdout = arrayReport([{ size: 1 }]);
    await expect(listPackedFiles(PACK_DIR)).rejects.toMatchObject({ code: 'pack.parse' });
  });

  it('normalises a `./` prefix and windows separators', async () => {
    npm.stdout = arrayReport([{ path: './src\\client.js' }]);
    await expect(listPackedFiles(PACK_DIR)).resolves.toEqual(['src/client.js']);
  });
});

describe('listPackedFiles failures', () => {
  it('reports npm exiting non-zero with npm’s diagnostic', async () => {
    npm.error = Object.assign(new Error('Command failed: npm pack'), {
      code: 1,
      stderr: 'npm ERR! code ENOENT\nnpm ERR! missing script',
    });
    const error = await listPackedFiles(PACK_DIR).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'pack.failed' });
    expect((error as Error).message).toContain('npm ERR! code ENOENT');
    expect((error as Error).message).toContain(PACK_DIR);
  });

  it('reports a timed-out npm pack', async () => {
    npm.error = Object.assign(new Error('Command failed: npm pack'), {
      code: null,
      killed: true,
      signal: 'SIGTERM',
    });
    const error = await listPackedFiles(PACK_DIR).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: 'pack.failed' });
    expect((error as Error).message).toMatch(/timed out/);
    expect((error as Error).message).toContain(PACK_DIR);
  });

  it('reports npm missing from PATH', async () => {
    npm.error = Object.assign(new Error('spawn npm ENOENT'), {
      code: 'ENOENT',
      syscall: 'spawn npm',
    });
    await expect(listPackedFiles(PACK_DIR)).rejects.toMatchObject({ code: 'pack.unavailable' });
  });
});
