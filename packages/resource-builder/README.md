<h1 align="center">@cybermp-community/resource-builder</h1>

<p align="center">Scaffold, build, and run CyberMP projects with the <code>cybermp</code> CLI.</p>

<p align="center"><a href="./README.md">English</a> | <a href="./README.ru.md">Русский</a></p>

## Quick start

The package requires Node.js `>=22.13.0 <23 || >=23.5.0`. Run the published CLI without installing it globally:

```bash
npx @cybermp-community/resource-builder@latest init my-project
# with pnpm
pnpm dlx @cybermp-community/resource-builder@latest init my-project
```

To use it inside an existing project, add it as a dev dependency and run it through your package manager:

```bash
pnpm add -D @cybermp-community/resource-builder
pnpm exec cybermp check .
```

`init` installs the generated project's dependencies by default; pass `--no-install` to skip that step. `check` validates the project and reports `0 errors, 0 warnings` on a fresh scaffold. The README in `my-project` covers installing dependencies, downloading the server, building resources and running it.

The builder resolves addons from npm, GitHub, GitLab, archive URLs and local paths. It bundles scripts with esbuild, compiles REDscript, and keeps `server.toml` in sync. The addon contract and standalone validator live in [`@cybermp-community/addon`](../addon/README.md).

## Project layout

| Path | What it is |
| --- | --- |
| `cybermp.config.json` | Optional project configuration. Every key has a default. |
| `cybermp.lock.json` | Committed record of release and local-path addons, with SHA-256 integrity where available. |
| `server.toml` | The server configuration. **Always** at the project root (the server reads it from its working directory and has no path flag); the build rewrites its `resources` array and nothing else. The template ships the full `[core]` and `[core.overrides]` blocks. |
| `resources/` | `resourcesDir` — what the server gets as `-rdir`. The build writes addon directories there and tracks which ones it owns in `built.json`. |
| `.cybermp/` | Default `workDir`: compiler cache, unpacked release addons, `built.json`, the `.addons.json` build report, and `pack/` output. Deleting it drops the record of owned `resourcesDir` directories. Run `cybermp install` to restore unpacked release addons. |
| `addons/` | Local source addons, matched by `addons.local`. Each addon is a root package plus one workspace package per realm (`client`, `server`, `shared`, `browser`). |

## Realm packages

A source addon is not a single npm package: its root `package.json` carries the
`cybermp` marker, and every realm it ships is a workspace package of its own.
`cybermp create addon` writes that layout:

```text
addons/hud/
  package.json          # the marker: resource name, build entries, description
  resource.toml         # client_script, server_script; cef_url/file for browser
  client/
    package.json        # @night-city/hud-client: typecheck, type package
    tsconfig.json       # extends @cybermp-community/resource-builder/tsconfig.base.json
    src/index.ts
    src/global.d.ts     # `const mp: MpClient`
  server/               # the same, plus @types/node for the Node bundle
  shared/               # main/types -> ./src/index.ts; no `mp` global
  browser/              # the CEF page: a Vite app rendered from a flavor
```

The realm flags are additive: `create addon` scaffolds `client,server`
by default, `--shared` adds `shared`, and `--browser=<html|react|vue|svelte>`
adds `browser` in that flavor (`html` when none is named). The resource name is
the addon directory name; the root package is `@<scope>/<name>` for a scoped
project and `<project>-<name>` otherwise, and a realm package is that name plus
`-<realm>`.

Every realm owns its `package.json`, `tsconfig.json`, `typecheck` script and
dependencies because the `mp` global is typed differently per realm — one
TypeScript program cannot include two declarations of it — and because each
realm's toolchain differs: the browser page is a Vite app, the server bundle
targets Node. The Vue browser package also depends on `@types/node`, which
stock `vue-tsc` needs to typecheck its generated Vite config. The client and
server import the shared package by package name, not by a relative path across
packages.

The realm packages are workspace members (`pnpm-workspace.yaml` for pnpm,
`package.json#workspaces` for npm, yarn and bun) under the five globs
`addons/*`, `addons/*/client`, `addons/*/server`, `addons/*/shared` and
`addons/*/browser`. `create addon` adds any missing globs before it installs.
The client and server depend on the shared package with `workspace:*` under
pnpm and bun; scaffolds for npm and yarn use `*` to link the local member by
version.

For a browser package with `scripts.build`, both `build` and `pack` look for
`packageManager` or a lockfile in the browser package first, then in the
project root. If neither declares a manager, they use npm. The generated
browser packages use the workspace manager by default.

`check` reports a source addon that still uses the legacy single-package layout
as `layout.legacy` errors, and `build` refuses it with the same code before the
cleanup stage, so nothing in `resources/` is touched. The checks are:

- every realm directory that exists, or is named in `cybermp.build`, has a
  readable `package.json` with a non-empty `name`;
- a declared `client`/`server` entry resolves inside its realm directory;
- `shared/package.json` declares `main` and `types` pointing at a `.ts` entry
  inside `shared/`.

Prebuilt addons (`kind: prebuilt`: npm, release archives, local
`"build": false`) ship files rather than realm sources and are exempt. To
migrate an old addon, move the directory aside, run `cybermp create addon
<name>`, and move the sources into the generated realm packages; the error
lists every missing manifest at once, so a partial migration is one failure,
not a fix-run-again loop.

## Configuration

`cybermp.config.json` is read from the project root; without it every default
applies. The key set is closed: an unknown key is `config.unknown-key`, and
`serverToml` / `build` are deliberately not project keys (the first is fixed,
the second lives in each addon's `package.json`).

```json
{
  "$schema": "./node_modules/@cybermp-community/resource-builder/schema/config.json",
  "resourcesDir": "resources",
  "workDir": ".cybermp",
  "addons": {
    "local": ["addons/*"],
    "order": ["economy", "hud"],
    "overrides": { "hud": { "cef_url": "http://localhost:5173" } },
    "disabled": [],
    "extraResources": []
  },
  "redscripts": {
    "enabled": true,
    "compilerVersion": "0.5.31",
    "baseline": "core",
    "output": "final_redscripts"
  },
  "server": { "platforms": ["linux"], "version": "v4.0.5-beta.2" }
}
```

| Key | Type | Default | Meaning |
| --- | --- | --- | --- |
| `$schema` | string | — | Editor schema URL. Ignored by the build. |
| `resourcesDir` | string | `"resources"` | Directory passed to `-rdir`. Relative values resolve against the project root. |
| `workDir` | string | `".cybermp"` | Compiler cache, unpacked release addons and build records. Relative values resolve against the project root. |
| `addons.local` | string[] | `["addons/*"]` | Directory globs that resolve local source addons. Absolute globs and `..` segments are rejected. |
| `addons.order` | string[] | `[]` | Explicit load order by resource name. Addons not listed follow in dependency-graph order. |
| `addons.overrides` | object | `{}` | Manifest edits applied to the **materialized copy** (not `node_modules`), keyed by resource name. Only `cef_url`, `hotreload`, `use_game_natives`. |
| `addons.disabled` | string[] | `[]` | Addons kept installed but neither built nor listed in `server.toml`. The only way to switch one off. |
| `addons.extraResources` | string[] | `[]` | Hand-managed resources already in `resourcesDir`; copied into `server.toml` as they are. |
| `redscripts.enabled` | boolean | `true` | Whether `final_redscripts` is built at all. |
| `redscripts.compilerVersion` | string | `"0.5.31"` | Pinned `redscript-cli` version. |
| `redscripts.platform` | `"win" \| "linux"` | — | Platform whose compiler and core baseline are used. Resolved as this field, then `server.platforms[0]`, then the host platform. |
| `redscripts.baseline` | string | `"core"` | `core` uses the downloaded core `final.redscripts`; `none` compiles with the core sources (needs `CYBERMP_REDSCRIPT_COMPILER`, because the pinned compiler requires `-b`); any other value is a path to a baseline file. |
| `redscripts.output` | string | `"final_redscripts"` | Resource name of the compiled scripts: one lowercase path segment, never a name the project already uses. |
| `server.platforms` | `("win" \| "linux")[]` | host platform | Server builds to keep downloaded. `download` installs all of them unless `--platform` is given. |
| `server.version` | string | latest release | Pinned server release tag. |

Precedence: CLI flags, then `cybermp.config.json`, then the `cybermp` field of
an addon's `package.json`, then the defaults.

## Commands

```text
cybermp init [dir] [--template=<name>] [--types=<community|official>] [--pm=<pm>]
                    [--browser=<html|react|vue|svelte>|--no-browser]
                    [--no-install] [--no-lint] [--force]
cybermp create addon <name> [dir] [--realms=<client,server,shared,browser>] [--shared]
                    [--browser=<html|react|vue|svelte>]
                    [--types=<community|official|none>] [--no-install] [--pm=<pm>]
cybermp build [dir] [--filter=<names>] [--watch] [--no-browser] [--no-redscripts]
cybermp check [dir] [--no-redscripts]
cybermp add <spec> [dir] [--first|--before=<name>|--after=<name>] [--asset=<name|glob>]
             [--copy] [--pm=<pm>]
cybermp remove <name-or-package> [dir] [--pm=<pm>]
cybermp list [dir]
cybermp install [dir] [--pm=<pm>]
cybermp update [name] [dir] [--to=<tag>]
cybermp download [dir] [--platform=<win|linux>] [--version=<tag>] [--latest]
cybermp run [dir] [--prod]
cybermp pack <name> [dir] [--out=<dir>] [--name=<package>] [--tarball] [--dry-run]
```

`<dir>` is the project directory and defaults to the current directory. Every
command also accepts `--yes` (accept defaults, never prompt), `--no-input`
(never prompt; a missing required value is a usage error),
`--progress=<auto|plain|off>`, `--quiet` (`--progress=off`) and `--verbose`
(stream package-manager and browser build command output).

| Command | What it does |
| --- | --- |
| `init` | Renders a project template (default `project-default`) into an empty directory, pins the type packages, runs `<pm> install` and prints the next steps. `--force` allows a non-empty directory and refreshes scaffold files; browser page files are replaced only when the scaffold can prove they are unchanged (see [The project template](#the-project-template)); `--no-lint` leaves biome out; `--no-install` skips the install; `--browser=<flavor>` picks the example addon's browser page (`html` by default, or the existing flavor on a refresh) and `--no-browser` leaves the realm out; `--ship-types` adds the shipped-types pipeline to the example addon (see [Shipping types](#shipping-types)). Asks for unflagged values in a terminal. |
| `create addon` | Scaffolds `addons/<name>` inside an existing project: package marker, `resource.toml`, one workspace package per `--realms` entry (`client,server` by default, `--shared` adds `shared`), each realm's `tsconfig.json` and type packages. `--browser=<html|react|vue|svelte>` adds the browser realm in that flavor; `--ship-types` adds the shipped-types pipeline (see [Shipping types](#shipping-types)) and implies `shared`. Ensures the workspace globs, appends the addon to `addons.local` when no glob resolves it, and installs. Asks for unflagged values in a terminal. |
| `build` | Resolves the project, builds local addons with esbuild, materializes every addon into `resourcesDir`, compiles `final_redscripts`, rewrites `server.toml` and writes `<workDir>/.addons.json`. |
| `check` | Validates without writing: every addon against the contract, and `server.toml`'s `resources` array against the order a build would write. Never resolves or downloads a compiler. |
| `add` | Installs one addon from `@scope/pkg[@range]`, `gh:owner/repo[@tag]`, `gl:group/repo[@tag]`, an `http(s)://` archive URL or a local path; validates it and registers it in `addons.order`. A failed validation rolls the install back. |
| `remove` | Removes an npm dependency, a lock entry, or a local addon registered in `addons.local` (deleting its directory once no remaining glob matches it), and its `addons.order` entry. Accepts a resource name or an npm package name. |
| `list` | One row per installed addon: name, version, source, order position. |
| `install` | Runs the package manager's install and restores every release addon recorded in `cybermp.lock.json` (verifying its sha256). |
| `update` | Re-resolves releases to the latest tag (a pinned tag stays pinned unless `--to` is given) and recomputes the hash of local path addons. |
| `download` | Downloads the CyberMP server builds for `server.platforms` (or `--platform`) into `<workDir>/mp/<platform>`. `--version` and `--latest` are mutually exclusive. |
| `run` | Starts `<workDir>/mp/<platform>/cybermp-server -run -rdir=<resourcesDir>` with the project as its working directory; `--prod` sets `NODE_ENV=production`, otherwise `development`. A non-zero server exit becomes the CLI's exit code. |
| `pack` | Builds one local source addon into a staged prebuilt package under `<workDir>/pack/<name>`: every `file` path, the client/server bundles, the browser page, and a distribution `package.json` (`cybermp.build: false`, a `files` list of everything produced) validated as prebuilt. Without `--tarball` the directory is not checked against npm's inclusion rules and is not publish-ready; `--tarball` adds the verified archive. See [Publishing an addon](#publishing-an-addon). |

Notes on the build flags:

- `--filter=<names>` builds only the listed resources (comma-separated). The
  other addons stay in `server.toml`; only the selected ones are rebuilt. A
  value that names no resolved addon is `build.unknown-filter`, not a build
  that quietly does nothing; a name that *is* resolved but sits in
  `addons.disabled` is refused with the same code and a message that says the
  addon is disabled, so a typo and a deliberate exclusion do not read alike.
- `--no-browser` skips the CEF build of local addons. A `browser/` directory a
  previous build produced is kept, so the manifest and a local `cef_url` still
  point at a UI instead of a missing directory.
- `--no-redscripts` skips the redscripts stage entirely: no compile, and
  `final_redscripts` is left out of `server.toml`. `check --no-redscripts`
  accepts a `resources` list without it.
- `build --watch` rebuilds the selected local addons when their sources change.
  The rebuild writes `resources/<name>`, where `@cybermp-community/hotreload`
  picks the addon up to restart it; the builder never restarts the server itself.
  Without `--filter`, every local addon is watched; with it, the comma-separated
  list selects the targets. npm and release addons are not watched, and an
  explicit filter naming one fails with `build.watch-target`.
- A watch rebuild skips the browser and redscripts stages: an existing
  `resources/<name>/browser` and `resources/final_redscripts` are left untouched.
  `.reds` edits trigger a rebuild, but watch does not recompile them; run a full
  build for redscripts. `--watch --no-redscripts` is accepted and ignored.
- Watch does not rewrite `server.toml` or `.addons.json`. Run a full
  `cybermp build` once before watching, and again after changing the addon set or
  its order.
- A failed rebuild is reported and watching continues. Ctrl+C stops watch
  cleanly. Watch uses native recursive file events and has no polling fallback,
  so on a filesystem that misses them, `cybermp build` remains the fallback.

Values shared by several commands: `--pm` is one of `pnpm`, `npm`, `yarn` or
`bun` (default: detected from the project's `packageManager` field or lockfile;
when nothing is detected, `init` falls back to `pnpm` and the other commands to
`npm`); `--types` is `community` or `official` (`none` for `create addon` only;
default: the official set described under [Types](#types)); `--realms` is a
comma-separated subset of `client`, `server`, `shared`, `browser`. `add` positions
the addon in `addons.order` with `--first`, `--before=<name>` or
`--after=<name>`.

## Interactive prompts

`init` and `create addon` ask for what the command line left open. A flag or
positional always wins and is never asked again. Prompts run only when both
`stdin` and `stderr` are terminals, so a pipe or CI never blocks:

- `init` asks for the project name (default: the directory basename, sanitized),
  the package manager (the detected one, `pnpm` for a new directory), the type
  set (`official` or `community`), whether to add Biome, whether to add a
  browser realm and then its flavor (default `html`, or the existing flavor on a
  refresh), and whether to install. A non-empty target asks before overwriting
  unless `--force` is given; without a prompt it fails with
  `init.directory-not-empty` (exit `1`). Files the template does not name are
  kept.
- `create addon` asks for the addon name (required, no default), the realms
  (client and server selected), the flavor when the browser realm is selected,
  the type set (`official`, `community` or `none`), and whether to install.

`--yes` accepts every default and asks nothing; `--no-input` also asks nothing,
but it does not invent a required value: a missing addon name is
`create.bad-name`, a usage error (exit `2`). Ctrl+C at a prompt exits `130`
before anything is written. Both flags are accepted by every command, including
those that never prompt.

## The project template

`init` renders `project-default`. Its example `gamemode` addon uses the realm
layout above with a browser page rendered from one of four flavors: `html`
(vanilla TypeScript, the default), `react`, `vue` or `svelte`. Every flavor is
a Vite package with `base: './'` — CEF loads the page from the resource
directory, not a web root — a `build`, `dev` and `preview` script, a
`typecheck` script, and a `src/global.d.ts` declaring `mp` from the pinned
browser type package. `init --browser=<flavor>` picks one, `init --no-browser`
omits the realm, and `build --no-browser` skips the CEF build while still
bundling the scripts.

The example also shows the typing contract. Each realm declares its own `mp` in
`src/global.d.ts` — `MpClient` with the game natives on the client, `MpServer`
on the server — because one program cannot hold two declarations of the global.
The REDscript example `assets/reds/TestReds.reds` ships no definitions, so its
declaration is written once, by hand, in `addons/gamemode/shared/src/reds.ts`,
and imported by the client; the shared entry re-exports it, so a project
scaffolded with `--ship-types` publishes `TestReds` to the projects that install
the addon.

When refreshing a project with `init --force`, the project files the template
names are overwritten and everything else stays. The generated browser package
carries an ownership record, `addons/gamemode/browser/.cybermp-browser.json`,
holding each generated path and its SHA-256. A refresh replaces or retires only
a path that record proves it wrote and that you left unchanged. A generated
file you edited is kept and listed at the end of the run; so is a file the
refresh would otherwise write or retire but cannot prove it owns. A flavor
switch that would need to overwrite such a file stops with `init.write` instead;
`--no-browser` retires the generated page files it can prove and keeps the rest.
A scaffold from before the record existed has no ownership evidence: existing
page files are kept and listed, missing ones are added, and a flavor switch that
would overwrite one stops with `init.write`. An omitted browser option keeps the
existing recognized choice.

The root scripts are:

| Script | Command |
| --- | --- |
| `dev` | `cybermp run` |
| `prod` | `cybermp run --prod` (`NODE_ENV=production`) |
| `build` | `cybermp build` |
| `check` | `cybermp check` |
| `download` | `cybermp download` |
| `lint` | `biome check .` (omitted with `--no-lint`) |
| `typecheck` | the manager's recursive form: `pnpm -r --if-present run typecheck`, `npm run typecheck --workspaces --if-present`, `bun run --filter '*' typecheck`, or yarn's workspace form |

The script names are identical under every package manager; only the
invocation differs (`pnpm dev`, `npm run dev`, `yarn dev`, `bun run dev`).

`server.toml` ships the full `[core]` block (`nametags`, the gameplay
restrictions, the `files` archive list including `ArchiveXL`) and
`[core.overrides]`; the build rewrites only `resources`. `biome.json` ignores
the generated and runtime directories through `files.includes`: `["**",
"!**/resources", "!**/.cybermp", "!**/dist", "!**/logs", "!**/crashdumps",
"!**/cache", "!**/mp"]`. Biome cannot read `cybermp.config.json`, so a custom
`resourcesDir` must be added to `files.includes` by hand. The template pins the
builder's own range, `engines.node >=22.13.0 <23 || >=23.5.0`, and depends on
the builder from its own `devDependencies`.

## Exit codes and output

| Exit code | Meaning |
| --- | --- |
| `0` | Success. For `check`, no errors (warnings do not fail it). |
| `1` | Validation or build failure, or an internal error the CLI reports as `cybermp: <message>` on stderr. |
| `2` | Usage error: unknown command or option, a flag the command does not take, a bad flag value, or a missing required value with prompts disabled. The usage block is printed. |
| `130` | A prompt was cancelled with Ctrl+C; nothing was written. |

Output contract, because CI reads it:

- `build` prints one line on stdout (`built N resources: ...`) and nothing
  else; `--watch` prints one `rebuilt …` line per completed rebuild.
- `check` prints every issue on **stderr** as `<level> <code> <path>: <message>`
  and its one-line summary on **stdout** (`checked <dir>: N errors, M warnings`),
  so stderr stays pure diagnostics.
- Progress is stderr-only: `--progress=auto` (default; a live line on a TTY,
  silent on a pipe), `--progress=plain` (stage start, 25/50/75 % crossings and
  completion) or `--progress=off`. `--quiet` is `off` and wins over
  `--progress`; `--verbose` streams package-manager and browser build command
  output. `check` never reports progress.
- Failures are `BuilderError`s: the message is `<code>: <human message>` and the
  code is stable and machine-readable, shaped `area.reason` (`config.parse`,
  `path.missing`, `manifest.legacy-files`, `layout.legacy`, `compiler.integrity`,
  `server.download`, …). Codes never change meaning between releases; messages
  may be reworded.

## Addon sources

| Source | Syntax | What appears in the project |
| --- | --- | --- |
| npm | `@scope/pkg`, `@scope/pkg@1.2.0` | a dependency in `package.json`; resolution stays in the package manager's lockfile |
| release | `gh:owner/repo@v1.2.0`, `gl:group/repo@v1.2.0`, or a direct archive URL | an entry in `cybermp.lock.json`; unpacked into `<workDir>/addons/<name>/` |
| path | `./addons/hud`, `../shared-addon` | a glob in `addons.local`, no copying (`--copy` snapshots it to `./addons/<resource>`) |

For releases, the toolchain takes the single archive when the release ships
one; several archives require `--asset=<name|glob>`; none is an error with a
hint to pass a direct URL. `.zip` and `.tar.gz` are supported and must contain
`package.json` and `resource.toml` at the root. The resource name and version
always come from `package.json` inside the addon, never from the tag; a
mismatch with the tag is a warning. Two sources claiming one resource name is
an error.

`add` and `update` write `cybermp.config.json` only through its `addons` keys;
the rest of your configuration and comments are left alone.

## Publishing an addon

A local addon is a *source* addon: a root package holding the `cybermp` marker
and one workspace package per realm. That is not what another project installs —
a published addon must already contain its built scripts, its browser page and
every file `resource.toml` references. `cybermp pack` performs that translation:

```bash
pnpm exec cybermp pack hud
```

The command writes `.cybermp/pack/hud` and publishes nothing. Without
`--tarball` the directory is *staged*: it is assembled and validated as a
prebuilt addon, but npm's inclusion rules were not exercised, and npm can still
leave out a file the distribution `files` list declares. The staged directory
is not publish-ready. To build and verify the archive, rerun:

```bash
pnpm exec cybermp pack hud --tarball
```

Publish the archive at the path the command prints.

The package is assembled in a unique staging directory beside the destination
and moved to `<workDir>/pack/<name>` only after it passes validation:

1. `resource.toml` is copied verbatim and every `file` glob match is copied with
   its relative path (`.reds` sources and data assets included). For a source
   addon the `browser/` subtree is not copied — the build supplies it. The
   addon's `README.md`, any `README.<locale>.md`, and `LICENSE`/`LICENSE.md` are
   copied as well when present: the registry page renders the readme and the
   license file, and the server never reads them.
2. The local addon build runs: `client.js` and `server.js` are
   bundled with esbuild and the browser page is built or copied, exactly as
   `cybermp build` does it.
3. A distribution `package.json` is written: the addon root's name, version,
   description, license and repository (each omitted when absent), `type:
   "module"`, no `private`, no `scripts` and no dependencies, the `cybermp`
   marker with `build: false` and `requires` when the addon has any, and
   `files` — every produced content path. `repository` is what npm compares
   with the provenance bundle, so an addon published with provenance needs it.
4. Every manifest-referenced script, `cef_url` and `file` entry is resolved
   against the built stage, so a missing literal or a glob that matches no
   regular file (including `browser/**` output) is an error. The tree then runs
   the same prebuilt pass an installing project uses. A failure removes staging
   and leaves the previous output untouched.
5. With `--tarball`, the archive is produced before the swap and stays inside
   the package directory; the printed path is the file to publish. With npm,
   the dry-run file list must match the expected package contents (the
   distribution `files` plus `package.json`). Both the older array and npm 12
   object output formats are accepted. For every package manager, the real
   archive contents are checked by listing members without extracting them. A
   file npm always ignores, such as `.npmrc`, therefore fails the pack instead
   of producing a package that claims to be complete.

### Shipping types

An addon can expose TypeScript declarations to the projects that install it. Put
them under `types/` at the addon root, with `types/index.d.ts` as the entry, and
`pack` copies the directory and writes `types` and `exports` into the
distribution `package.json`. A consumer then imports the shapes by package name
and merges them into its own global declaration:

```ts
// addons/<name>/client/src/global.d.ts
import type { MpClient } from '@cybermp/client-types';
import type { SomeGameTypes } from '@cybermp-community/some-addon';

declare global {
  const mp: MpClient & { game: MpClient['game'] & SomeGameTypes };
}
```

The declarations are the author's: the toolchain does not generate them from
`.reds` or from Codeware, because neither ships TypeScript definitions. The
entry is required — a `types/` directory without `types/index.d.ts` fails with
`pack.types-entry` instead of producing a package with no types. Declarations
resolve only for an addon installed from npm; a release archive is unpacked
outside `node_modules`.

Shapes that already exist as TypeScript can be generated instead of written
twice: keep them in the `shared` realm as plain `.ts` files with only
`export interface`/`export type` (esbuild drops them from the bundles) and emit
declarations into `types/generated`:

```json
// shared/tsconfig.build.json
{
  "extends": "./tsconfig.json",
  "compilerOptions": {
    "noEmit": false,
    "declaration": true,
    "emitDeclarationOnly": true,
    "outDir": "../types/generated"
  }
}
```

```ts
// types/index.d.ts
export * from './generated/index.js';
```

`pnpm --filter '<shared package>' exec tsc -p tsconfig.build.json` produces the
directory; commit it so `pack` does not need a compiler. Two rules make the
result sound. Use `.ts`, not `.d.ts`: declaration emit does not copy `.d.ts`
inputs into `outDir`, so a re-export of one leaves a module the package does not
contain. And do not import engine types (`@cybermp/*-types`) from those files:
the official and community type sets are different packages, so a declaration
that imports one cannot compile in a project pinned to the other.

The scaffolding commands write that pipeline for you. `init` and `create addon`
ask `Generate consumer types from the shared realm?` in a terminal; `--ship-types`
answers it without a prompt, and `--yes` or `--no-input` take the default, which
is no. A yes writes the entry and the build tsconfig, adds `types:emit` to the
shared realm, and runs it once the install has put `tsc` in place. A scaffold
whose install was skipped prints the command instead, so the first
`<pm> ... types:emit` is always one copy away. A failed emit is reported and the
scaffold stays written.

A packed directory carries a dedicated `.cybermp-pack.json` marker. Format 3
records `format`, `addon`, `version`, `out` and `files`: `out` is the real
destination the package was written to, and `files` holds every generated path
relative to the package with its SHA-256. The inventory includes the
distribution `package.json` and any tarball, but never the marker itself.
`--out` replaces only a directory whose marker passes every check: format 3,
the same addon name, an `out` equal to this destination's real path, and a tree
that still matches the recorded inventory exactly. An added, changed or missing
file, or an entry that is not a regular file, makes the pack fail with
`pack.ownership` before anything moves. A marker copied from another directory
is refused with `pack.ownership` even when its files match. An older marker
(format 1 or 2) cannot prove which destination it belongs to and is refused as
`pack.legacy-output`; a directory without a readable marker is
`pack.out-exists`. The project and source addon roots, their parents, and
paths that overlap source realm directories are refused with `pack.bad-out`.
That includes aliases to protected paths; the destination itself cannot be a
symlink either. The previous output is renamed aside, restored if the swap
fails, and removed only after the new package is in place; the destination is
never deleted recursively.

`pack` writes its package output under `<workDir>/pack/<name>` (or `--out`)
and nothing else in the project: `resources/`, `server.toml`,
`cybermp.lock.json` and the build record stay untouched. The one exception is
the browser build: like `cybermp build` it runs the addon's own browser command
in `addons/<name>/browser` and leaves that command's `dist` directory there
(`--dry-run` runs the build too). `--dry-run` and `--tarball` cannot be
combined; passing both is a usage error (exit `2`).

| Flag | Effect |
| --- | --- |
| `--out=<dir>` | Write the package directory there instead of `<workDir>/pack/<name>`. Only previous pack output of the same addon, written to this destination and unchanged since, is replaced; an unmarked directory is refused. |
| `--name=<package>` | npm name of the packed package (default: the addon root's own name). |
| `--dry-run` | Print the file list and the distribution `package.json`; no package directory or marker is written, but the browser build still runs and updates the addon's `browser/dist`, exactly as `cybermp build` does. |
| `--tarball` | Run the project's package manager's `pack`, verify the archive against the distribution files, keep it in the package directory and print its path. This is the verified artifact to publish. |
| `--verbose` | Stream the browser build and real tarball command's output to stderr, one clean line at a time. |

Only a source addon can be packed (`pack.not-source` otherwise); an addon name
that matches nothing is `pack.unknown-addon`. Publication uses the verified
tarball, and the published package is resolved by `cybermp add <package>` like
any npm addon.

## The lock file

`cybermp.lock.json` is committed and covers everything npm's lockfile cannot:
release archives and local paths. npm addons are never recorded here — their
lockfile is the package manager's.

The `version: 1` format stores entries in `addons`. Release entries record
`source: "release"`, `resolved`, `integrity`, `url`, and, when applicable,
`tag` and `pinned`. Local entries record `source: "path"`, `resolved`, and
`path`, with `integrity` when available.

Entries are keyed by **resource name**, serialized deterministically (sorted
keys, two-space indent), and verified on `install` and `build`: a release whose
archive no longer matches `integrity`, or whose unpacked copy is gone, fails
with a `cybermp install` hint instead of building something different from what
was locked. A key must be a usable, non-reserved resource name (`lock.parse`
otherwise), and it must equal the `cybermp.resource` of the package installed
under it (`addons.name-mismatch` otherwise) — the lock follows the resource the
project loads, and a hand-edited key cannot rename what the package ships. A
missing file is an empty lock.

## Types

`init` and `create addon` pin type packages from
`templates/types.json`, which the typecheck gate (`scripts/types-smoke.mjs` in
this repository) verifies: it builds the smallest addon per realm, installs the
pinned package and runs `tsc --noEmit`, so a pin that does not compile fails the
gate. The default is the official `@cybermp/*` set for every realm.
`--types=community` pins the community set instead and refuses a realm the gate
recorded as `blocked` with `types.blocked` rather than substituting another
package. `--types=none` installs no package and leaves `mp` declared as
`unknown`.

## Environment variables

| Variable | Used by | Effect |
| --- | --- | --- |
| `CYBERMP_REDSCRIPT_COMPILER` | `build` | Absolute path to a `redscript-cli` binary; skips the download and the pinned-digest check. |
| `CYBERMP_VERSION` | `download` | Server release tag when neither `--version` / `--latest` nor `server.version` names one. |
| `CYBERMP_DOWNLOAD_BASE` | `download` | Replaces the release download root (mirror or offline cache). |
| `GITHUB_TOKEN` | `add`, `install`, `update` | Authenticates GitHub API calls: private repositories and rate limits. |
| `GITLAB_TOKEN` | `add`, `install`, `update` | Same for GitLab. |
| `GITLAB_HOST` | `add`, `install`, `update` | GitLab host for `gl:` specs (default `gitlab.com`). |
| `NODE_ENV` | `run` | Not read from the parent: `run` sets it to `production` with `--prod`, `development` without. |

## Build stages

1. **State check** — npm dependencies and locked releases are resolved up
   front, so a missing or unverifiable addon fails before anything is written.
2. **Resolution** — local, npm and release addons, ordered by `requires`
   (`addons.order` first, then graph order).
3. **Cleanup** — only the directories recorded in `<workDir>/built.json` are
   removed; a directory the build did not create is never deleted.
4. **Local builds** — each source addon is bundled with esbuild (client `iife`,
   server `cjs`, both `esnext`/`node22` by default) and its browser app is built
   or copied.
5. **Materialization** — every addon's manifest and referenced files are copied
   into `resourcesDir`; a source addon's scripts come from the build.
6. **Redscripts** — the core baseline is resolved and every addon's `.reds` are
   compiled into `final_redscripts`. A flat name space means two addons with the
   same `.reds` file name is an error (`redscripts.collision`, naming both
   addons and both paths), not a silent overwrite.
7. **`server.toml`** — the `resources` array becomes `final_redscripts` (when
   built), then the ordered addons, then `addons.extraResources`. Everything
   outside that array — comments, other keys, line endings — is preserved
   byte-for-byte.

## Programmatic API

The CLI is a thin wrapper; the same functions are exported for scripts:

```ts
import { buildProject, checkProject, loadConfig } from '@cybermp-community/resource-builder';

const config = await loadConfig(process.cwd());
const report = await buildProject(config.root, { filter: 'hud' });
const result = await checkProject(config.root);
if (!result.ok) for (const issue of result.issues) console.error(issue.code, issue.message);
```

`BuilderError` carries the same stable `code` the CLI prints. Resolution,
materialization, the lock file and the redscripts helpers are exported too.

## Development

To run this checkout's CLI instead of the published package:

```bash
pnpm install --frozen-lockfile
pnpm run build
node packages/resource-builder/dist/cli.js init my-project
```

```bash
pnpm --dir packages/resource-builder build
pnpm --dir packages/resource-builder test
```

`prepublishOnly` runs exactly those two steps, building first because the CLI
suite spawns `dist/cli.js`. The repository’s [release script](../../scripts/release.mjs)
keeps both workspace packages on the same version, builds before running the
tests, and publishes the addon package before the builder.

## License

[MIT](./LICENSE)
