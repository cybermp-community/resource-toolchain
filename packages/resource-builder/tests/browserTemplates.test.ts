/**
 * The generated browser page runs in two environments: inside CyberMP, where
 * the game injects `mp`, and under the generated `vite`/`vite preview` scripts,
 * where there is no bridge at all. `--types=none` also declares `mp` as
 * `unknown`, so a direct `mp.events` access can neither typecheck nor run
 * standalone.
 *
 * These tests execute the generated files rather than a paraphrase of them.
 * The html flavor is compiled with this repository's TypeScript compiler and
 * run against a minimal DOM. Framework entry wiring is checked statically.
 * With a warmed npm cache, CYBERMP_TEST_OFFLINE_VUE=1 also runs the generated
 * Vue package's stock typecheck without contacting the registry.
 */
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { buildSync } from 'esbuild';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAddon } from '../src/commands/create.js';
import { BROWSER_FLAVORS, type BrowserFlavor } from '../src/scaffold/browser.js';

const BASE_CONFIG = fileURLToPath(new URL('../tsconfig.base.json', import.meta.url));

/** The repository's own `tsc`, so the scaffold compiles with the shipped compiler. */
const TSC = join(
  dirname(createRequire(import.meta.url).resolve('typescript/package.json')),
  'bin',
  'tsc',
);

/** The entry each flavor's HTML mounts. */
const APP_ENTRY: Record<BrowserFlavor, string> = {
  html: 'src/app.ts',
  react: 'src/App.tsx',
  vue: 'src/App.vue',
  svelte: 'src/App.svelte',
};

/** How each framework entry releases the subscription it owns. */
const CLEANUP: Partial<Record<BrowserFlavor, RegExp>> = {
  react: /return onCefMessage\(/,
  vue: /onUnmounted\(/,
  svelte: /return \(\) => unsubscribe\(\)/,
};

/** One generated, untyped addon per flavor, keyed by the flavor it renders. */
const ADDONS = new Map<BrowserFlavor, string>();

let TEMP: string;

beforeAll(async () => {
  TEMP = mkdtempSync(join(tmpdir(), 'cybermp-browser-'));
  const root = join(TEMP, 'night-city');
  mkdirSync(join(root, 'addons'), { recursive: true });
  writeFileSync(
    join(root, 'package.json'),
    `${JSON.stringify({ name: 'night-city', version: '0.1.0', private: true }, null, 2)}\n`,
  );
  writeFileSync(
    join(root, 'cybermp.config.json'),
    `${JSON.stringify({ addons: { local: ['addons/*'] } }, null, 2)}\n`,
  );

  for (const flavor of BROWSER_FLAVORS) {
    ADDONS.set(
      flavor,
      await createAddon({
        name: `hud-${flavor}`,
        dir: root,
        realms: ['browser'],
        browser: flavor,
        types: 'none',
        install: false,
      }),
    );
  }
});

afterAll(() => {
  rmSync(TEMP, { recursive: true, force: true });
});

/** A generated addon's browser package; fails loudly if setup skipped one. */
function browserDir(flavor: BrowserFlavor): string {
  const dir = ADDONS.get(flavor);
  if (dir === undefined) throw new Error(`no generated ${flavor} addon`);
  return join(dir, 'browser');
}

/** Compile one generated module to CommonJS and evaluate it in a fresh context. */
function loadModule(entry: string, globals: Record<string, unknown> = {}): Record<string, unknown> {
  const built = buildSync({
    entryPoints: [entry],
    bundle: true,
    format: 'cjs',
    platform: 'neutral',
    logLevel: 'silent',
    write: false,
  });
  const output = built.outputFiles?.[0];
  if (output === undefined) throw new Error(`esbuild produced no output for ${entry}`);

  const sandbox: Record<string, unknown> = {
    module: { exports: {} },
    exports: {},
    ...globals,
  };
  runInNewContext(output.text, sandbox);
  const module = sandbox['module'] as { exports: Record<string, unknown> } | undefined;
  if (module === undefined) throw new Error('the module did not export anything');
  return module.exports;
}

/** The two functions a generated module is expected to export. */
type StartApp = (mount: unknown) => void;
type SubscribeToCef = (listener: (text: string) => void) => () => void;

/** Read a required function export; fails the test with a useful name. */
function exported<T>(module: Record<string, unknown>, name: string): T {
  const value = module[name];
  if (typeof value !== 'function') throw new Error(`module exports no ${name}`);
  return value as T;
}

/** A minimal page: only the DOM the starter app touches. */
interface FakeNode {
  tag: string;
  textContent: string;
  className: string;
  append(...nodes: FakeNode[]): void;
  replaceChildren(...nodes: FakeNode[]): void;
}

interface FakePage {
  document: { createElement(tag: string): FakeNode };
  mount: { replaceChildren(node: FakeNode): void };
  node(tag: string): FakeNode;
  hud(): FakeNode;
}

function fakePage(): FakePage {
  const nodes: FakeNode[] = [];
  let rendered: FakeNode | undefined;

  const document = {
    createElement(tag: string): FakeNode {
      const node: FakeNode = {
        tag,
        textContent: '',
        className: '',
        append() {},
        replaceChildren() {},
      };
      nodes.push(node);
      return node;
    },
  };
  const mount = {
    replaceChildren(node: FakeNode): void {
      rendered = node;
    },
  };

  return {
    document,
    mount,
    node(tag: string): FakeNode {
      const found = nodes.find((node) => node.tag === tag);
      if (found === undefined) throw new Error(`the page created no <${tag}>`);
      return found;
    },
    hud(): FakeNode {
      if (rendered === undefined) throw new Error('the page mounted nothing at #app');
      return rendered;
    },
  };
}

/** A tiny event bridge shaped like the one CyberMP injects. */
interface FakeBridge {
  mp: { events: { on(event: string, listener: (text: string) => void): void; off(...args: unknown[]): void } };
  calls: string[];
  listeners: Array<{ event: string; listener: (text: string) => void }>;
}

function fakeBridge(): FakeBridge {
  const calls: string[] = [];
  const listeners: FakeBridge['listeners'] = [];
  return {
    calls,
    listeners,
    mp: {
      events: {
        on(event, listener) {
          calls.push(`on:${event}`);
          listeners.push({ event, listener });
        },
        off(...args) {
          calls.push(`off:${String(args[0])}`);
        },
      },
    },
  };
}

describe('browser templates', () => {
  it('ships an identical guarded bridge in every untyped flavor', () => {
    const reference = readFileSync(join(browserDir('html'), 'src', 'bridge.ts'), 'utf8');

    for (const flavor of BROWSER_FLAVORS) {
      const dir = browserDir(flavor);
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
        devDependencies?: Record<string, string>;
      };

      // No type package survives `--types=none`; `mp` is declared `unknown`.
      expect(
        Object.keys(pkg.devDependencies ?? {}).filter((name) => name.endsWith('-types')),
        `${flavor}: no type package`,
      ).toEqual([]);
      expect(readFileSync(join(dir, 'src', 'global.d.ts'), 'utf8')).toContain('const mp: unknown;');

      // Every flavor reaches the game through the same narrow helper.
      expect(readFileSync(join(dir, 'src', 'bridge.ts'), 'utf8'), `${flavor}: bridge`).toBe(
        reference,
      );
      const entry = readFileSync(join(dir, APP_ENTRY[flavor]), 'utf8');
      expect(entry, `${flavor}: subscribes through the bridge`).toContain('onCefMessage');
      expect(entry, `${flavor}: never subscribes through the raw global`).not.toMatch(
        /mp\.events\.(?:on|off)\b/,
      );
      expect(entry, `${flavor}: keeps the starter content`).toContain('CEF page ready');
      const cleanup = CLEANUP[flavor];
      if (cleanup !== undefined) {
        expect(entry, `${flavor}: releases its subscription`).toMatch(cleanup);
      }
    }

    // The helper guards the optional global before reading it.
    expect(reference).toContain('typeof mp');
  });

  it('declares the Node types needed by the generated Vue Vite config', () => {
    const pkg = JSON.parse(readFileSync(join(browserDir('vue'), 'package.json'), 'utf8')) as {
      devDependencies: Record<string, string>;
    };

    expect(pkg.devDependencies['@types/node']).toBeTruthy();
  });

  it.skipIf(process.env.CYBERMP_TEST_OFFLINE_VUE !== '1')(
    'runs the generated Vue package stock typecheck with cached dependencies',
    () => {
      const dir = browserDir('vue');
      const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
      const runNpm = (...args: string[]) => {
        const result = spawnSync(npm, args, {
          cwd: dir,
          encoding: 'utf8',
          shell: process.platform === 'win32',
          timeout: 30_000,
        });
        expect(result.status, `${result.error ?? ''}\n${result.stdout}${result.stderr}`).toBe(0);
      };
      runNpm('install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund');
      const scope = join(dir, 'node_modules', '@cybermp-community');
      mkdirSync(scope, { recursive: true });
      symlinkSync(dirname(BASE_CONFIG), join(scope, 'resource-builder'), 'junction');
      runNpm('run', 'typecheck');
    },
    65_000,
  );

  it('typechecks the generated untyped html program', () => {
    const dir = browserDir('html');

    // Check the app sources against the real base config. Vite's types are not
    // installed offline, so supply only the CSS declaration main.ts needs.
    writeFileSync(join(dir, 'check-env.d.ts'), "declare module '*.css';\n");
    writeFileSync(
      join(dir, 'tsconfig.check.json'),
      `${JSON.stringify(
        {
          extends: BASE_CONFIG,
          compilerOptions: { types: [] },
          include: ['src/**/*.ts', 'check-env.d.ts'],
        },
        null,
        2,
      )}\n`,
    );

    const result = spawnSync(
      process.execPath,
      [TSC, '-p', join(dir, 'tsconfig.check.json')],
      { encoding: 'utf8' },
    );
    expect(
      result.status,
      `untyped html program failed:\n${result.stdout ?? ''}${result.stderr ?? ''}`,
    ).toBe(0);
  });

  it('keeps the starter content when no bridge is injected', () => {
    const page = fakePage();
    const app = loadModule(join(browserDir('html'), 'src', 'app.ts'), {
      document: page.document,
    });
    const startApp = exported<StartApp>(app, 'startApp');

    expect(() => startApp(page.mount)).not.toThrow();

    const pkg = JSON.parse(readFileSync(join(browserDir('html'), 'package.json'), 'utf8')) as {
      name: string;
    };
    expect(page.hud().className).toBe('hud');
    expect(page.node('h1').textContent).toBe(pkg.name);
    expect(page.node('p').textContent).toBe('CEF page ready');
  });

  it('subscribes to the client message when the game injects mp', () => {
    const page = fakePage();
    const bridge = fakeBridge();
    const app = loadModule(join(browserDir('html'), 'src', 'app.ts'), {
      document: page.document,
      mp: bridge.mp,
    });
    const startApp = exported<StartApp>(app, 'startApp');

    startApp(page.mount);

    expect(bridge.listeners).toHaveLength(1);
    const first = bridge.listeners[0];
    expect(first?.event).toBe('gamemode:sendToCef');
    first?.listener('hello from the game');
    expect(page.node('p').textContent).toBe('hello from the game');
  });

  it('treats an incomplete bridge as absent', () => {
    const page = fakePage();
    const app = loadModule(join(browserDir('html'), 'src', 'app.ts'), {
      document: page.document,
      mp: { events: {} },
    });
    const startApp = exported<StartApp>(app, 'startApp');

    expect(() => startApp(page.mount)).not.toThrow();
    expect(page.node('p').textContent).toBe('CEF page ready');
  });

  it('returns an unsubscribe and is inert without a bridge', () => {
    const standalone = loadModule(join(browserDir('html'), 'src', 'bridge.ts'));
    const standaloneSubscribe = exported<SubscribeToCef>(standalone, 'onCefMessage');

    const stop = standaloneSubscribe(() => {});
    expect(stop).toBeTypeOf('function');
    expect(() => stop()).not.toThrow();

    const bridge = fakeBridge();
    const withBridge = loadModule(join(browserDir('html'), 'src', 'bridge.ts'), {
      mp: bridge.mp,
    });
    const subscribe = exported<SubscribeToCef>(withBridge, 'onCefMessage');

    const received: string[] = [];
    const unsubscribe = subscribe((text) => received.push(text));

    expect(bridge.calls).toEqual(['on:gamemode:sendToCef']);
    bridge.listeners[0]?.listener('payload');
    expect(received).toEqual(['payload']);

    unsubscribe();
    expect(bridge.calls).toEqual(['on:gamemode:sendToCef', 'off:gamemode:sendToCef']);
  });
});
