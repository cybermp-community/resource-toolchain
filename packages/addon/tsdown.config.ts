import { defineConfig } from 'tsdown';

export default defineConfig({
  // `src/cli.ts` is the `bin.cybermp-addon` target declared in package.json;
  // without it here the bin resolves to a file nothing ever emits.
  entry: ['src/index.ts', 'src/cli.ts'],
  format: 'esm',
  target: 'node22',
  dts: true,
  // `type: module` + fixedExtension: false → `dist/index.js` / `dist/index.d.ts`,
  // matching the `exports` map instead of `.mjs` / `.d.mts`.
  fixedExtension: false,
  clean: true,
  sourcemap: true,
});
