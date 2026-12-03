# Addon watch mode: design

## Intent and why

A developer iterating on an addon runs the game server with `cybermp run` and
the `@cybermp-community/hotreload` addon. That addon watches the script files a
resource's `resource.toml` names (`client_script`, `server_script`,
`shared_script`) inside `resources/<name>/` and restarts the resource through
`mp.resources.restart` when one of them changes.

Today the other half is manual: every source edit needs `cybermp build`, which
runs the whole pipeline — resolve, materialize, esbuild, browser build,
redscripts compile, `server.toml` rewrite. That is slow and easy to forget.

`cybermp build --watch` should watch the source directories of the selected
local addons and, on a save, rebuild just those addons into
`resources/<name>/` so hotreload notices and restarts them. The builder does
not restart the server, does not talk to the hotreload addon, and does not
change how `cybermp run` works.

## Goals

- `cybermp build [dir] --watch` is a long-running command: one initial build,
  then a rebuild of the selected local addons whenever their sources change.
- `--filter` accepts a comma-separated list of resource names. Without a
  filter, every resolved local addon is watched.
- A rebuild writes the addon's materialized manifest and `file` globs plus the
  `client`/`server` esbuild bundles into `resources/<name>/` — exactly the
  stage sequence of a full build, minus the stages named below.
- The browser and redscripts stages are skipped entirely: no browser command,
  no redscript compile, and — critically — no deletion of an existing
  `resources/final_redscripts/`, no removal of its `server.toml` entry, and no
  dropped ownership claim in `<workDir>/built.json`.
- Watch leaves `server.toml` and `<workDir>/.addons.json` untouched. A rebuild
  replaces `resources/<name>/` and nothing else; the resource list and the
  build record stay as the last full `cybermp build` wrote them.
- A failed rebuild is reported with its stable code and the watcher keeps
  running; the next save retries.
- Ctrl+C stops the watcher cleanly.
- Works on Windows, macOS and Linux on the package's supported Node (>=22.13).

## Non-goals

- Browser (CEF) rebuilds. The development workflow is a Vite/CEF dev server
  reached through `addons.overrides.<name>.cef_url`, or a manual full build.
- Redscript recompilation. `.reds` edits need a one-shot `cybermp build`, or a
  restart of watch without the stage skip.
- Restarting or reloading the server. That is the hotreload addon's job.
- Watching npm or release addons: they have no source directory in the
  project.
- Watching the project's `resources/` directory.
- Rewriting `server.toml` or `.addons.json` from watch. Those files belong to a
  full `cybermp build`; watch cannot add, remove or reorder resources.
- Being the first build of a project. A project with no `server.toml` is
  refused at start-up.
- Discovering addons created after watch started, or reloading
  `cybermp.config.json`; restart the watcher.
- A polling fallback for filesystems that do not deliver native events.

## Anti-goals

A build that technically "succeeds" but:

- deletes `resources/final_redscripts/` or another addon's resource because the
  skipped stages gave their ownership back;
- rewrites `server.toml` at all, and in particular names a `final_redscripts`
  resource that does not exist on disk;
- rebuilds everything (and so makes hotreload restart untouched resources) for
  a one-file save;
- triggers itself by watching a directory the build writes to;
- exits non-zero, or stops watching, because one rebuild failed.

## Constraints

- The CLI output contract stands: `build` prints one outcome line on stdout,
  progress and diagnostics on stderr, exit `0`/`1`/`2`. Watch adds one outcome
  line per rebuild and status lines on stderr.
- `BuildOptions` is exported; `buildProject` is the single pipeline shared by
  `build` and `check`. Watch must not grow a second pipeline.
- `--no-redscripts` today means **skip and drop**: the stage releases its
  registry claim, deletes `resources/final_redscripts/` and omits it from
  `server.toml`. It cannot be reused for watch.
- `--no-browser` means **skip and preserve**: a built `browser/` directory is
  moved aside before cleanup and restored afterwards. This is the behaviour
  watch needs.
- Every materialized or generated directory is tracked in
  `<workDir>/built.json`; a filtered build cleans only the selected names, so
  untouched addons survive.
- Node's built-in recursive `fs.watch` is enough; no new dependency.
- `plannedResources` is the pure source of truth for a full build's resource
  list. Watch does not write that list, so it never has to invent a
  `final_redscripts` entry for a directory it did not produce.

## Approaches considered

1. **Filtered `buildProject`, with the browser skipped, redscripts skipped
   without being dropped, and the project-file stages turned off.** Watch
   calls the existing pipeline with the changed addon names and stage options.
   The stage ordering, cleanup, ownership registry and filter validation stay
   in one place.
   Cost: every rebuild re-resolves the project and reruns stage bookkeeping;
   acceptable, because no bundling of other addons happens.
2. **An incremental path calling `materializeAddon` + `buildLocalAddon`
   directly.** Faster on paper. Rejected: it is a second pipeline that must
   reproduce cleanup, ordering, registry claims and filter validation, and the
   two paths will drift.
3. **A full unfiltered build on every change.** Simplest to write. Rejected:
   it rebuilds every addon and replaces untouched resource directories, which
   makes hotreload restart resources nobody changed.

Chosen: **1**. The trade-off accepted is a re-resolve per save plus
preserve/restore of the selected addons' `browser/` directories; in exchange,
watch and `build` cannot disagree about what a build means.

## Design

### CLI surface

```
cybermp build [dir] --watch [--filter=<names>] [--no-browser] [--no-redscripts]
```

- `--filter` becomes a comma-separated list of resource names (`--filter=hud,gamemode`).
  Entries are trimmed; an empty entry is a usage error (exit `2`); duplicates
  collapse. The list is accepted with or without `--watch`; a one-shot build
  rebuilds exactly the named addons and leaves the others alone, as the single
  name does today.
- Watch always takes the `--no-browser` path: the browser stage never runs,
  and an existing `resources/<name>/browser/` survives each rebuild through the
  existing preserve/restore logic.
- Watch skips redscripts **without touching its output**. A new
  `keepRedscripts` build option makes the stage return before collecting
  sources, claiming the directory or dropping the claim.
- `--no-redscripts` keeps its destructive one-shot meaning (delete
  `resources/final_redscripts/`, drop it from `server.toml`). Under `--watch`
  the CLI accepts the flag and **ignores it**: it is already skipping the
  stage, and forwarding the destructive flag would violate the watch
  guarantees. At the library level, a caller that passes both `keepRedscripts`
  and `noRedscripts` gets `noRedscripts` — the explicit destructive choice —
  but the watch path never sends both.
- Watch never rewrites `server.toml` or `<workDir>/.addons.json`: the rebuild
  passes a new `writeProjectFiles: false` option, so stages 7 and 8 are
  skipped. The resource list and build record stay exactly as the last full
  `cybermp build` wrote them. This is what keeps a `final_redscripts` entry
  from appearing for a directory watch never produced, and keeps a project
  built with `--no-redscripts` from suddenly claiming redscripts on its next
  save. Addon-set, order or `requires` changes therefore need a full build.
- Filter validation reuses today's rule: a name that matches no enabled addon
  is `build.unknown-filter` (with the disabled case explained separately), and
  the message lists every unknown name.
- Target validation is **watch-only**: a filter entry that resolves to an npm
  or release addon is `build.watch-target` because there is no source
  directory in the project to watch. Without a filter, non-local addons are
  simply not watched. A one-shot `build --filter=` keeps today's behaviour,
  where such a name simply re-materializes the prebuilt addon.
- stdout: one line per completed rebuild,
  `rebuilt 2 resources: hud, gamemode`.
- stderr: `watching 2 addons: hud, gamemode` on start, the stable-code error
  for each failed rebuild, and the usual progress stages. The watching and
  error lines are written even when progress is off; the rebuild outcome is
  data, not progress.
- Signals: on SIGINT/SIGTERM the watchers stop, an in-flight rebuild is allowed
  to settle, and the process exits `0`.

### Start-up

1. Require `<root>/server.toml`; a missing file fails with the existing
   `serverToml.missing` before anything is written, because watch cannot
   create a resource list the server could load.
2. Resolve the project once (`resolveProject`) to validate the config and learn
   every addon directory.
3. Validate the filter list against the resolved/ordered/disabled sets, with
   the existing codes and messages.
4. Select the targets: local addons (source or prebuilt) named by the filter,
   or every local addon without one. A non-local target is refused before
   anything is written; a selection with no local addon at all is refused with
   the same `build.watch-target` code (there is nothing to watch).
5. Run one immediate rebuild of the selection with the watch options. Its
   failure is reported and does **not** stop the watcher: resolution already
   proved the directories exist, so the next save is a valid retry.
6. Arm one recursive watcher per target directory and print the watching line.

### Change detection

- One `fs.watch(dir, { recursive: true })` per target directory. The event's
  `filename` is resolved against the watched directory; path separators are
  normalised so the ignore rules behave the same on Windows.
- Events whose relative path contains an ignored segment are dropped:
  `node_modules`, `.git`, `browser`, `dist` and `types/generated`.
  - `browser` is ignored because no browser stage runs; a static page or its
    dev-server sources cannot reach `resources/` through watch anyway.
  - `dist` and `types/generated` are generated output.
  - `.reds` files are **not** ignored: an edit triggers the normal
    materialize/bundle pass (which refreshes a manifest-shipped copy) but the
    redscripts stage does not run, so the compiled resource is unchanged.
- A 150 ms debounce starts after the last matching event. The events collected
  in the window become one rebuild of the union of the affected targets.
- If a rebuild is already running, the watcher records the dirty targets and
  schedules exactly one follow-up rebuild when the current one settles. No
  unbounded queue, no parallel builds.
- Each rebuild calls
  `buildProject(root, { filter: names, noBrowser: true, keepRedscripts: true, writeProjectFiles: false, progress, verbose })`.
  Because it re-resolves, a changed `package.json` marker, `requires` list or
  `file` glob takes effect for the selected addons without restarting the
  watcher. A resource **rename** changes the filter set and needs a restart; so
  does a new addon directory. Because no project file is written, a changed
  addon set or order stays invisible to `server.toml` until a full build.
- A rebuild failure (including a resolution failure caused by a broken config
  or a missing dependency) is printed and the watcher stays armed. The exit
  code is unaffected.

### `keepRedscripts` semantics

- New optional `BuildOptions.keepRedscripts` (for watch and embedders; not on
  the CLI).
- `redscriptsStageRuns(config, options)` returns false when `keepRedscripts` is
  set, because the stage does not execute. Consequences:
  - `buildFinalRedscripts` returns immediately — no source collection, no
    disabled-with-sources refusal, no compiler resolution, no claim, no write,
    no `dropOwnedDir`;
  - `validateProjectSettings` skips the `redscripts.output` clash check: the
    run never writes that directory, and a project whose only problem is a
    redscripts setting must still be buildable in watch;
  - the cleanup stage preserves the generated name: with `keepRedscripts` set,
    `cleanOwnedDirs` receives the selected addon names even when no filter was
    given, so the previously generated directory is never deleted before the
    skipped stage can decide to leave it alone;
  - the ownership registry is untouched.
- `writeProjectFiles: false` skips stages 7 and 8, so `plannedResources` and
  `writeAddonsJson` never run in watch. `server.toml` and `.addons.json` keep
  whatever the last full build wrote — including the absence of
  `final_redscripts` when that build used `--no-redscripts`.
- Precedence: `noRedscripts` wins over `keepRedscripts` for library callers
  (the explicit destructive flag); the watch path never sets both.
- A one-shot build that sets neither behaves exactly as before.

### Browser preservation

`noBrowser: true` is reused as-is: for the selected addons the existing
`resources/<name>/browser/` is moved into the work directory before cleanup and
restored after the build. The cost is a directory move per rebuild; the benefit
is that a manifest `cef_url` or a bundled page keeps working while the source
bundle updates. No browser command runs, so watch starts no child processes.

### Output and exit codes

- Initial errors: the existing codes and exits — `serverToml.missing`,
  `build.unknown-filter` and `build.watch-target` → `1`; usage errors → `2`.
  A missing `server.toml` is checked before the first rebuild writes anything.
- Rebuild failures: printed as `<code>: <message>` on stderr; exit code stays
  untouched, the watcher continues.
- Signal: exit `0`.

### Cross-platform notes

- Recursive `fs.watch` is supported by the package's Node floor on Windows,
  macOS and Linux (inotify).
- Native events can be missed on network filesystems or when inotify limits are
  exhausted; v1 does not poll. `cybermp build` remains the fallback, and the
  docs say so.
- No shell or child process runs during a rebuild, so none of the process-group
  handling used by the browser build applies.

## Tests

- **Unit**
  - filter list parsing: trimming, empty entry, duplicates, one-shot and watch
    paths;
  - target selection: local source, local prebuilt, npm/release refusal
    (`build.watch-target`), disabled/unknown names;
  - ignore predicate: POSIX and Windows separators, nested `node_modules`,
    `browser`, `dist`, `types/generated`; `.reds` not ignored;
  - coalescing: fake timers and an injected build function; an event during a
    build schedules exactly one follow-up; two directories in one window become
    one union build.
- **Build**
  - `keepRedscripts` never resolves a compiler, never claims or drops the
    directory, and leaves `resources/final_redscripts/` and its registry claim
    untouched;
  - a project whose `redscripts.output` clashes with a resource name builds
    under `keepRedscripts` (the validation is skipped) but still fails a full
    build;
  - `writeProjectFiles: false` leaves `server.toml` and `.addons.json`
    byte-identical, including a project whose resources list omits
    `final_redscripts`;
  - `noRedscripts` still wins over `keepRedscripts` for library callers;
  - a filter list rebuilds both named addons and leaves every other owned
    directory untouched;
  - unknown/disabled names in a list produce the same codes and a message that
    names every offender.
- **CLI** (spawns `dist/cli.js`, so the package is built first)
  - the old "refuses `--watch`" test is replaced: watch builds once, prints the
    watching line, and stays alive;
  - editing `addons/<name>/client/src/index.ts` produces a rebuild line and a
    changed `resources/<name>/client.js`; `server.toml` is byte-identical
    before and after, so no phantom `final_redscripts` appears;
  - a project with an existing `resources/final_redscripts/` keeps it through
    `--watch --no-redscripts` (the flag is ignored, not forwarded);
  - SIGINT exits `0`;
  - `--filter=hud,gamemode` builds both;
  - a one-shot `--filter=<npm addon>` still builds the prebuilt addon; only
    `--watch` refuses it with `build.watch-target`.
  - These use async `spawn` with a deadline-based wait and explicit per-test
    timeout (the vitest default 5 s is too short for a watcher round-trip).

## Documentation

- `packages/resource-builder/README.md` and `README.ru.md`: replace the
  "watch mode is not available" note with a watch section covering the filter
  list, the skipped browser/redscripts stages, the hotreload pairing, the
  browser/redscripts caveats, the fact that `server.toml`/`.addons.json` are
  not rewritten (run a full build after addon-set or order changes), the
  requirement of a prior full build, and Ctrl+C.
- CLI usage text: add the `--watch` line and option, change `--filter` to
  `<names>`, and describe what watch skips.
- `docs/design.md`: add a short Watch section explaining the single-pipeline
  choice and the `keepRedscripts` / `noRedscripts` distinction.

## Left to the builder

- Module split for the watcher (one module or separate ignore/coalesce
  helpers) and the exported names.
- The exact wait strategy and timeouts in the CLI integration test.
- Message wording for the new `build.watch-target` error and the watching line.
- Whether a rebuild line carries elapsed time (optional; not required by the
  design).
