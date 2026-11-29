import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// `base: './'` keeps the built page loadable from CEF, which serves it from
// the resource directory rather than from a web root.
export default defineConfig({
  base: './',
  plugins: [react()],
});
