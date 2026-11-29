# @cybermp-community/resource-builder

The project side of the [CyberMP resource toolchain](../../README.md): project
configuration, addon resolution from npm / GitHub / GitLab / URLs / local
paths, esbuild bundling, `server.toml` maintenance, redscript compilation,
server binaries and the `cybermp` CLI.

Requires Node.js 22.13 or newer (the engine floor of the interactive prompt
dependency, `@inquirer/prompts`).

```bash
npx @cybermp-community/resource-builder init my-project   # no install needed
pnpm add -D @cybermp-community/resource-builder           # or pin it in a project
pnpm exec cybermp --help
```

An addon author does not need this package: the contract and the validator
live in [`@cybermp-community/addon`](../addon).

## Quick start

```bash
pnpm exec cybermp init my-project     # render the project template
cd my-project
pnpm exec cybermp create addon hud    # scaffold addons/hud
pnpm exec cybermp download            # server binaries into .cybermp/mp
pnpm exec cybermp build               # bundles, resources, server.toml
pnpm exec cybermp run                 # start the server
```

## Project layout

| Path | What it is |
| --- | --- |
| `cybermp.config.json` | Optional project configuration. Every key has a default. |
| `cybermp.lock.json` | Committed record of addons that did not come from npm (releases and local paths), with their sha256. |
| `server.toml` | The server configuration. **Always** at the project root (the server reads it from its working directory and has no path flag); the build rewrites its `resources` array and nothing else. |
| `resources/` | `resourcesDir` — what the server gets as `-rdir`. The build writes addon directories there and tracks which ones it owns in `built.json`. |
| `.cybermp/` | `workDir` — build state: compiler cache, unpacked release addons, `built.json` (which directories the build owns), `.addons.json` (what was built) and `pack/` (packages produced by `cybermp pack`). Deleting it between builds is safe; the build recreates it, except that it then no longer remembers which directories in `resourcesDir` it owns. |
| `addons/` | Local source addons, matched by `addons.local`. |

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
| `redscripts.compilerVersion` | string | `"0.5.31"` | Pinned `redscript-cli` version. `0.5.31` is the version that can read the shipped core baseline; `1.0.x` cannot. |
| `redscripts.platform` | `"win" \| "linux"` | — | Platform whose compiler and core baseline are used. Resolved as this field, then `server.platforms[0]`, then the host platform. |
| `redscripts.baseline` | string | `"core"` | `core` uses the downloaded core `final.redscripts`; `none` compiles with the core sources (needs `CYBERMP_REDSCRIPT_COMPILER`, because the pinned compiler requires `-b`); any other value is a path to a baseline file. |
| `redscripts.output` | string | `"final_redscripts"` | Resource name of the compiled scripts: one lowercase path segment, never a name the project already uses. |
| `server.platforms` | `("win" \| "linux")[]` | host platform | Server builds to keep downloaded. `download` installs all of them unless `--platform` is given. |
| `server.version` | string | latest release | Pinned server release tag. |

Precedence: CLI flags, then `cybermp.config.json`, then the `cybermp` field of
an addon's `package.json`, then the defaults.

## Commands

```
cybermp init [dir] [--template=<name>] [--types=<community|official>] [--pm=<pm>]
                    [--no-install] [--no-lint] [--force]
cybermp create addon <name> [dir] [--realms=<client,server,shared,browser>] [--shared]
                    [--types=<community|official>] [--no-install] [--pm=<pm>]
cybermp build [dir] [--filter=<resource>] [--no-browser] [--no-redscripts]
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

`<dir>` is the project directory and defaults to the current directory.

| Command | What it does |
| --- | --- |
| `init` | Renders a project template (default `project-default`) into an empty directory, pins the type packages, runs `<pm> install` and prints the next steps. `--force` allows a non-empty directory; `--no-lint` leaves biome out; `--no-install` skips the install. |
| `create addon` | Scaffolds `addons/<name>` inside an existing project: package marker, `resource.toml`, one realm per `--realms` entry (`client,server` by default, `--shared` adds `shared`), each realm's `tsconfig.json` and type packages. Appends the addon to `addons.local`. |
| `build` | Resolves the project, builds local addons with esbuild, materializes every addon into `resourcesDir`, compiles `final_redscripts`, rewrites `server.toml` and writes `<workDir>/.addons.json`. |
| `check` | Validates without writing: every addon against the contract, and `server.toml`'s `resources` array against the order a build would write. Never resolves or downloads a compiler. |
| `add` | Installs one addon from `@scope/pkg[@range]`, `gh:owner/repo[@tag]`, `gl:group/repo[@tag]`, an `https://` archive URL or a local path; validates it and registers it in `addons.order`. A failed validation rolls the install back. |
| `remove` | Removes an npm dependency, a lock entry, or a local addon registered in `addons.local` (deleting its directory once no remaining glob matches it), and its `addons.order` entry. Accepts a resource name or an npm package name. |
| `list` | One row per installed addon: name, version, source, order position. |
| `install` | Runs the package manager's install and restores every release addon recorded in `cybermp.lock.json` (verifying its sha256). |
| `update` | Re-resolves releases to the latest tag (a pinned tag stays pinned unless `--to` is given) and recomputes the hash of local path addons. |
| `download` | Downloads the CyberMP server builds for `server.platforms` (or `--platform`) into `<workDir>/mp/<platform>`. `--version` and `--latest` are mutually exclusive. |
| `run` | Starts `<workDir>/mp/<platform>/cybermp-server -run -rdir=<resourcesDir>` with the project as its working directory; `--prod` sets `NODE_ENV=production`, otherwise `development`. A non-zero server exit becomes the CLI's exit code. |
| `pack` | Builds one local source addon into a publishable prebuilt package under `<workDir>/pack/<name>`: every `file` path, the client/server bundles, the browser page, and a distribution `package.json` (`cybermp.build: false`, a `files` list of everything produced) validated as prebuilt. See [Publishing an addon](#publishing-an-addon). |

Notes on the build flags:

- `--filter=<resource>` builds only the addon with that resource name. The
  other addons stay in `server.toml`; only the selected one is rebuilt. A value
  that names no resolved addon is `build.unknown-filter`, not a build that
  quietly does nothing; a name that *is* resolved but sits in `addons.disabled`
  is refused with the same code and a message that says the addon is disabled,
  so a typo and a deliberate exclusion do not read alike.
- `--no-browser` skips the CEF build of local addons. A `browser/` directory a
  previous build produced is kept, so the manifest and a local `cef_url` still
  point at a UI instead of a missing directory.
- `--no-redscripts` skips the redscripts stage entirely: no compile, and
  `final_redscripts` is left out of `server.toml`. `check --no-redscripts`
  accepts a `resources` list without it.

Watch mode is not available in this release: `build --watch` is a usage error
(exit `2`) that says so, rather than building once and exiting as if it were
watching.

Values shared by several commands: `--pm` is one of `pnpm`, `npm`, `yarn` or
`bun` (default: detected from the project's `packageManager` field or lockfile;
when nothing is detected, `init` falls back to `pnpm` and the other commands to
`npm`); `--types` is `community` or `official` (`none` for `create addon` only;
default: the mixed set described under [Types](#types)); `--realms` is a
comma-separated subset of `client`, `server`, `shared`, `browser`. `add` positions
the addon in `addons.order` with `--first`, `--before=<name>` or
`--after=<name>`.

## Exit codes and output

| Exit code | Meaning |
| --- | --- |
| `0` | Success. For `check`, no errors (warnings do not fail it). |
| `1` | Validation or build failure, or an internal error the CLI reports as `cybermp: <message>` on stderr. |
| `2` | Usage error: unknown command or option, a flag the command does not take, a bad flag value. The usage block is printed. |

Output contract, because CI reads it:

- `build` prints one line on stdout (`built N resources: ...`) and nothing else.
- `check` prints every issue on **stderr** as `<level> <code> <path>: <message>`
  and its one-line summary on **stdout** (`checked <dir>: N errors, M warnings`),
  so stderr stays pure diagnostics.
- Failures are `BuilderError`s: the message is `<code>: <human message>` and the
  code is stable and machine-readable, shaped `area.reason` (`config.parse`,
  `path.missing`, `manifest.legacy-files`, `compiler.integrity`, `server.download`,
  …). Codes never change meaning between releases; messages may be reworded.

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
pnpm exec cybermp pack hud              # -> .cybermp/pack/hud
npm publish .cybermp/pack/hud           # or: pnpm publish <dir>
```

The package is assembled in `<workDir>/pack/.staging/<name>` and moved to
`<workDir>/pack/<name>` only after it passes validation:

1. `resource.toml` is copied verbatim and every `file` glob match is copied with
   its relative path (`.reds` sources and data assets included). For a source
   addon the `browser/` subtree is not copied — the build supplies it.
2. `<pm run build>`-equivalent local build: `client.js` and `server.js` are
   bundled with esbuild and the browser page is built or copied, exactly as
   `cybermp build` does it.
3. A distribution `package.json` is written: the addon root's name, version and
   description (omitted when absent), `type: "module"`, no `private`, no
   `scripts` and no dependencies, the `cybermp` marker with `build: false` and
   `requires` when the addon has any, and `files` — every produced path — so npm
   cannot drop a file the manifest references.
4. The tree is validated with the same prebuilt pass an installing project
   runs, plus a builder-side check that every manifest-referenced path is in
   `files` and exists. A failure removes staging and leaves no output.

Nothing outside `pack/` is written: `resources/`, `server.toml`,
`cybermp.lock.json` and the build record are untouched.

| Flag | Effect |
| --- | --- |
| `--out=<dir>` | Write the package directory there instead of `<workDir>/pack/<name>`. An existing directory is replaced only when it holds a `package.json`, so a typo cannot delete an unrelated tree. |
| `--name=<package>` | npm name of the packed package (default: the addon root's own name). |
| `--dry-run` | Print the file list and the distribution `package.json`, write nothing. |
| `--tarball` | Run the project's package manager's `pack` in the destination and print the tarball it wrote. |

Only a source addon can be packed (`pack.not-source` otherwise); an addon name
that matches nothing is `pack.unknown-addon`. The packed package is published
like any npm package and resolved by `cybermp add <package>` on the other side.

## The lock file

`cybermp.lock.json` is committed and covers everything npm's lockfile cannot:
release archives and local paths. npm addons are never recorded here — their
lockfile is the package manager's.

```json
{
  "version": 1,
  "addons": {
    "hud": {
      "source": "release",
      "resolved": "1.2.0",
      "integrity": "sha256-…",
      "url": "https://github.com/acme/cybermp-hud/releases/download/v1.2.0/cybermp-hud.zip",
      "tag": "v1.2.0",
      "pinned": true
    },
    "economy": {
      "source": "path",
      "resolved": "0.3.0",
      "path": "addons/economy"
    }
  }
}
```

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
recorded as `blocked` with `types.blocked` rather than substituting — today
`client`, because `@cybermp-community/client-types` 2.6.1 ships `.ts` sources
that fail typecheck (`TS2578` in `dist/precomputed/voice-chat.ts`, which
`skipLibCheck` cannot suppress). `--types=none` installs no package and leaves
`mp` declared as `unknown`.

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

```bash
pnpm --dir packages/resource-builder build   # tsdown → dist/ (the CLI tests run dist/cli.js)
pnpm --dir packages/resource-builder test    # vitest
```

`prepublishOnly` runs exactly those two steps, building first because the CLI
suite spawns the published `dist/cli.js`.

## License

MIT
