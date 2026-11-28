import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: ['src/index.ts'],
  format: 'esm',
  target: 'node22',
  dts: true,
  // `type: module` + fixedExtension: false → `dist/index.js` / `dist/index.d.ts`,
  // matching the `exports` map instead of `.mjs` / `.d.mts`.
  fixedExtension: false,
  clean: true,
  sourcemap: true,
});
