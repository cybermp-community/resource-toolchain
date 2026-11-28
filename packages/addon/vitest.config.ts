import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // Several suites ask npm for the real pack list (`npm pack --dry-run`), and
    // on Windows the npm shim costs a shell start plus a node start per call.
    // 30s keeps a slow machine green without hiding a hung npm: the pack call
    // itself gives up after 60s and reports `pack.failed`.
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
