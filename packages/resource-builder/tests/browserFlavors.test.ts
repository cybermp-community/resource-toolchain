/**
 * Browser flavors are a pure render: no install, no network. The suite asserts
 * that every flavor produces a complete CEF page package whose scripts and
 * framework pins the toolchain can trust, because `create` writes these files
 * into a user's addon verbatim.
 */
import { describe, expect, it } from 'vitest';
import {
  BROWSER_FLAVORS,
  renderBrowserFlavor,
  type BrowserFlavor,
} from '../src/scaffold/browser.js';

/** A per-flavor value; the key type keeps `MAIN_ENTRY[flavor]` a string. */
type ByFlavor = Record<BrowserFlavor, string>;

/** Values a caller passes to `renderBrowserFlavor`; the shapes `create` uses. */
const VARS = {
  BROWSER_PACKAGE_NAME: '@acme/hud-browser',
  BROWSER_TYPES_PACKAGE: '@cybermp/browser-types',
  BROWSER_TYPES_VERSION: '2.0.1',
};

/** Files every flavor must render, before the flavor-specific entry points. */
const COMMON_FILES = [
  'package.json',
  'index.html',
  'vite.config.ts',
  'tsconfig.json',
  'env.d.ts',
  'src/global.d.ts',
  'src/bridge.ts',
  'src/style.css',
];

/** The module each flavor's HTML loads. */
const MAIN_ENTRY: ByFlavor = {
  html: 'src/main.ts',
  react: 'src/main.tsx',
  vue: 'src/main.ts',
  svelte: 'src/main.ts',
};

const APP_ENTRY: ByFlavor = {
  html: 'src/app.ts',
  react: 'src/App.tsx',
  vue: 'src/App.vue',
  svelte: 'src/App.svelte',
};

const TYPECHECK: ByFlavor = {
  html: 'tsc --noEmit',
  react: 'tsc --noEmit',
  vue: 'vue-tsc --noEmit',
  svelte: 'svelte-check --tsconfig ./tsconfig.json',
};

describe('browser flavors', () => {
  for (const flavor of BROWSER_FLAVORS) {
    it(`renders a complete ${flavor} package`, async () => {
      const files = await renderBrowserFlavor(flavor, VARS);
      const pkg = JSON.parse(files.get('package.json')!);

      expect(pkg.name).toBe('@acme/hud-browser');
      expect(pkg.private).toBe(true);
      expect(pkg.type).toBe('module');
      expect(pkg.scripts.build).toBe('vite build');
      expect(pkg.scripts.dev).toBe('vite');
      expect(pkg.scripts.preview).toBe('vite preview');
      expect(pkg.scripts.typecheck).toBe(TYPECHECK[flavor]);
      expect(pkg.devDependencies['@cybermp/browser-types']).toBe('^2.0.1');

      expect(files.get('vite.config.ts')).toContain("base: './'");
      expect(files.get('index.html')).toContain('<div id="app">');
      expect(files.get('src/global.d.ts')).toContain('MpBrowser');
      expect(files.get('src/global.d.ts')).toContain("'@cybermp/browser-types'");

      // The CEF page is an overlay: no color scheme may force an opaque canvas.
      const css = files.get('src/style.css')!;
      expect(css, `${flavor}: no color-scheme`).not.toContain('color-scheme');
      expect(css, `${flavor}: transparent canvas`).toContain('background: transparent');

      for (const path of [...COMMON_FILES, MAIN_ENTRY[flavor], APP_ENTRY[flavor]]) {
        expect(files.has(path), `${flavor} renders ${path}`).toBe(true);
      }

      // No placeholder may survive into a generated package.
      for (const [path, text] of files) {
        expect(text, `${flavor}:${path}`).not.toMatch(/__[A-Z][A-Z0-9_]*__/);
      }
    });
  }

  it('renders html without a framework dependency', async () => {
    const files = await renderBrowserFlavor('html', VARS);
    const pkg = JSON.parse(files.get('package.json')!);

    expect(pkg.dependencies ?? {}).toEqual({});
    expect(files.get('src/main.ts')).toContain("from './app'");
  });

  it('renders react with tsx, react and the react plugin', async () => {
    const files = await renderBrowserFlavor('react', VARS);
    const pkg = JSON.parse(files.get('package.json')!);
    const tsconfig = JSON.parse(files.get('tsconfig.json')!);

    expect(pkg.dependencies.react).toBeDefined();
    expect(pkg.dependencies['react-dom']).toBeDefined();
    expect(pkg.devDependencies['@vitejs/plugin-react']).toBeDefined();
    expect(tsconfig.include).toContain('src/**/*.tsx');
    expect(tsconfig.compilerOptions.jsx).toBe('react-jsx');
    expect(files.get('vite.config.ts')).toContain('@vitejs/plugin-react');
  });

  it('renders vue with single-file components', async () => {
    const files = await renderBrowserFlavor('vue', VARS);
    const pkg = JSON.parse(files.get('package.json')!);
    const tsconfig = JSON.parse(files.get('tsconfig.json')!);

    expect(pkg.dependencies.vue).toBeDefined();
    expect(pkg.devDependencies['@vitejs/plugin-vue']).toBeDefined();
    expect(pkg.devDependencies['vue-tsc']).toBeDefined();
    expect(pkg.devDependencies.typescript).toBe('^6.0.3');
    expect(tsconfig.include).toContain('src/**/*.vue');
    expect(files.get('vite.config.ts')).toContain('@vitejs/plugin-vue');
  });

  it('renders svelte with svelte-check and the svelte tsconfig', async () => {
    const files = await renderBrowserFlavor('svelte', VARS);
    const pkg = JSON.parse(files.get('package.json')!);
    const tsconfig = JSON.parse(files.get('tsconfig.json')!);

    expect(pkg.dependencies.svelte).toBe('^5.46.4');
    expect(pkg.devDependencies['@sveltejs/vite-plugin-svelte']).toBe('^7.3.2');
    expect(pkg.devDependencies.typescript).toBe('^6.0.3');
    expect(pkg.devDependencies['svelte-check']).toBeDefined();
    expect(pkg.devDependencies['@tsconfig/svelte']).toBeDefined();
    expect(tsconfig.include).toContain('src/**/*.svelte');
    expect(tsconfig.extends).toContain('@tsconfig/svelte');
    expect(files.get('vite.config.ts')).toContain('@sveltejs/vite-plugin-svelte');
  });
});
