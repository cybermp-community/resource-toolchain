# Design notes

Why the toolchain is shaped the way it is. The user-facing reference lives in
[`README.md`](../README.md) and in `packages/resource-builder/README.md`; this
file records the reasoning and the constraints that are easy to violate later.

## Problem

The original `typescript-template` bundled a project layout and three build
scripts (`build.mjs`, `build-redscripts.mjs`, `download-cybermp.mjs`) that
reached into `packages/*/resource.toml`. That made the template the unit of
distribution: to reuse somebody else's HUD you copied files, and nothing tracked
versions, provenance or integrity. A Linux build of `final.redscripts` was not
supported at all.

The toolchain splits that into two packages:

- **`@cybermp-community/addon`** — the contract. A resource is a package with a
  `resource.toml`, a `cybermp` marker in its `package.json`, and either source
  or prebuilt files. The package also ships the validator and the
  `cybermp-addon` CLI, so an author can check a resource without the builder.
- **`@cybermp-community/resource-builder`** — the project side. It resolves
  installed addons, builds them, compiles redscripts, writes `server.toml`, and
  provides the `cybermp` CLI: `init`, `create addon`, `add`, `install`,
  `update`, `remove`, `list`, `build`, `check`, `download`, `run`.

## The addon contract

A resource package is recognised by a marker, not by a filename convention:

```json
{ "cybermp": { "resource": "hud", "requires": ["core-ui"], "build": { "client": { "entry": "client/src/index.ts" } } } }
```

- The resource name is `^[a-z0-9][a-z0-9_-]*$`. Four names are reserved because
  the toolchain owns them: `final_redscripts`, `core`, `mp`, `resources`.
  `hotreload` is not reserved: the official community addon owns that name, and
  the planned builtin stage, if it ships, installs that addon instead of
  generating a rival resource.
- `requires` is validated exactly like a resource name, including the reserved
  list and uniqueness — a dependency graph that can never resolve is rejected at
  validation time, not at order time.
- `build` describes how to produce the resource. `"build": false` means the
  package ships ready-made files; the builder copies them and never invokes a
  bundler.
- `resource.toml` fields (`client_script`, `server_script`, `shared_script`,
  `cef_url`, `file`, `use_game_natives`, `hotreload`) may be a string or an
  array. `files` is the one legacy alias that is rejected by name, so an old
  manifest fails loudly instead of silently shipping nothing. Unknown keys are
  accepted on purpose: the manifest is a Lua/CEF descriptor owned by CyberMP,
  and the toolchain has no business refusing a key the server understands.
- `shared_script` is supported for prebuilt addons only. A source addon has no
  shared bundle step, so the manifest is rejected rather than emitting a
  `shared_script` line that points at a file nothing produces.

## Realm packages

A source addon stopped being one package because one package cannot be one
TypeScript program for four different runtimes. The client and browser both see
an `mp` global, but of different types; the server sees a third; `shared` is
plain TypeScript with no `mp` at all. Two `declare global { const mp: … }`
declarations in one program are a conflict, not a configuration problem. The
browser page also needs Vite and a framework, while the server bundle targets
Node and must not pull either in.

So the source layout is:

- the addon root is the contract only: `package.json` with the `cybermp` marker
  (`resource`, `requires`, `build` entries) and an optional `description`, plus
  `resource.toml`; no scripts, no dependencies;
- every realm — `client`, `server`, `shared`, `browser` — is a workspace package
  with its own `package.json`, `tsconfig.json` (extending the builder's
  `tsconfig.base.json`), `typecheck` script and dependencies. The `mp` global is
  declared once per realm in `src/global.d.ts`;
- `shared` is a normal TypeScript package (`main`/`types` → `./src/index.ts`)
  that the other realms import by package name, because a relative path across
  package roots would bypass the dependency the manifest declares;
- `browser` is a Vite page rendered from a flavor template (`html`, `react`,
  `vue`, `svelte`). The realm is found by its directory, not by a
  `cybermp.build.browser` key, so `--no-browser` can leave it out without
  leaving a dangling build entry.

The realm set is the union of the realms named in `cybermp.build` and the realm
directories that exist. That makes a client-only addon legal and keeps a
directory that exists but is not yet in the marker visible to validation.
`check` reports every deviation as `layout.legacy`; `build` calls the same
predicate and throws before cleanup. It is an error rather than a warning
because a half-migrated addon does not merely look old — its declared entries
point at programs the build cannot compile, and a warning would let a broken
build proceed. Prebuilt addons are exempt by construction: they ship files and
never had realm sources.

`create addon` also maintains the workspace globs (`addons/*` plus one per
realm) and the shared dependency spec. pnpm and bun understand `workspace:*`,
which links the member regardless of its version; npm and yarn do not, so they
get `*` and resolve the member by name. The glob editing is textual so a
hand-written `pnpm-workspace.yaml` keeps its comments and sibling keys, and
`create addon` adds only the globs that are missing.

Distribution crosses that boundary through `cybermp pack`: a published addon is
a prebuilt package (`cybermp.build: false`) containing the bundles, the browser
page and every file the manifest names, with a `files` list that covers all of
them. The source layout is a project-internal convenience; the packed layout is
what another project installs.

## Sources, and why the lock file matters

An addon can come from three places, and all three are first class:

| Source | Spec | Where it lands |
|---|---|---|
| npm | `@scope/name@1.2.3` | `node_modules`, resolved from the project |
| release | `gh:owner/repo@v1.2.0`, `gl:group/repo@v1.2.0`, `https://…zip` | `<workDir>/addons/<resource>` |
| local | `./addons/hud` | used in place, or copied with `--copy` |

`cybermp.lock.json` is committed and covers all three. For a release it records
`resolved`, `integrity` (sha256 of the archive), `url`, `tag` and whether the
user pinned a tag. Because the lock pins the *archive* digest, which cannot be
recomputed from an unpacked tree, install writes a small `.cybermp-install.json`
record into the installed tree with the archive digest and a tree digest; both
are verified on every build. That is an index, not a second lock: the lock
schema stays closed, and an install whose record is missing or from another
archive is reported as an integrity failure rather than trusted.

Reinstall is offline-capable: `cybermp install` restores from the lock and
verifies, and refuses a release entry without a digest instead of restoring
unverified bytes.

## Build

`cybermp build` runs a fixed pipeline and never leaves a half-written project:

1. Load and validate the config; paths in the config are absolute after load.
2. Validate project settings that depend on the resolved addons (for example a
   `redscripts.output` that collides with an addon name) *before* anything is
   deleted.
3. Resolve addons from the three sources, order them by `requires`, reject
   cycles, unknown names and an enabled addon that requires a disabled one.
4. Materialize each addon into `resources/<name>` — glob expansion with realpath
   containment, one shared helper for the manifest `file` patterns so a file
   that ships is the file that compiles.
5. Collect `.reds`, stage them under numeric names in a temp directory, compile
   against the core baseline, check the `REDS` magic, and write
   `resources/final_redscripts/`.
6. Rewrite `server.toml`'s `resources` array by text replacement, so comments and
   formatting survive, with the generated scripts first, then addons in order.

The ownership registry (`<workDir>/built.json`) records which directories the
builder created and who created them. That is what lets cleanup delete our own
output without touching a hand-written resource, and why a directory we do not
own fails with `*.not-owned` instead of being overwritten.

`cybermp check` computes the same expected resource list without compiling,
downloading or touching the network, so it can gate CI. It must be run with the
same switches as the build it checks (`--no-redscripts`).

## Redscripts

`.reds` sources from every addon are compiled into one `final.redscripts`. A
basename collision between two addons is an error rather than a silent
last-one-wins, because the compiler stages files into one flat directory.

The baseline is the CyberMP core bundle
(`<workDir>/mp/<platform>/data/cybermp_core/files/final.redscripts`), which
`cybermp download` provides. The core bundle is byte-identical between the
Windows and Linux server builds, so a project can be compiled on either host;
the compiler version is pinned (0.5.31 — later versions changed the pool format
and no longer read the core bundle). A build with no `.reds` sources copies the
baseline instead of compiling, and needs no compiler at all. If redscripts are
broken for a project, `redscripts.enabled: false` builds without the stage and
reports an error only when an addon actually has `.reds` sources.

## Errors and exit codes

Every failure carries a stable `area.reason` code and its message starts with
that code: `redscripts.collision`, `addons.missing-release`,
`compiler.integrity`, `serverToml.stale`. Codes are the API — scripts and CI
match on them — so a message may be reworded but a code may not silently change
meaning.

Exit codes: `0` success, `1` validation or build failure, `2` usage error.
`cybermp run` is the documented exception: it exits with the server's own code.

## Supply chain

Downloads are treated as untrusted input:

- Every archive entry is screened in one shared place: `..`, absolute paths,
  drive letters, empty names, and symlink/hardlink/device/FIFO entries are
  refused before anything is written. Tar is screened by entry type, zip by unix
  mode.
- A token for GitHub or GitLab is attached per request, and the decision is
  re-evaluated on every redirect hop — HTTP clients strip `authorization` but
  forward custom headers, so a `private-token` would otherwise follow a redirect
  to a mirror.
- A `Location` with a non-http scheme is a redirect failure, not a network one.
- An unknown digest algorithm fails closed instead of being skipped, a cached
  binary or installed tree is re-hashed before use, and a lock entry without a
  digest is an error with the repair command in the message.
- Installs stage into a temp directory on the same filesystem, validate the
  staged tree, then `rename` into place; the previous directory lives outside
  the staging tree, so a failed swap cannot destroy it, and leftovers from a
  crashed run are swept on entry.
- `types.json` is a gate, not documentation: a type package version may only be
  pinned there if the smoke test can typecheck it. Official `@cybermp/*` pins are
  the default. `@cybermp-community/client-types` currently fails `tsc` on
  `dist/precomputed/voice-chat.ts` (`TS2578`) in every published version, so the
  community set is opt-in: `--types=community` refuses that realm instead of
  hiding the blocker, and `--types=none` leaves `mp` declared as `unknown`.
