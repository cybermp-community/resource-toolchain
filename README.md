<h1 align="center">CyberMP resource toolchain</h1>

<p align="center">Scaffold, build, and validate CyberMP resources with a shared addon contract.</p>

<p align="center"><a href="./README.md">English</a> | <a href="./README.ru.md">Русский</a></p>

## Highlights

- Scaffold a project or an addon with separate TypeScript packages for each runtime.
- Bring local addons, npm packages, and release archives into the same build.
- Validate the files an addon ships with `cybermp-addon`, or package a local source addon with `cybermp pack`.

## Architecture

```text
┌───────────────────┐     ┌───────────────────┐     ┌───────────────────┐
│ Source / prebuilt │────▶│ cybermp build     │────▶│ resources/        │
│ addons            │     │ resolve and order │     │ server.toml       │
└───────────────────┘     └───────────────────┘     └───────────────────┘
```

The builder bundles local source addons, copies prebuilt addons, and collects `.reds` sources for the redscript stage. It updates the `resources` array in `server.toml` with the resulting load order. See [design notes](./docs/design.md).

## Quick Install

From the root of this checkout, use `pnpm@12.15.0` and Node.js matching `>=22.13.0 <23 || >=23.5.0` (the workspace and builder requirement). The standalone addon package declares `>=22.0.0`.

```bash
pnpm install --frozen-lockfile
pnpm run build
```

## Quick Start

From the same checkout, use the built CLI to scaffold a project and a local addon without installing generated-project dependencies:

```bash
project_dir=$(mktemp -d)/night-city
node packages/resource-builder/dist/cli.js init "$project_dir" --pm=pnpm --no-install --yes
node packages/resource-builder/dist/cli.js create addon hud "$project_dir" --shared --no-install --yes
```

The project contains `server.toml`, `cybermp.config.json`, and the `addons/gamemode` example. The new `addons/hud` contains `resource.toml` and `client`, `server`, and `shared` workspace packages. This walkthrough stops at scaffolding; it does not build the project or download or start a server.

## Commands

| Command | What it does |
|---|---|
| `cybermp init [dir]` | Render the project template. Choose a CEF browser flavor with `--browser=<html\|react\|vue\|svelte>`, or omit it with `--no-browser`. |
| `cybermp create addon <name> [dir]` | Create an addon with `client` and `server` by default. Select realms with `--realms`, add `shared` with `--shared`, or add a browser package with `--browser`. |
| `cybermp add <spec> [dir]` | Add an npm package, `gh:` or `gl:` release, archive URL, or local path. Use `--asset` to select a release asset or `--copy` to snapshot a local path. |
| `cybermp list`, `cybermp install`, `cybermp update`, `cybermp remove` | List, restore, update, or remove addons. |
| `cybermp build [dir]`, `cybermp check [dir]` | Build resources and update `server.toml`, or validate without building. Use the same `--no-redscripts` setting for both. |
| `cybermp download [dir]`, `cybermp run [dir]` | Download server binaries or start the downloaded server. The template's `dev` and `prod` scripts run `cybermp run` and `cybermp run --prod`. |
| `cybermp pack <name> [dir]` | Stage and validate a prebuilt addon under `<workDir>/pack/<name>` by default. Use `--out` to change the directory and `--name` to change the package name. Use `--tarball` to produce the verified archive for publication. `--dry-run` previews the package without writing it, but still runs the browser build if present. |
| `cybermp-addon check [dir] [--pack]` | Validate an addon; `--pack` also checks the files that `npm pack` would include. |
| `cybermp-addon schema` | Print the path to the JSON Schema for `resource.toml`. |

`init` and `create addon` install dependencies unless given `--no-install`. Use `--yes` to accept defaults or `--no-input` to disable prompts.

## Addon contract

- An addon root contains `package.json` with a `cybermp` marker and a `resource.toml`. `cybermp.resource` is separate from the npm package name: it matches `^[a-z0-9][a-z0-9_-]*$` and cannot be `final_redscripts`, `hotreload`, `core`, `mp`, or `resources`.
- `cybermp.requires` lists resource names, not package names or version constraints. It controls load order.
- File paths in `resource.toml` must stay inside the addon; `cef_url` can also be an HTTP(S) URL. Use `file`, not `files`, in the manifest. Do not ship compiled `.redscript` or `.redscripts` caches.
- A local source addon has a workspace package per included realm: `client`, `server`, `shared`, or `browser`. Each has its own TypeScript configuration; client and server can import the `shared` package by name. `check` and `build` reject the legacy single-package source layout (`layout.legacy`); prebuilt addons are exempt.
- `cybermp pack` stages built outputs and manifest assets with `cybermp.build: false` and a `files` list in `package.json`. The staged directory is not checked against the package manager's inclusion rules. Publish the verified archive produced by `--tarball`, not the directory.

## Documentation

| Task | Reference |
|---|---|
| Configure a project, manage addons, or migrate a source addon | [Builder reference](./packages/resource-builder/README.md) |
| Author and validate an addon | [Addon contract and schemas](./packages/addon/README.md) |
| Understand the build, lockfile, and redscript stage | [Design notes](./docs/design.md) |

## Development

The pnpm workspace contains [`@cybermp-community/addon`](./packages/addon) (`cybermp-addon`) and [`@cybermp-community/resource-builder`](./packages/resource-builder) (`cybermp`). The builder depends on the addon package via `workspace:^`.

Run `pnpm run build` before `pnpm run test`: the CLI tests spawn the built `dist/cli.js` files. [CI](./.github/workflows/ci.yml) also runs the type-package gate and verifies compiler pins.

[The release script](./scripts/release.mjs) versions both packages together, builds and tests before publishing, and publishes the addon before the builder. The [release workflow](./.github/workflows/release.yml) is manually dispatched.

## License

[MIT](./LICENSE)
