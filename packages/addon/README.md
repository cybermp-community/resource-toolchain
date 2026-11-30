<h1 align="center">@cybermp-community/addon</h1>

<p align="center">The CyberMP addon contract, shared validator, and <code>cybermp-addon</code> CLI for checking a package before publishing.</p>

<p align="center"><a href="./README.md">English</a> | <a href="./README.ru.md">Русский</a></p>

## Quick start

The package requires Node.js `>=22.0.0`. Run the published validator against a built addon:

```bash
npx @cybermp-community/addon check . --pack
# with pnpm
pnpm dlx @cybermp-community/addon check . --pack
```

In a project that already depends on it, use the local binary:

```bash
pnpm add -D @cybermp-community/addon
pnpm exec cybermp-addon check . --pack
```

`check` validates the addon against the contract; `--pack` also checks the files the package manager would include. The same exit codes and issue codes are described below.

## The contract

A distributable addon is a package with `resource.toml` at its root. Its
`package.json` identifies the resource and its load-order dependencies under
`cybermp`.

### `package.json`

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

| Field | Purpose | Contract |
|---|---|---|
| `name` | npm metadata | Package name, distinct from `cybermp.resource`. If absent, the reader falls back to the resource name. |
| `version` | npm metadata | Package version, not taken from a release tag. If absent, the reader falls back to `0.0.0`. |
| `files` | npm allowlist | Controls what the tarball ships. Every local file `resource.toml` references must end up in the tarball; `cybermp-addon check --pack` reports missing files (`pack.missing-file`). |
| `cybermp.resource` | yes | Resource name: `[a-z0-9][a-z0-9_-]*`, and not one of the names the toolchain owns (`final_redscripts`, `core`, `mp`, `resources`). The community `hotreload` addon owns `hotreload`. |
| `cybermp.requires` | no | Resource names (not npm names) this addon must load after. Ordering only: it cannot express versions, duplicates are rejected, and reserved names cannot be required. |
| `cybermp.build` | no | Build settings for a local addon: `client` / `server` / `browser` bundles and `define`. Ignored for installed addons. `false` marks the addon as prebuilt, so its files are copied as-is. |

### `resource.toml`

At the package root, next to `package.json`. All paths in it are relative to
the package root and must stay inside it — no absolute paths, no `..`.

| Key | Type | Contract |
|---|---|---|
| `client_script` | string \| string[] | Script the game client loads, in order. Must exist and be a file inside the package. |
| `server_script` | string \| string[] | Script the CyberMP server loads, in order. Must exist and be a file inside the package. |
| `shared_script` | string \| string[] | Script loaded on both sides. The builder rejects it in source addons with `build.shared-unsupported`: it only bundles `client.js` and `server.js`. A prebuilt addon can declare it. |
| `cef_url` | string | The CEF page: either a page inside the package (checked as a file and copied), or an absolute `http(s)://` URL (not checked or copied). |
| `file` | string \| string[] | Glob(s) of everything else the addon ships — assets, `.lua`, `.reds`, `.archive`. Patterns must stay inside the package. A pattern with no file matches produces a warning. |
| `use_game_natives` | boolean | Expose the CyberMP GameNatives API to the addon. |
| `hotreload` | boolean | Reload the resource when its files change during development. |
| `author` | string | Metadata only. |
| `version` | string | Metadata only; `package.json` is authoritative. |

The legacy `files` key is rejected (`manifest.legacy-files`) — the field is
`file`. That is the one top-level key the contract refuses. Other unknown keys are allowed (`additionalProperties: true`). Compiled
`.redscript` / `.redscripts` caches are rejected; ship source files instead.

## `cybermp-addon`

The CLI checks an addon directory as a prebuilt package. Script paths must
already exist, so run it after building a source addon. The builder also uses
the validator and selects source mode when checking an unbuilt source addon.

### `cybermp-addon check [dir] [--pack]`

Validates the addon in `dir` (default: the current directory) and reports
everything that is wrong in one pass:

```console
$ cybermp-addon check addons/hud
error path.missing ./nope.js: `server_script` `./nope.js` does not exist
checked addons/hud: 1 error, 0 warnings
```

Every issue is printed on stderr, one per line, as:

```text
<level> <code> <path>: <message>
```

`<path>` is relative to the addon root; `.` stands for issues about the package
as a whole. The summary is printed on stdout, so stderr stays pure diagnostics.

What is checked: the `cybermp` marker and its resource name, `resource.toml`
(parse, known keys, field types), every script path and `file` glob, empty
resources (a warning), and compiled redscript caches. A `file` glob that sweeps
up directories alongside files is fine — directories are containers, not
shipped files. A glob that matches only directories, or nothing at all,
produces one warning (never one per directory), and `node_modules` matches are
ignored as installation state. With `--pack` it also compares the manifest
against `npm pack --dry-run --json --ignore-scripts`. It supports both the
array report from older npm releases and the package-keyed object from npm 12.
This check creates no archive and does not publish anything.

| Exit code | Meaning |
|---|---|
| `0` | No errors. Warnings are reported but never fail a check. |
| `1` | Validation errors; do not publish in this state. |
| `2` | Usage error: unknown command, unknown option, surplus argument. |

### `cybermp-addon schema`

Prints the absolute path of the JSON Schema for `resource.toml`
(`schema/resource-manifest.json`, written first if the copy is missing).

Point Taplo (or any TOML editor that understands JSON Schema) at it to get
completion and diagnostics inside `resource.toml`. The schema mirrors the
official one — `additionalProperties: true`, `*_script` and `file` accepting a
string or an array of strings — and has no `files` key.

### Before publishing

To make npm stop publishing when validation fails, add this hook to your
prebuilt **addon** package:

```json
{
  "scripts": {
    "prepublishOnly": "cybermp-addon check ."
  }
}
```

This package is tooling rather than an addon — it has no `cybermp` marker and no
`resource.toml` — so its own `prepublishOnly` runs the build and the test suite
instead; the recipe above is what an addon package should use.

## Programmatic API

```ts
import { validateAddon } from '@cybermp-community/addon';

const { ok, issues } = await validateAddon('addons/hud', { pack: true });
for (const issue of issues) console.log(issue.level, issue.code, issue.path, issue.message);
```

`validateAddon` never throws for a bad addon — every failure is an issue with a
stable `code` (for example `package.*`, `manifest.*`, `path.*`, `file.*`,
`addon.empty`, `build.*`, `redscripts.cache-present`, `pack.*`). `ok` is true when no issue is at error
level.

The package also exports the pieces it is built from: `readAddonPackage`,
`parseManifest`, `checkManifestPaths`, `listPackedFiles`, the issue-code
constants, and the related types.

## Development

To run the validator from this checkout instead of the published package:

```bash
pnpm install --frozen-lockfile
pnpm --dir packages/addon build
node packages/addon/dist/cli.js check path/to/addon --pack
```

```bash
pnpm --dir packages/addon build
pnpm --dir packages/addon test
```

`prepublishOnly` runs exactly those two steps: building first, because
`tests/cli.test.ts` spawns the published `dist/cli.js`.

## License

[MIT](./LICENSE)
