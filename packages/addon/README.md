# @cybermp-community/addon

The addon contract for CyberMP: the `resource.toml` types, the `cybermp`
package marker, the validator the whole toolchain shares, and the
`cybermp-addon` CLI an addon author runs before publishing.

## Install

```bash
pnpm add -D @cybermp-community/addon
```

## The contract

An addon is an npm package that ships a `resource.toml` at its root and
declares in its `package.json` which resource it materializes as. There is no
separate registry: npm carries the bytes and the version, and the `cybermp`
marker carries the name and the load order.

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

| Field | Required | Contract |
|---|---|---|
| `name` | yes | npm package name. It is not the resource name — that is `cybermp.resource`. |
| `version` | yes | npm version. The toolchain reads it from here, never from a release tag. |
| `files` | yes | What the tarball ships. Every path `resource.toml` references must end up in the tarball; `cybermp-addon check --pack` reports the ones that do not (`pack.missing-file`). |
| `cybermp.resource` | yes | Resource name: `[a-z0-9][a-z0-9_-]*`, and not one of the names the toolchain owns (`final_redscripts`, `hotreload`, `core`, `mp`, `resources`). |
| `cybermp.requires` | no | Resource names (not npm names) this addon must load after. Ordering only: it cannot express versions, duplicates are rejected, and reserved names cannot be required. |
| `cybermp.build` | no | Build settings for a local addon: `client` / `server` / `browser` bundles and `define`. Ignored for installed addons. `false` marks the addon as prebuilt, so its files are copied as-is. |

### `resource.toml`

At the package root, next to `package.json`. All paths in it are relative to
the package root and must stay inside it — no absolute paths, no `..`.

| Key | Type | Contract |
|---|---|---|
| `client_script` | string \| string[] | Script the game client loads, in order. Must exist and be a file inside the package. |
| `server_script` | string \| string[] | Script the CyberMP server loads, in order. Must exist and be a file inside the package. |
| `shared_script` | string \| string[] | Script loaded on both sides. Part of the official schema even though the guide omits it. Only a prebuilt addon (`cybermp.build: false`, or an installed one) may declare it: a source addon's build produces `client.js` and `server.js` only, so it is rejected with `build.shared-unsupported`. |
| `cef_url` | string | The CEF page: either a page inside the package (checked as a file and copied), or an absolute `http(s)://` URL (not checked, not copied; the server serves it, and watch mode can point it at a dev server). |
| `file` | string \| string[] | Glob(s) of everything else the addon ships — assets, `.lua`, `.reds`, `.archive`. Every pattern must match at least one file and may not leave the package. |
| `use_game_natives` | boolean | Expose the CyberMP GameNatives API to the addon. |
| `hotreload` | boolean | Reload the resource when its files change during development. |
| `author` | string | Metadata only. |
| `version` | string | Metadata only; `package.json` is authoritative. |

The legacy `files` key is rejected (`manifest.legacy-files`) — the field is
`file`. That is the one top-level key the contract refuses. Every other unknown
key is allowed on purpose: the schema (like the official CyberMP one) declares
`additionalProperties: true`, so an addon may carry metadata a newer toolchain
introduced and an older validator still accepts it. The legacy alias is refused
rather than ignored because a manifest that spells the field both ways has two
answers about what ships. Compiled `.redscript` / `.redscripts` caches are
rejected too: they are rebuilt from source on install.

## `cybermp-addon`

The CLI validates an addon directory and nothing else; the builder runs the
same validator when it adds or builds an addon, so a clean `check` is exactly
what the build expects.

### `cybermp-addon check [dir]`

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
against the file list `npm pack` reports — the check that catches a file the
manifest references but `files` forgets to ship.

| Exit code | Meaning |
|---|---|
| `0` | No errors. Warnings are reported but never fail a check. |
| `1` | Validation errors; do not publish in this state. |
| `2` | Usage error: unknown command, unknown option, surplus argument. |

### `cybermp-addon schema`

Prints the absolute path of the JSON Schema for `resource.toml`
(`schema/resource-manifest.json`, written first if the copy is missing):

```console
$ cybermp-addon schema
/opt/homebrew/lib/node_modules/@cybermp-community/addon/schema/resource-manifest.json
```

Point Taplo (or any TOML editor that understands JSON Schema) at it to get
completion and diagnostics inside `resource.toml`. The schema mirrors the
official one — `additionalProperties: true`, `*_script` and `file` accepting a
string or an array of strings — and has no `files` key.

### Before publishing

`check` belongs in `prepublishOnly` of an **addon** package, so a broken addon
never reaches the registry:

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
stable `code` (`package.*`, `manifest.*`, `path.*`, `file.*`,
`redscripts.cache-present`, `pack.*`). `ok` is true when no issue is at error
level.

The package also exports the pieces it is built from: `readAddonPackage`,
`parseManifest`, `checkManifestPaths`, `listPackedFiles`, the issue-code
constants, and the related types.

## Development

```bash
pnpm --dir packages/addon build   # tsdown → dist/ (the CLI tests run dist/cli.js)
pnpm --dir packages/addon test    # vitest
```

`prepublishOnly` runs exactly those two steps: building first, because
`tests/cli.test.ts` spawns the published `dist/cli.js`.

## License

MIT
