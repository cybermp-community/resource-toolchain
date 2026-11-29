# CyberMP resource toolchain

The community build toolchain for CyberMP resources: one contract for addons,
one command to go from an empty directory to a running server, and one
validator shared by addon authors and the build.

Two packages, both MIT and public on npm:

| Package | CLI | Role |
| --- | --- | --- |
| [`@cybermp-community/addon`](packages/addon) | `cybermp-addon` | The addon contract: `resource.toml` types, the `cybermp` package marker, the validator, and the `check`/`schema` commands an addon author runs before publishing. |
| [`@cybermp-community/resource-builder`](packages/resource-builder) | `cybermp` | The project side: scaffolding, addon resolution from npm / GitHub / GitLab / URLs / paths, esbuild bundling, `server.toml`, redscript compilation, server binaries, and `run`. |

Requirements: Node.js 22 or newer. (This repository pins `pnpm@12.15.0` for
its own workspace; a project scaffolded by `cybermp init` can use pnpm, npm,
yarn or bun.)

## The addon contract

An addon is an ordinary npm package that ships a `resource.toml` at its root
and says in `package.json` which resource it materializes as. There is no
separate registry: npm carries the bytes and the version, and the `cybermp`
marker carries the resource name and the load order.

```json
{
  "name": "@acme/cybermp-hud",
  "version": "1.2.0",
  "files": ["resource.toml", "client.js", "browser"],
  "cybermp": {
    "resource": "hud",
    "requires": ["economy"]
  }
}
```

```toml
# resource.toml, next to package.json
client_script = "./client.js"
file = ["./browser/**"]
```

Rules the validator enforces:

- `cybermp.resource` is the resource name: `[a-z0-9][a-z0-9_-]*`, and not one
  of the names the toolchain owns (`final_redscripts`, `hotreload`, `core`,
  `mp`, `resources`). The npm package name is unrelated.
- `cybermp.requires` lists resource names, not package names. It is ordering
  only; it cannot express versions.
- Every path in `resource.toml` is relative to the package root and stays
  inside it — a `..` segment or an absolute path is an error.
- Every file the manifest references must end up in the tarball. `files` in
  `package.json` is what ships; `cybermp-addon check --pack` compares the two.
- A compiled `.redscript` / `.redscripts` cache in the package is an error:
  scripts are rebuilt from source.
- The legacy `files` key in `resource.toml` is rejected; the key is `file`.

Check an addon before publishing — the same validator the build runs:

```console
$ cybermp-addon check .
checked .: 0 errors, 1 warning
```

`check` exits `1` on errors and prints everything that is wrong in one pass.
Wire it into `prepublishOnly`:

```json
{
  "scripts": {
    "prepublishOnly": "cybermp-addon check ."
  }
}
```

`cybermp-addon schema` prints the path of the `resource.toml` JSON Schema, for
completion and diagnostics in Taplo or any schema-aware TOML editor.

### Publishing a local addon

An addon authored inside a project is a source workspace: realm packages and
TypeScript, which npm cannot hand to another project as an addon. `cybermp pack`
builds one into a prebuilt package — the client/server bundles, the browser
page, every file `resource.toml` references, and a distribution `package.json`
with `cybermp.build: false` and a `files` list covering all of it — and
validates the result the same way an installing project would:

```console
$ pnpm exec cybermp pack hud
packed hud into .cybermp/pack/hud
$ npm publish .cybermp/pack/hud
```

`--out=<dir>` writes the package elsewhere, `--name=<package>` renames it,
`--dry-run` prints the `package.json` and file list without writing, and
`--tarball` runs the project's package manager's `pack` in the destination.
The project's `resources/`, `server.toml` and lock file are never touched.

## Quick start

```bash
# 1. scaffold a project from the template shipped with the builder
pnpm add -D @cybermp-community/resource-builder
pnpm exec cybermp init night-city
cd night-city

# 2. add a local addon (client + server realms by default)
pnpm exec cybermp create addon hud --realms=client,server,browser

# 3. install an addon from elsewhere: npm, a GitHub/GitLab release,
#    an archive URL, or a path
pnpm exec cybermp add @acme/cybermp-economy@1.2.0
pnpm exec cybermp add gh:acme/cybermp-hud@v1.2.0 --asset=cybermp-hud.zip
pnpm exec cybermp add https://example.com/addons/teleport.zip
pnpm exec cybermp add ./shared-addon --copy

# 4. build the project, then start it
pnpm exec cybermp download   # server binaries into .cybermp/mp
pnpm exec cybermp build      # bundles, resources, server.toml
pnpm exec cybermp check      # validate without writing anything
pnpm exec cybermp run        # start the server against this project
```

`init` renders the `project-default` template (a pnpm workspace with one
`gamemode` addon that has client, server, shared and Vue browser parts), pins
the type packages and runs `<pm> install`; pass `--no-install` to skip that,
`--pm=npm|yarn|bun` to pick another manager, `--types=official` to pin the
vendor type packages, or `--no-lint` to leave biome out. `create addon` is
additive: it scaffolds `addons/<name>`, appends it to `addons.local` in
`cybermp.config.json` and installs.

The scaffold itself needs nothing installed:
`npx @cybermp-community/resource-builder init night-city` (or `pnpm dlx` /
`bunx` with the same package) renders the same project. The template then pins
the builder in its own `devDependencies`, so the project runs the version it was
scaffolded with instead of whatever `latest` happens to be at build time.

`add` accepts `@scope/pkg`, `@scope/pkg@1.2.0`, `gh:owner/repo@v1.2.0`,
`gl:group/repo@v1.2.0`, an `https://` archive URL, or a local path. It
validates the addon and rolls the install back if validation fails; release
installs are recorded with their sha256 in `cybermp.lock.json`, which is
committed. `--copy` snapshots a local path into `./addons/<resource>` instead
of registering it in place.

## Configuration

`cybermp.config.json` in the project root is optional; every field has a
default. The default template ships one that only names where local addons
live:

```json
{
  "$schema": "./node_modules/@cybermp-community/resource-builder/schema/config.json",
  "addons": { "local": ["addons/*"] }
}
```

The full reference — every key, its default, the lock file, exit codes and the
environment variables — is in
[`packages/resource-builder/README.md`](packages/resource-builder/README.md).

## Types

Each realm's `mp` global comes from a type package. `init` and `create addon`
pin the official `@cybermp/*` packages for every realm by default, taking the
versions from `packages/resource-builder/templates/types.json` — the table the
typecheck gate (`scripts/types-smoke.mjs`) verifies by building a minimal addon
per realm, installing each pinned package and running `tsc --noEmit`; a pin that
disagrees with the table fails the gate.

- `--types=official` is the default: the vendor `@cybermp/*` packages.
- `--types=community` pins the community set instead. It *refuses* a realm the
  gate recorded as blocked (`types.blocked`) rather than silently substituting —
  asking for a set means asking for that set. Today that is the client realm:
  `@cybermp-community/client-types` 2.6.1 ships `.ts` sources, so `skipLibCheck`
  cannot hide `TS2578` in `dist/precomputed/voice-chat.ts`.
- `--types=none` (`create addon` only) installs no type package at all and
  declares `mp` as `unknown`; the scaffold still typechecks.

The two sets are independent release lines: version numbers do not correspond.
Both commands pin the exact version from `templates/types.json` as a caret range
(`^2.7.1`); the CLI never resolves a registry `latest`.

## Migrating from `typescript-template`

The `typescript-template` repository is archived. Nothing in it is lost: the
same project layout ships as the `project-default` template inside
`@cybermp-community/resource-builder`, and `cybermp init` is the supported way
to create a project. To move an existing project, keep its addons and its
`server.toml`, add a `cybermp.config.json` with `"addons": { "local":
["addons/*"] }`, install the builder and run `cybermp build`; `cybermp check`
reports any addon the contract rejects.

## This repository

```text
packages/
  addon/             # @cybermp-community/addon — contract, validator, cybermp-addon
  resource-builder/  # @cybermp-community/resource-builder — build API, cybermp, templates/
scripts/
  types-smoke.mjs    # the type-package gate: verifies templates/types.json against a real tsc run
  release.mjs        # lockstep release of both packages
.github/workflows/   # ci.yml (matrix + compiler pin), redscript.yml, release.yml
docs/design.md       # design notes: contract, sources, pipeline, supply chain
```

```bash
pnpm install
pnpm -r build              # tsdown, both packages
pnpm -r test               # vitest, both packages (needs the build first)
node scripts/types-smoke.mjs   # type-package gate; talks to the npm registry
```

Development notes that cost time to rediscover: `dist/` is not committed and
both CLI suites spawn `dist/cli.js`, so build before testing; the type gate
fails with exit `1` when the registry is unreachable, and `--offline` is the
only way to skip its registry checks; `pnpm -r test` runs the addon package
first because the builder imports it.

## Releasing

Both packages move together: `@cybermp-community/resource-builder` depends on
`@cybermp-community/addon` through `workspace:`, so one release publishes
`addon` first, waits for the registry to serve it, then publishes
`resource-builder`, and only then tags `v<version>`:

```bash
node scripts/release.mjs 0.1.0 --dry-run        # every check, nothing written
node scripts/release.mjs 0.1.0                   # bump, publish, commit, tag
node scripts/release.mjs 0.1.0 --push            # ... and push commit + tag
node scripts/release.mjs 0.1.0 --no-publish      # bump, commit, tag; no registry
```

`--no-publish` exists for a release that is recorded before the packages are on
a registry: it runs the same preflight, build and test, writes the lockstep
bump, commits and tags, but uploads nothing and needs no token. Running the same
version later with `--resume` publishes both packages and keeps the tag that
already points at HEAD.

The script refuses to start on a dirty tree, a detached HEAD, a version that is
not new, or a version the registry already serves; it runs the full build and
test suite before the first upload; and a package that fails never gets
published behind the other. If the builder publish fails after the addon is
already out, nothing is tagged and `--resume` finishes the release once the
cause is fixed. In CI the same script runs from the `release` workflow
(`workflow_dispatch` with a version input).

CI runs `pnpm -r build`, `pnpm -r test` and the type gate on Node 22 and 26 —
the floor of `engines` and the current LTS — on Ubuntu and Windows, and a
`compiler pin` job that downloads every pinned compiler asset and compares it
with the digest in `packages/resource-builder/src/redscripts/compilers.ts`, so a
pin that does not match the published bytes fails the build instead of the
user's.

The Linux compiler itself comes from the `redscript-cli` workflow
(`.github/workflows/redscript.yml`): it builds `redscript-cli` from the upstream
tag, prints the sha256 to the job summary and publishes it to a
`redscript-v<version>` release in this repository. Upstream publishes only a
Windows binary, so that release is the source for Linux; publishing a new build
means updating the pin in the same change.
