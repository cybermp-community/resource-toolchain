/**
 * The generated client must survive the two optional pieces of the example:
 * the REDscript native (absent from a `--no-redscripts` build) and the CEF page
 * (absent from a `--no-browser` scaffold).
 *
 * Each test scaffolds a project, bundles the generated client with esbuild —
 * the same compiler the builder uses — links the generated shared source
 * without installing dependencies, and runs the bundle in a VM with a bridge mock. This executes the
 * generated JavaScript, not just its text.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSync } from 'esbuild';
import { afterAll, expect, it } from 'vitest';
import { runInNewContext } from 'node:vm';
import { initProject } from '../src/commands/init.js';

const TEMP = mkdtempSync(join(tmpdir(), 'cybermp-client-exec-'));

afterAll(() => {
  rmSync(TEMP, { recursive: true, force: true });
});

/** Bundle the client, resolving the shared package without a workspace install. */
function bundleClient(dir: string): string {
  const addon = join(dir, 'addons/gamemode');
  const shared = join(addon, 'shared');
  const { name } = JSON.parse(readFileSync(join(shared, 'package.json'), 'utf8')) as { name: string };
  const result = buildSync({
    entryPoints: [join(addon, 'client/src/index.ts')],
    alias: { [name]: join(shared, 'src/index.ts') },
    // The fixture has not installed the builder package that its tsconfig extends.
    tsconfigRaw: {},
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    target: 'node22',
  });
  const output = result.outputFiles?.[0];
  if (output === undefined) throw new Error('esbuild produced no output');
  return output.text;
}

interface Harness {
  /** The server event handlers the client registered. */
  handlers: Map<string, (text: string) => void>;
  /** Every `emitCef` call, in order. */
  emits: Array<[string, unknown]>;
  /** Console warnings, in order. */
  warnings: string[];
}

/** Run a bundled client against a bridge mock with no custom natives. */
function execute(code: string, options: { testReds?: { Hello(): string } } = {}): Harness {
  const handlers = new Map<string, (text: string) => void>();
  const emits: Array<[string, unknown]> = [];
  const warnings: string[] = [];
  const game: Record<string, unknown> = { onGameLoaded: () => undefined };
  if (options.testReds !== undefined) game['TestReds'] = options.testReds;

  const sandbox = {
    console: {
      log: () => undefined,
      warn: (...args: unknown[]) => warnings.push(args.map(String).join(' ')),
      error: (...args: unknown[]) => warnings.push(args.map(String).join(' ')),
    },
    mp: {
      events: {
        onServer: (name: string, handler: (text: string) => void) => handlers.set(name, handler),
        emitServer: () => undefined,
        emitCef: (name: string, payload: unknown) => emits.push([name, payload]),
      },
      game,
    },
  };

  runInNewContext(code, sandbox);
  return { handlers, emits, warnings };
}

it('logs a fallback and skips the CEF send when TestReds is absent', async () => {
  const dir = join(TEMP, 'no-reds');
  await initProject({ dir, install: false, browser: 'html' });
  const harness = execute(bundleClient(dir));

  const greeting = harness.handlers.get('gamemode:greeting');
  expect(greeting).toBeDefined();
  expect(() => greeting?.('hello from the server')).not.toThrow();

  expect(harness.emits).toEqual([]);
  expect(harness.warnings.join('\n')).toContain('TestReds');
});

it('sends the native greeting to the CEF page when TestReds is present', async () => {
  const dir = join(TEMP, 'with-reds');
  await initProject({ dir, install: false, browser: 'html' });
  const harness = execute(bundleClient(dir), { testReds: { Hello: () => 'native hello' } });

  harness.handlers.get('gamemode:greeting')?.('hello from the server');

  expect(harness.emits).toEqual([['gamemode:sendToCef', 'native hello']]);
});

it('omits the CEF send from a --no-browser client', async () => {
  const dir = join(TEMP, 'no-browser');
  await initProject({ dir, install: false, browser: false });
  const source = readFileSync(join(dir, 'addons/gamemode/client/src/index.ts'), 'utf8');
  expect(source).not.toContain('emitCef');

  const harness = execute(bundleClient(dir), { testReds: { Hello: () => 'native hello' } });
  harness.handlers.get('gamemode:greeting')?.('hello from the server');

  expect(harness.emits).toEqual([]);
});
