# Addon Watch Mode Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement `cybermp build --watch`, which rebuilds selected local addons into `resources/<name>/` when their sources change, so the `@cybermp-community/hotreload` addon restarts them on a running server.

**Architecture:** Watch reuses the single `buildProject` pipeline with a filter list, `noBrowser: true`, a new `keepRedscripts` option (skip the stage without dropping its output) and a new `writeProjectFiles: false` option (skip the `server.toml` and `.addons.json` stages). A small watcher module resolves the local targets, arms one recursive `fs.watch` per addon directory, debounces changes and coalesces them into one rebuild at a time.

**Tech Stack:** TypeScript, Node >=22.13 (`node:fs` recursive watch, `node:util` parseArgs), esbuild (through the existing build), vitest, pnpm.

**Spec:** `docs/superpowers/specs/2026-12-02-addon-watch-mode-design.md`

## Global Constraints

- Node engine floor: `>=22.13.0 <23 || >=23.5.0`. Do not add a dependency; use `node:fs` `watch` only.
- Debounce window: **150 ms**. A change during a rebuild queues exactly one follow-up build; never parallel builds.
- Watch always passes `noBrowser: true`, `keepRedscripts: true`, `writeProjectFiles: false`.
- Watch never writes `server.toml` or `<workDir>/.addons.json`, never deletes `resources/final_redscripts/`, and never runs the browser or redscripts stages.
- `--filter` is a comma-separated list; entries are trimmed, duplicates collapse, an empty entry is a usage error (exit `2`).
- Error codes are API: reuse `build.unknown-filter`, `serverToml.missing`; add `build.watch-target` for a watch target with no local source directory.
- stdout: one line per completed rebuild (`rebuilt 2 resources: hud, gamemode`). stderr: `watching N addons: ...`, rebuild errors, progress. Exit `0` on SIGINT/SIGTERM; initial setup errors keep exits `1`/`2`.
- Windows is a CI target: normalize `\` and `/` in watched paths, and never rely on POSIX-only calls in production code. Tests may branch on `process.platform` for signal delivery only.
- Commits are Conventional Commits, one per task. Do not push.
- Keep the existing one-line summary contract for one-shot `build`; only watch adds repeated lines.

## Review Focus

- **Editor atomic save:** a temp file renamed over a source must trigger exactly one rebuild, not zero. Pinned in Task 4.
- **Rebuild failure does not stop watching:** a broken `package.json` is reported and the next save retries. Pinned in Task 4.
- **Generated and dependency directories:** changes under `browser/`, `dist/`, `types/generated/` and `node_modules/` must not rebuild, while a source change immediately after must. Pinned in Task 3 (unit) and Task 4 (integration).
- **Busy-window coalescing:** two addons saved in one window become one union rebuild; a save during a rebuild queues exactly one follow-up. Pinned in Task 3.
- **Browser survival:** a `browser/` directory produced by an earlier full build must survive every watch rebuild. Pinned in Task 4.

---

### Task 0: Branch and design records

**Files:**
- Commit: `docs/superpowers/specs/2026-12-02-addon-watch-mode-design.md`
- Commit: `docs/superpowers/plans/2026-12-02-addon-watch-mode.md`

- [ ] **Step 1: Create the feature branch**

Run: `git switch -c feature/addon-watch-mode`
Expected: on a clean branch from the approved base. If the execution skill uses an isolated worktree, create it there instead.

- [ ] **Step 2: Commit the design and plan**

```bash
git add docs/superpowers
git commit -m "docs: add watch mode design and plan"
```

- [ ] **Step 3: Confirm the tree is clean**

Run: `git status --short`
Expected: no output except ignored build output.

---

### Task 1: Filter lists and shared addon selection

**Files:**
- Create: `packages/resource-builder/src/build/filter.ts`
- Test: `packages/resource-builder/tests/filter.test.ts`
- Modify: `packages/resource-builder/src/build/index.ts` (the `filter` validation block in `runBuildProject`; `BuildOptions.filter`)
- Modify: `packages/resource-builder/tests/build.test.ts` (add one list test)

**Interfaces:**
- Produces:
  - `splitFilterList(value: string): string[]` — split on `,`, trim each entry, keep empty entries (the CLI rejects them).
  - `normalizeFilter(input?: string | string[]): string[]` — accept a comma string or an array, trim, drop empties, dedupe, preserve first-seen order.
  - `selectAddons(addons: readonly ResolvedAddon[], ordered: readonly ResolvedAddon[], filter?: string | string[]): ResolvedAddon[]` — the selected addons in `ordered` order; throws `BuilderError('build.unknown-filter', …)` naming every unknown name and, separately, every disabled one.
- `BuildOptions.filter?: string | string[]` replaces `filter?: string`.

- [ ] **Step 1: Write the failing filter tests**

```ts
// packages/resource-builder/tests/filter.test.ts
import { expect, it } from 'vitest';
import type { ResolvedAddon } from '../src/addons/types.js';
import { normalizeFilter, selectAddons, splitFilterList } from '../src/build/filter.js';

function addon(name: string, overrides: Partial<ResolvedAddon> = {}): ResolvedAddon {
  return {
    name,
    dir: `/tmp/${name}`,
    version: '1.0.0',
    source: 'local',
    requires: [],
    kind: 'source',
    ...overrides,
  };
}

it('splits and trims a comma list, keeping empty entries for the CLI', () => {
  expect(splitFilterList('hud, gamemode')).toEqual(['hud', 'gamemode']);
  expect(splitFilterList('hud,,gamemode')).toEqual(['hud', '', 'gamemode']);
});

it('normalises a string or array, dropping empties and duplicates', () => {
  expect(normalizeFilter('hud, hud, gamemode')).toEqual(['hud', 'gamemode']);
  expect(normalizeFilter([' hud ', 'gamemode'])).toEqual(['hud', 'gamemode']);
  expect(normalizeFilter(undefined)).toEqual([]);
});

it('selects the named addons in load order', () => {
  const ordered = [addon('gamemode'), addon('hud')];
  expect(selectAddons(ordered, ordered, 'hud,gamemode').map((a) => a.name)).toEqual([
    'gamemode',
    'hud',
  ]);
  expect(selectAddons(ordered, ordered).map((a) => a.name)).toEqual(['gamemode', 'hud']);
});

it('names every unknown filter entry and keeps the known list in the message', () => {
  const ordered = [addon('gamemode'), addon('hud')];
  expect(() => selectAddons(ordered, ordered, 'ghost,phantom')).toThrowError(
    /build\.unknown-filter/,
  );
  try {
    selectAddons(ordered, ordered, 'ghost,phantom');
  } catch (error) {
    const message = (error as Error).message;
    expect(message).toContain('--filter=ghost,phantom');
    expect(message).toContain('ghost');
    expect(message).toContain('phantom');
    expect(message).toContain('gamemode, hud');
  }
});

it('separates the disabled reason from a typo', () => {
  const all = [addon('gamemode'), addon('hud')];
  const enabled = [addon('gamemode')];
  expect(() => selectAddons(all, enabled, 'hud')).toThrowError(/addons\.disabled/);
  try {
    selectAddons(all, enabled, 'hud');
  } catch (error) {
    expect((error as Error).message).not.toContain('matches no addon');
  }
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm --dir packages/resource-builder exec vitest run tests/filter.test.ts`
Expected: FAIL — cannot resolve `../src/build/filter.js`.

- [ ] **Step 3: Implement `src/build/filter.ts`**

Use `BuilderError` from `../errors.js` and `ResolvedAddon` from `../addons/types.js`. The unknown message must contain the exact filter value (`--filter=ghost,phantom`), the missing names, the disabled names under `addons.disabled`, and the known resource list. A disabled-only message must not contain `matches no addon`.

- [ ] **Step 4: Run the filter tests to verify they pass**

Run: `pnpm --dir packages/resource-builder exec vitest run tests/filter.test.ts`
Expected: PASS.

- [ ] **Step 5: Replace the filter block in `runBuildProject`**

In `packages/resource-builder/src/build/index.ts`, replace the inline `options.filter !== undefined && !ordered.some(...)` block and the `selected` ternary with:

```ts
const selected = selectAddons(addons, ordered, options.filter);
```

Delete the now-unused private `listNames` function. Change `BuildOptions.filter` to `filter?: string | string[]` and update its comment to say "one name or a comma-separated list".

- [ ] **Step 6: Add the one-shot list test to `tests/build.test.ts`**

```ts
it('builds every addon named by a filter list and leaves the full resource list', async () => {
  const FIXTURE = copyProject('filter-list');
  await buildProject(FIXTURE, { filter: ['hud', 'gamemode'] });

  expect(readResourceList(readFileSync(join(FIXTURE, 'server.toml'), 'utf8')).names).toEqual([
    'gamemode',
    'hud',
  ]);
  expect(existsSync(join(FIXTURE, 'resources/hud/client.js'))).toBe(true);
  expect(existsSync(join(FIXTURE, 'resources/gamemode/client.js'))).toBe(true);
});
```

- [ ] **Step 7: Run the build and filter suites**

Run: `pnpm --dir packages/resource-builder exec vitest run tests/filter.test.ts tests/build.test.ts`
Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add packages/resource-builder/src/build/filter.ts packages/resource-builder/src/build/index.ts packages/resource-builder/tests/filter.test.ts packages/resource-builder/tests/build.test.ts
git commit -m "feat(build): accept a list in --filter"
```

---

### Task 2: Keep redscripts and project files on partial builds

**Files:**
- Modify: `packages/resource-builder/src/build/index.ts` (`BuildOptions`, `redscriptsStageRuns`, `runBuildProject` cleanup and stages 6–8)
- Modify: `packages/resource-builder/tests/build.test.ts` (six tests below)

**Interfaces:**
- Consumes: `selectAddons` from Task 1.
- Produces:
  - `BuildOptions.keepRedscripts?: boolean` — skip the redscripts stage without claiming, writing or dropping anything.
  - `BuildOptions.writeProjectFiles?: boolean` — `false` skips stages 7 (`server.toml`) and 8 (`.addons.json`).
  - `redscriptsStageRuns(config, options)` returns `false` when either `noRedscripts` or `keepRedscripts` is set.

- [ ] **Step 1: Add the failing tests**

Add a `withRedscripts` helper next to `withAddons` in `tests/build.test.ts`:

```ts
function withRedscripts(root: string, redscripts: Record<string, unknown>): void {
  const path = join(root, 'cybermp.config.json');
  const config = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  writeFileSync(path, `${JSON.stringify({ ...config, redscripts }, null, 2)}\n`);
}
```

Add these tests:

```ts
it('skips the redscripts stage under keepRedscripts instead of failing on a missing baseline', async () => {
  const FIXTURE = copyProject('keep-redscripts');
  withRedscripts(FIXTURE, { enabled: true });

  await buildProject(FIXTURE, { keepRedscripts: true, writeProjectFiles: false });

  expect(existsSync(join(FIXTURE, 'resources/final_redscripts'))).toBe(false);
  expect(existsSync(join(FIXTURE, 'resources/hud/client.js'))).toBe(true);

  const SECOND = copyProject('keep-redscripts-baseline');
  withRedscripts(SECOND, { enabled: true });
  const error = await failure(buildProject(SECOND));
  expect(error.code).toBe('redscripts.baseline-missing');
});

it('preserves a claimed generated directory through cleanup under keepRedscripts', async () => {
  const FIXTURE = copyProject('keep-redscripts-claim');
  const generated = join(FIXTURE, 'resources/final_redscripts');
  mkdirSync(generated, { recursive: true });
  writeFileSync(join(generated, 'final.redscripts'), 'stale\n');
  mkdirSync(join(FIXTURE, '.cybermp'), { recursive: true });
  writeFileSync(
    join(FIXTURE, '.cybermp/built.json'),
    `${JSON.stringify([{ name: 'final_redscripts', owner: 'redscripts' }])}\n`,
  );

  await buildProject(FIXTURE, { keepRedscripts: true, writeProjectFiles: false });

  expect(readFileSync(join(generated, 'final.redscripts'), 'utf8')).toBe('stale\n');
  expect(JSON.parse(readFileSync(join(FIXTURE, '.cybermp/built.json'), 'utf8'))).toContainEqual({
    name: 'final_redscripts',
    owner: 'redscripts',
  });
});

it('leaves server.toml and .addons.json byte-identical when project writes are off', async () => {
  const FIXTURE = copyProject('watch-writes');
  await buildProject(FIXTURE, {});
  const serverBefore = readFileSync(join(FIXTURE, 'server.toml'));
  const addonsBefore = readFileSync(join(FIXTURE, '.cybermp/.addons.json'));

  await buildProject(FIXTURE, { keepRedscripts: true, writeProjectFiles: false });

  expect(readFileSync(join(FIXTURE, 'server.toml'))).toEqual(serverBefore);
  expect(readFileSync(join(FIXTURE, '.cybermp/.addons.json'))).toEqual(addonsBefore);
});

it('skips the redscripts output-name clash under keepRedscripts', async () => {
  const FIXTURE = copyProject('keep-redscripts-clash');
  withRedscripts(FIXTURE, { enabled: true, output: 'hud' });

  await buildProject(FIXTURE, { keepRedscripts: true, writeProjectFiles: false });

  const SECOND = copyProject('keep-redscripts-clash-full');
  withRedscripts(SECOND, { enabled: true, output: 'hud' });
  const error = await failure(buildProject(SECOND));
  expect(error.code).toBe('config.bad-value');
});

it('lets noRedscripts win over keepRedscripts for a claimed generated directory', async () => {
  const FIXTURE = copyProject('keep-redscripts-precedence');
  const generated = join(FIXTURE, 'resources/final_redscripts');
  mkdirSync(generated, { recursive: true });
  writeFileSync(join(generated, 'final.redscripts'), 'stale\n');
  mkdirSync(join(FIXTURE, '.cybermp'), { recursive: true });
  writeFileSync(
    join(FIXTURE, '.cybermp/built.json'),
    `${JSON.stringify([{ name: 'final_redscripts', owner: 'redscripts' }])}\n`,
  );

  await buildProject(FIXTURE, {
    keepRedscripts: true,
    noRedscripts: true,
    writeProjectFiles: false,
  });

  expect(existsSync(generated)).toBe(false);
});
```

- [ ] **Step 2: Run the build tests to verify they fail**

Run: `pnpm --dir packages/resource-builder exec vitest run tests/build.test.ts`
Expected: FAIL — `keepRedscripts`/`writeProjectFiles` are not accepted; the claimed directory is deleted by cleanup; the clash still throws.

- [ ] **Step 3: Implement the options**

In `src/build/index.ts`:

1. Add the two fields to `BuildOptions` with doc comments from the spec.
2. In `redscriptsStageRuns`, return `false` when `options.keepRedscripts === true`.
3. In `buildFinalRedscripts`, after the `noRedscripts` branch, add:

```ts
if (options.keepRedscripts === true) {
  progress?.stage('redscripts: kept');
  return;
}
```

4. In `runBuildProject`, change the cleanup call to preserve the generated name under `keepRedscripts`:

```ts
cleanOwnedDirs(
  registryPath,
  config.resourcesDir,
  options.filter === undefined && options.keepRedscripts !== true
    ? undefined
    : new Set(selected.map((addon) => addon.name)),
);
```

5. Gate stages 7 and 8:

```ts
const resources = plannedResources(config, ordered, options);
if (options.writeProjectFiles !== false) {
  progress?.stage('writing server.toml');
  await writeServerToml(config.root, resources);
}
if (options.writeProjectFiles !== false) await writeAddonsJson(config.workDir, ordered);
```

Keep `validateProjectSettings` driven by `redscriptsStageRuns`; the `keepRedscripts` return value makes the clash check skip automatically.

- [ ] **Step 4: Run the build tests to verify they pass**

Run: `pnpm --dir packages/resource-builder exec vitest run tests/build.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/resource-builder/src/build/index.ts packages/resource-builder/tests/build.test.ts
git commit -m "feat(build): keep redscripts and project files on partial builds"
```

---

### Task 3: Change filtering and rebuild coalescing

**Files:**
- Create: `packages/resource-builder/src/build/watch/ignore.ts`
- Create: `packages/resource-builder/src/build/watch/coalesce.ts`
- Test: `packages/resource-builder/tests/watchIgnore.test.ts`
- Test: `packages/resource-builder/tests/watchCoalesce.test.ts`

**Interfaces:**
- Produces:
  - `isIgnoredWatchPath(relativePath: string): boolean` — true when any path segment is `node_modules`, `.git`, `browser`, `dist`, `.cybermp`, or when the path contains `types/generated`.
  - `createCoalescer(options: CoalescerOptions): Coalescer` with:
    - `CoalescerOptions { debounceMs: number; build(names: readonly string[]): Promise<void>; onError(error: unknown): void }`
    - `Coalescer.add(name: string): void` — record a changed target, restart the debounce.
    - `Coalescer.idle(): Promise<void>` — drain the current debounce and in-flight build; for teardown/tests.
    - `Coalescer.stop(): Promise<void>` — stop accepting, cancel pending, await the in-flight build.

- [ ] **Step 1: Write the failing ignore tests**

```ts
// packages/resource-builder/tests/watchIgnore.test.ts
import { expect, it } from 'vitest';
import { isIgnoredWatchPath } from '../src/build/watch/ignore.js';

it('watches source and manifest files', () => {
  expect(isIgnoredWatchPath('client/src/index.ts')).toBe(false);
  expect(isIgnoredWatchPath('resource.toml')).toBe(false);
  expect(isIgnoredWatchPath('assets/reds/test.reds')).toBe(false);
});

it('ignores dependency and repository directories at any depth', () => {
  expect(isIgnoredWatchPath('client/node_modules/pkg/index.js')).toBe(true);
  expect(isIgnoredWatchPath('node_modules/pkg/index.js')).toBe(true);
  expect(isIgnoredWatchPath('.git/index')).toBe(true);
});

it('ignores the browser realm and generated output', () => {
  expect(isIgnoredWatchPath('browser/src/app.ts')).toBe(true);
  expect(isIgnoredWatchPath('dist/index.js')).toBe(true);
  expect(isIgnoredWatchPath('types/generated/index.d.ts')).toBe(true);
});

it('normalises Windows separators', () => {
  expect(isIgnoredWatchPath('client\\src\\index.ts')).toBe(false);
  expect(isIgnoredWatchPath('client\\node_modules\\pkg\\index.js')).toBe(true);
});
```

- [ ] **Step 2: Run the ignore tests to verify they fail**

Run: `pnpm --dir packages/resource-builder exec vitest run tests/watchIgnore.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement `src/build/watch/ignore.ts`**

Replace `\` with `/`, split on `/`, drop empty and `.` segments, and compare segments case-insensitively. Return true for the ignored segment names above, and for a `types` segment immediately followed by `generated`.

- [ ] **Step 4: Write the failing coalescer tests**

```ts
// packages/resource-builder/tests/watchCoalesce.test.ts
import { afterEach, expect, it, vi } from 'vitest';
import { createCoalescer } from '../src/build/watch/coalesce.js';

afterEach(() => {
  vi.useRealTimers();
});

it('coalesces changes in one debounce window into one sorted build', async () => {
  vi.useFakeTimers();
  const builds: string[][] = [];
  const coalescer = createCoalescer({
    debounceMs: 150,
    build: async (names) => {
      builds.push([...names]);
    },
    onError: () => {},
  });

  coalescer.add('hud');
  coalescer.add('gamemode');
  await vi.advanceTimersByTimeAsync(149);
  expect(builds).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  await coalescer.idle();

  expect(builds).toEqual([['gamemode', 'hud']]);
  await coalescer.stop();
});

it('queues exactly one follow-up when a change lands during a build', async () => {
  vi.useFakeTimers();
  const builds: string[][] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const coalescer = createCoalescer({
    debounceMs: 10,
    build: async (names) => {
      builds.push([...names]);
      if (builds.length === 1) await gate;
    },
    onError: () => {},
  });

  coalescer.add('hud');
  await vi.advanceTimersByTimeAsync(10);
  expect(builds).toEqual([['hud']]);

  coalescer.add('gamemode');
  coalescer.add('gamemode');
  await vi.advanceTimersByTimeAsync(10);
  release();
  await coalescer.idle();

  expect(builds).toEqual([['hud'], ['gamemode']]);
  await coalescer.stop();
});

it('reports a failed build and keeps accepting changes', async () => {
  vi.useFakeTimers();
  const errors: unknown[] = [];
  const builds: string[][] = [];
  let failing = true;
  const coalescer = createCoalescer({
    debounceMs: 10,
    build: async (names) => {
      builds.push([...names]);
      if (failing) throw new Error('boom');
    },
    onError: (error) => {
      errors.push(error);
    },
  });

  coalescer.add('hud');
  await vi.advanceTimersByTimeAsync(10);
  await coalescer.idle();
  expect(errors).toHaveLength(1);

  failing = false;
  coalescer.add('hud');
  await vi.advanceTimersByTimeAsync(10);
  await coalescer.idle();
  expect(builds).toHaveLength(2);
  await coalescer.stop();
});

it('stops accepting changes', async () => {
  vi.useFakeTimers();
  const builds: string[][] = [];
  const coalescer = createCoalescer({
    debounceMs: 10,
    build: async (names) => {
      builds.push([...names]);
    },
    onError: () => {},
  });

  coalescer.add('hud');
  await coalescer.stop();
  await vi.advanceTimersByTimeAsync(100);

  expect(builds).toEqual([]);
});
```

- [ ] **Step 5: Run the coalescer tests to verify they fail**

Run: `pnpm --dir packages/resource-builder exec vitest run tests/watchCoalesce.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 6: Implement `src/build/watch/coalesce.ts`**

State: `pending: Set<string>`, `timer`, `running: Promise<void> | undefined`, `stopped`. `add` inserts and (re)starts a debounce timer; on expiry, flush. `flush` takes the pending names sorted, clears them, runs `build`, catches through `onError`, and in `finally` immediately flushes again if the pending set grew during the build (clearing any timer first). `idle` loops: clear and flush a pending timer, await `running`, flush a non-empty pending set. `stop` sets `stopped`, clears the timer and pending set, and awaits `running`. `timer.unref?.()` so a pending debounce alone never keeps the process alive.

- [ ] **Step 7: Run both suites**

Run: `pnpm --dir packages/resource-builder exec vitest run tests/watchIgnore.test.ts tests/watchCoalesce.test.ts`
Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add packages/resource-builder/src/build/watch packages/resource-builder/tests/watchIgnore.test.ts packages/resource-builder/tests/watchCoalesce.test.ts
git commit -m "feat(watch): add change filtering and rebuild coalescing"
```

---

### Task 4: `watchProject` wiring

**Files:**
- Create: `packages/resource-builder/src/build/watch/index.ts`
- Test: `packages/resource-builder/tests/watch.test.ts`
- Modify: `packages/resource-builder/src/index.ts` (export `watchProject` and its types)

**Interfaces:**
- Consumes: `selectAddons` and `normalizeFilter` (Task 1), `keepRedscripts`/`writeProjectFiles` (Task 2), `isIgnoredWatchPath` and `createCoalescer` (Task 3).
- Produces:
  - `interface WatchOptions { filter?: string | string[]; progress?: ProgressReporter; verbose?: boolean; debounceMs?: number; onWatching?(names: string[]): void; onRebuilt?(names: string[]): void; onBuildError?(error: unknown): void }`
  - `interface WatchHandle { closed: Promise<void>; close(): Promise<void> }`
  - `watchProject(root: string, options?: WatchOptions): Promise<WatchHandle>`
  - `selectWatchTargets(selected: readonly ResolvedAddon[], explicitFilter: boolean): ResolvedAddon[]` — with an explicit filter, every selected addon must have `source === 'local'`; without one, non-local addons are dropped. Throws `build.watch-target` when a filtered target is non-local or when no target remains. Exported from the module for the unit test, not from `src/index.ts`.

- [ ] **Step 1: Write the failing tests**

```ts
// packages/resource-builder/tests/watch.test.ts
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import type { ResolvedAddon } from '../src/addons/types.js';
import { buildProject } from '../src/build/index.js';
import { selectWatchTargets, watchProject } from '../src/build/watch/index.js';
import { ensureRealmPackages, ensureProjectRealmPackages } from './fixtures/realmLayout.js';

const PROJECT_BASIC = fileURLToPath(new URL('./fixtures/project-basic', import.meta.url));
const created: string[] = [];

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function copyProject(label: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `cybermp-watch-${label}-`)));
  cpSync(PROJECT_BASIC, dir, { recursive: true, verbatimSymlinks: true });
  ensureProjectRealmPackages(dir);
  created.push(dir);
  return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('timed out waiting for the watcher');
}

function addon(name: string, overrides: Partial<ResolvedAddon> = {}): ResolvedAddon {
  return {
    name,
    dir: `/tmp/${name}`,
    version: '1.0.0',
    source: 'local',
    requires: [],
    kind: 'source',
    ...overrides,
  };
}

it('refuses a selection with no local addon', () => {
  expect(() => selectWatchTargets([], false)).toThrowError(/build\.watch-target/);
  expect(() => selectWatchTargets([addon('hud', { source: 'npm' })], true)).toThrowError(
    /build\.watch-target/,
  );
  expect(
    selectWatchTargets([addon('hud', { source: 'npm' }), addon('local')], false).map(
      (a) => a.name,
    ),
  ).toEqual(['local']);
  expect(selectWatchTargets([addon('hud')], true).map((a) => a.name)).toEqual(['hud']);
});

it('refuses a project with no server.toml', async () => {
  const dir = copyProject('missing-servertoml');
  rmSync(join(dir, 'server.toml'));

  await expect(watchProject(dir)).rejects.toMatchObject({ code: 'serverToml.missing' });
});

it('builds once, rebuilds a renamed-in source, and leaves server.toml alone', async () => {
  const dir = copyProject('rebuild');
  const rebuilt: string[][] = [];
  const handle = await watchProject(dir, {
    debounceMs: 20,
    onRebuilt: (names) => rebuilt.push([...names]),
  });

  try {
    expect(rebuilt).toEqual([['gamemode', 'hud']]);
    const serverBefore = readFileSync(join(dir, 'server.toml'));
    const source = join(dir, 'addons/hud/client/src/index.ts');
    const temp = `${source}.tmp`;
    writeFileSync(temp, "console.log('hud client watched');\n");
    rmSync(source, { force: true });
    renameSync(temp, source);

    await waitFor(() => rebuilt.length === 2);

    expect(rebuilt[1]).toEqual(['hud']);
    expect(readFileSync(join(dir, 'resources/hud/client.js'), 'utf8')).toContain(
      'hud client watched',
    );
    expect(readFileSync(join(dir, 'server.toml'))).toEqual(serverBefore);
  } finally {
    await handle.close();
  }
});

it('ignores browser and generated directories but rebuilds a source change', async () => {
  const dir = copyProject('ignored');
  const rebuilt: string[][] = [];
  const handle = await watchProject(dir, {
    debounceMs: 20,
    onRebuilt: (names) => rebuilt.push([...names]),
  });

  try {
    mkdirSync(join(dir, 'addons/hud/browser'), { recursive: true });
    mkdirSync(join(dir, 'addons/hud/dist'), { recursive: true });
    ensureRealmPackages(join(dir, 'addons/hud'), { realms: ['browser'] });
    writeFileSync(join(dir, 'addons/hud/browser/note.txt'), 'x\n');
    writeFileSync(join(dir, 'addons/hud/dist/note.txt'), 'x\n');
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(rebuilt).toHaveLength(1);

    writeFileSync(join(dir, 'addons/hud/client/src/index.ts'), "console.log('hud v2');\n");
    await waitFor(() => rebuilt.length === 2);
    expect(rebuilt[1]).toEqual(['hud']);

    // `.reds` is not ignored: a script change triggers the materialize/bundle pass.
    mkdirSync(join(dir, 'addons/hud/assets/reds'), { recursive: true });
    writeFileSync(join(dir, 'addons/hud/assets/reds/test.reds'), 'module Test {}\n');
    await waitFor(() => rebuilt.length === 3);
    expect(rebuilt[2]).toEqual(['hud']);
  } finally {
    await handle.close();
  }
});

it('keeps a browser directory and a claimed generated directory through rebuilds', async () => {
  const dir = copyProject('preserved');
  const addonDir = join(dir, 'addons/hud');
  mkdirSync(join(addonDir, 'browser'), { recursive: true });
  writeFileSync(join(addonDir, 'browser/index.html'), '<!doctype html><title>hud</title>\n');
  ensureRealmPackages(addonDir);

  await buildProject(dir, {});
  const page = join(dir, 'resources/hud/browser/index.html');
  expect(readFileSync(page, 'utf8')).toContain('hud');

  const generated = join(dir, 'resources/final_redscripts');
  mkdirSync(generated, { recursive: true });
  writeFileSync(join(generated, 'final.redscripts'), 'stale\n');
  writeFileSync(
    join(dir, '.cybermp/built.json'),
    `${JSON.stringify([
      { name: 'gamemode', owner: 'addon' },
      { name: 'hud', owner: 'addon' },
      { name: 'final_redscripts', owner: 'redscripts' },
    ])}\n`,
  );

  const handle = await watchProject(dir, { debounceMs: 20 });
  try {
    writeFileSync(join(dir, 'addons/hud/client/src/index.ts'), "console.log('hud v3');\n");
    await waitFor(() => readFileSync(join(dir, 'resources/hud/client.js'), 'utf8').includes('hud v3'));

    expect(readFileSync(page, 'utf8')).toContain('hud');
    expect(readFileSync(join(generated, 'final.redscripts'), 'utf8')).toBe('stale\n');
  } finally {
    await handle.close();
  }
});

it('reports a rebuild failure and keeps watching', async () => {
  const dir = copyProject('failure');
  const rebuilt: string[][] = [];
  const errors: unknown[] = [];
  const handle = await watchProject(dir, {
    debounceMs: 20,
    onRebuilt: (names) => rebuilt.push([...names]),
    onBuildError: (error) => errors.push(error),
  });

  try {
    const manifest = join(dir, 'addons/hud/package.json');
    const original = readFileSync(manifest);
    writeFileSync(manifest, '{ broken');
    writeFileSync(join(dir, 'addons/hud/client/src/index.ts'), "console.log('hud broken');\n");

    await waitFor(() => errors.length === 1);
    expect(String((errors[0] as Error).message)).toContain('package');

    writeFileSync(manifest, original);
    writeFileSync(join(dir, 'addons/hud/client/src/index.ts'), "console.log('hud fixed');\n");
    await waitFor(() => rebuilt.length === 2);
    expect(rebuilt[1]).toEqual(['hud']);
  } finally {
    await handle.close();
  }
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `pnpm --dir packages/resource-builder exec vitest run tests/watch.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 3: Implement `src/build/watch/index.ts`**

Start-up, in order: resolve `root`; require `server.toml` (same `serverToml.missing` message as `build`); `resolveProject`; `selectAddons`; compute `const explicit = normalizeFilter(options.filter).length > 0;` and call `selectWatchTargets(selected, explicit)`. The rebuild function calls `buildProject(config.root, { filter: names, noBrowser: true, keepRedscripts: true, writeProjectFiles: false, progress, verbose })` and reports `report.addons.map((a) => a.name)` through `onRebuilt`. Run one rebuild before arming watchers, routing a failure to `onBuildError` and continuing.

Arm `watch(addon.dir, { recursive: true })` per target. On an event, use the filename when it is a string (`null`/`undefined` means an unknown change under that target) and call `coalescer.add(addon.name)` unless `isIgnoredWatchPath(filename)`. Forward watcher `error` events to `onBuildError` and keep the other watchers. Call `onWatching(targets.map((a) => a.name))` after arming. `close()` closes every watcher, awaits `coalescer.stop()` and resolves `closed`; make it idempotent. On a setup failure after some watchers exist, close them before rethrowing.

- [ ] **Step 4: Export the public surface**

In `src/index.ts`, add:

```ts
export type { WatchHandle, WatchOptions } from './build/watch/index.js';
export { watchProject } from './build/watch/index.js';
```

Do not export `selectWatchTargets` from the package root.

- [ ] **Step 5: Run the watch tests to verify they pass**

Run: `pnpm --dir packages/resource-builder exec vitest run tests/watch.test.ts`
Expected: PASS. If the ignored-directory test is flaky on a slow runner, keep the 150 ms wait and the 15 s deadline; do not lower them.

- [ ] **Step 6: Commit**

```bash
git add packages/resource-builder/src/build/watch packages/resource-builder/src/index.ts packages/resource-builder/tests/watch.test.ts
git commit -m "feat(watch): rebuild local addons on source changes"
```

---

### Task 5: The `build --watch` CLI

**Files:**
- Modify: `packages/resource-builder/src/cli.ts` (usage, `Flags`, `runBuild`, new `runWatch`/`filterList`)
- Modify: `packages/resource-builder/tests/cli.test.ts` (replace the refusal test; add the tests below)

**Interfaces:**
- Consumes: `watchProject` (Task 4), `splitFilterList` (Task 1), `plural` (existing).
- Produces: `cybermp build [dir] --watch [--filter=<names>]`; `--filter` list works for one-shot builds too.

- [ ] **Step 1: Replace the old watch-refusal test and add the CLI tests**

Delete the existing `it('refuses --watch as a usage error instead of building once', …)` test entirely. Then add to `tests/cli.test.ts`. Merge the `node:child_process` import into the existing line rather than adding a second one, and extend the existing `node:fs` import with `renameSync`:

```ts
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';

const active: ChildProcess[] = [];

afterEach(() => {
  for (const child of active.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
});

function spawnCli(args: string[], cwd: string) {
  const child = spawn('node', [CLI, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  active.push(child);
  let stdout = '';
  let stderr = '';
  child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  const exit = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  return {
    child,
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
    exit,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 20000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('timed out waiting for the CLI');
}

it('watch builds once and rebuilds an addon on save', async () => {
  const WATCH_FIXTURE = copyProject('watch');
  const watch = spawnCli(['build', '--watch'], WATCH_FIXTURE);

  try {
    await waitFor(() => watch.stderr.includes('watching 2 addons: gamemode, hud'));
    expect(watch.stdout).toContain('rebuilt 2 resources: gamemode, hud');

    const serverBefore = readFileSync(join(WATCH_FIXTURE, 'server.toml'));
    const source = join(WATCH_FIXTURE, 'addons/hud/client/src/index.ts');
    const temp = `${source}.tmp`;
    writeFileSync(temp, "console.log('hud client watched');\n");
    rmSync(source, { force: true });
    renameSync(temp, source);

    await waitFor(() => watch.stdout.includes('rebuilt 1 resource: hud'));
    expect(readFileSync(join(WATCH_FIXTURE, 'resources/hud/client.js'), 'utf8')).toContain(
      'hud client watched',
    );
    expect(readFileSync(join(WATCH_FIXTURE, 'server.toml'))).toEqual(serverBefore);

    if (process.platform === 'win32') {
      watch.child.kill();
      await watch.exit;
    } else {
      watch.child.kill('SIGINT');
      expect(await watch.exit).toBe(0);
    }
  } finally {
    if (watch.child.exitCode === null && watch.child.signalCode === null) watch.child.kill();
  }
}, 40000);
```

- [ ] **Step 2: Add the flag tests**

```ts
it('watch ignores --no-redscripts instead of deleting the generated resource', async () => {
  const WATCH_FIXTURE = copyProject('watch-no-redscripts');
  const generated = join(WATCH_FIXTURE, 'resources/final_redscripts');
  mkdirSync(generated, { recursive: true });
  writeFileSync(join(generated, 'final.redscripts'), 'stale\n');
  mkdirSync(join(WATCH_FIXTURE, '.cybermp'), { recursive: true });
  writeFileSync(
    join(WATCH_FIXTURE, '.cybermp/built.json'),
    `${JSON.stringify([{ name: 'final_redscripts', owner: 'redscripts' }])}\n`,
  );

  const watch = spawnCli(['build', '--watch', '--no-redscripts'], WATCH_FIXTURE);
  try {
    await waitFor(() => watch.stderr.includes('watching 2 addons: gamemode, hud'));
    writeFileSync(
      join(WATCH_FIXTURE, 'addons/hud/client/src/index.ts'),
      "console.log('hud no-redscripts');\n",
    );
    await waitFor(() => watch.stdout.includes('rebuilt 1 resource: hud'));
    expect(existsSync(join(generated, 'final.redscripts'))).toBe(true);
  } finally {
    watch.child.kill();
    await watch.exit;
  }
}, 40000);

it('one-shot build accepts a filter list', () => {
  const FILTER_FIXTURE = copyProject('filter-list');
  const r = run(['build', '--filter=gamemode,hud'], FILTER_FIXTURE);
  expect(r.status).toBe(0);
  expect(r.stdout).toContain('gamemode');
  expect(r.stdout).toContain('hud');
});

it('rejects an empty --filter entry as a usage error', () => {
  const FILTER_FIXTURE = copyProject('filter-empty');
  const r = run(['build', '--filter=hud,'], FILTER_FIXTURE);
  expect(r.status).toBe(2);
  expect(r.stderr).toContain('--filter');
  expect(r.stderr).toContain('Usage:');
});

it('watch refuses a filter that names an npm addon', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cybermp-cli-watch-npm-')));
  created.push(dir);
  cpSync(NPM_FIXTURE, dir, { recursive: true, verbatimSymlinks: true });
  writeFileSync(join(dir, 'server.toml'), 'resources = []\n');

  const r = run(['build', '--watch', '--filter=hud'], dir);
  expect(r.status).toBe(1);
  expect(r.stderr).toContain('build.watch-target');
});

it('watch refuses a project with no local addons and no filter', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cybermp-cli-watch-empty-')));
  created.push(dir);
  cpSync(NPM_FIXTURE, dir, { recursive: true, verbatimSymlinks: true });
  writeFileSync(join(dir, 'server.toml'), 'resources = []\n');

  const r = run(['build', '--watch'], dir);
  expect(r.status).toBe(1);
  expect(r.stderr).toContain('build.watch-target');
});
```

Add `const NPM_FIXTURE = fileURLToPath(new URL('./fixtures/project-npm', import.meta.url));` next to `PROJECT_BASIC`, and import `renameSync` (already partly imported; extend the `node:fs` import list).

- [ ] **Step 3: Run the CLI tests to verify they fail**

Run: `pnpm --dir packages/resource-builder build && pnpm --dir packages/resource-builder exec vitest run tests/cli.test.ts`
Expected: FAIL — `--watch` is still refused; the filter list is not parsed.

- [ ] **Step 4: Implement the CLI**

In `src/cli.ts`:

1. Update the usage line to
   `cybermp build [dir] [--filter=<names>] [--watch] [--no-browser] [--no-redscripts]`,
   update `--filter` to "Build only the named resources (comma-separated)", add
   `--watch` with the skipped-stages and no-project-write wording from the spec,
   and remove the "watch is not implemented" comments from `COMMAND_FLAGS`/`Flags`.
2. Add `splitFilterList` to the imports.
3. Add `filterList(value): string[] | undefined` that returns `undefined` for no
   value, splits, rejects an empty entry with `usageError('`--filter` must be a comma-separated list of resource names')`, and dedupes.
4. In `runBuild`, call `const filters = filterList(flags.filter); if (flags.filter !== undefined && filters === undefined) return;` before creating the reporter, and branch to `runWatch(dir, filters, flags)` when `flags.watch === true`.
5. `runWatch` creates the progress reporter, calls `watchProject(resolve(dir ?? process.cwd()), { filter: filters, progress, verbose: flags.verbose === true, onWatching, onRebuilt, onBuildError })`, registers `SIGINT`/`SIGTERM` once-handlers that call `void handle.close()`, awaits `handle.closed`, and removes the handlers in `finally`. Writers:
   - `onWatching`: `process.stderr.write(\`watching ${plural(names.length, 'addon')}: ${names.join(', ')}\\n\`)`
   - `onRebuilt`: `process.stdout.write(\`rebuilt ${plural(names.length, 'resource')}: ${names.join(', ')}\\n\`)`
   - `onBuildError`: `progress.fail()` then `process.stderr.write(\`cybermp: ${detail}\\n\`)`, where `detail` is the error's message or `String(error)`.
   Do not set `process.exitCode`: a signal stop exits `0`.

- [ ] **Step 5: Run the CLI tests to verify they pass**

Run: `pnpm --dir packages/resource-builder build && pnpm --dir packages/resource-builder exec vitest run tests/cli.test.ts`
Expected: PASS. On a slow runner the two watch tests may need the 40 s timeout; keep it.

- [ ] **Step 6: Commit**

```bash
git add packages/resource-builder/src/cli.ts packages/resource-builder/tests/cli.test.ts
git commit -m "feat(cli): add build --watch"
```

---

### Task 6: Documentation

**Files:**
- Modify: `packages/resource-builder/README.md`
- Modify: `packages/resource-builder/README.ru.md`
- Modify: `docs/design.md`

- [ ] **Step 1: Replace the README watch note (EN)**

Replace the paragraph under the build-flag notes that says watch is not available with a short section that states: `build --watch` rebuilds the selected local addons on change; `--filter` takes a comma-separated list; the browser and redscripts stages are skipped and `server.toml`/`.addons.json` are not rewritten; run a full `cybermp build` once before watching and after addon-set/order changes; `--watch --no-redscripts` ignores the flag's delete semantics; hotreload performs the restart; Ctrl+C stops it.

- [ ] **Step 2: Replace the Russian note (RU)**

Replace `Режим наблюдения не реализован...` with the same rules in Russian, keeping the existing terminology (`аддон`, `ресурс`, `сборка`, `наблюдение`).

- [ ] **Step 3: Document the design in `docs/design.md`**

Add a `## Watch` section after `## Build` covering: one filtered `buildProject` call per change, why the browser stage is skipped and the redscripts stage is kept rather than dropped, why `server.toml`/`.addons.json` are untouched, the `build.watch-target` refusal, and the native recursive `fs.watch` with no polling fallback.

- [ ] **Step 4: Verify the docs mention every user-visible rule**

Check against the spec: filter list, 150 ms coalescing is internal (no need to document), skipped stages, no project writes, prior full build, `--no-redscripts` ignored, hotreload pairing, Ctrl+C, no polling.

- [ ] **Step 5: Commit**

```bash
git add packages/resource-builder/README.md packages/resource-builder/README.ru.md docs/design.md
git commit -m "docs: document addon watch mode"
```

---

### Task 7: Whole-branch verification

- [ ] **Step 1: Build both packages**

Run: `pnpm -r build`
Expected: exit `0`; `packages/resource-builder/dist/cli.js` and `dist/index.js` rebuilt.

- [ ] **Step 2: Run the full test suite**

Run: `pnpm -r test`
Expected: exit `0`, every package's vitest run passes. Report the exact counts.

- [ ] **Step 3: Run the CLI watch smoke test**

```bash
cd /root/cybermp-resource-builder
tmp=$(mktemp -d)
out=$(mktemp)
err=$(mktemp)
node packages/resource-builder/dist/cli.js init "$tmp" --yes --no-install --no-lint --no-browser
cd "$tmp"
pnpm install --ignore-scripts
node /root/cybermp-resource-builder/packages/resource-builder/dist/cli.js build --watch --progress=plain >"$out" 2>"$err" &
pid=$!
for _ in $(seq 1 100); do grep -q 'watching' "$err" && break; sleep 0.1; done
printf "\nconsole.log('smoke');\n" >> addons/gamemode/client/src/index.ts
for _ in $(seq 1 100); do
  [ "$(grep -c 'rebuilt 1 resource: gamemode' "$out")" -ge 2 ] && break
  sleep 0.1
done
kill -INT "$pid"
wait "$pid"
code=$?
cat "$out"
cat "$err"
echo "exit=$code"
```

Expected: stderr shows `watching 1 addon: gamemode`, stdout shows an initial
`rebuilt 1 resource: gamemode` and a follow-up `rebuilt 1 resource: gamemode`,
and `exit=0`. The install is required even with `--no-install`: it links the
scaffold's shared realm package, without which every build fails with an
unresolved workspace import. On Windows, start the same command in a separate
shell, stop it with `taskkill /PID <pid> /T /F`, and do not assert the exit
code.

- [ ] **Step 4: Review the diff**

Run: `git status --short && git diff --stat`
Expected: only the files named in Tasks 1–6; no `dist/` changes staged (dist is gitignored), no stray temp files.

- [ ] **Step 5: Report**

Report the commands run, the exact test counts, the smoke output, and anything that did not pass. Do not claim success for a step that was skipped.
