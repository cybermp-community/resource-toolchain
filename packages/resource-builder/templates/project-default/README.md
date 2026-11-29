# __PROJECT_NAME__

A CyberMP project scaffolded by `cybermp init`: one project configuration, local
addons under `addons/`, and a `server.toml` the build keeps in sync.

## Getting started

```sh
__PACKAGE_MANAGER__ install
cybermp download   # fetch the CyberMP server binaries
cybermp build      # build the addons and rewrite server.toml
pnpm dev           # start the server against this project
```

`pnpm prod` starts the server with `NODE_ENV=production`; both scripts delegate
to `cybermp run`. (`npm run dev`, `yarn dev` and `bun run dev` work too — the
script names are the same for every package manager.)

## Layout

| Path | What it is |
| --- | --- |
| `cybermp.config.json` | Project settings: where addons live, build state directory, redscripts. |
| `server.toml` | The server configuration. `cybermp build` rewrites `resources`. |
| `addons/gamemode` | The example addon's root: the `cybermp` marker, and nothing else. |
| `addons/gamemode/client` | The client realm package: its own `tsconfig.json`, typecheck and type package. |
| `addons/gamemode/server` | The server realm package, with `@types/node` for the Node bundle. |
| `addons/gamemode/shared` | A plain TypeScript package the other realms import by name. |
| `addons/gamemode/browser` | The CEF page package, built with Vite into `dist/` and copied by the build. |

## Realm packages

A realm (`client`, `server`, `shared`, `browser`) is a workspace package of its
own, so dependencies and type packages stay isolated and the client and server
can share code without a relative path:

```
addons/gamemode/package.json            # the cybermp marker only
addons/gamemode/<realm>/package.json    # name, scripts, dependencies, type package
addons/gamemode/<realm>/tsconfig.json   # extends the builder's tsconfig.base.json
addons/gamemode/<realm>/src/index.ts
```

The realm packages are workspace members (`pnpm-workspace.yaml` for pnpm, the
root `package.json#workspaces` array for npm, yarn and bun). The client and
server depend on the shared package — with `workspace:*` under pnpm and bun, and
with `*` under npm and yarn, which link the member by its version.

`cybermp check` and `cybermp build` reject a source addon that is still a single
package: every realm directory needs a `package.json` with a name. Prebuilt
addons (npm packages, release archives, `"build": false`) are not checked this
way.

The `cybermp` marker is what makes a directory an addon:

```json
"cybermp": {
  "resource": "gamemode",
  "build": {
    "client": { "entry": "client/src/index.ts" },
    "server": { "entry": "server/src/index.ts" }
  }
}
```

Every directory matching `addons/*` is a local addon, so copy the example or
scaffold a new one (`cybermp create addon <name>`) and it is picked up
automatically.

## Browser page

The browser realm is a Vite app rendered from one of four flavors: `html`
(vanilla TypeScript, the default), `react`, `vue` and `svelte`. `cybermp init`
accepts `--browser=<flavor>` to pick one and `--no-browser` to leave the realm
out; without either, the example addon gets the `html` page. When a browser
realm exists, `resource.toml` declares the page and the assets that ship with
it:

```toml
cef_url = "./browser/index.html"
file = ["./browser/**/*"]
```

`cybermp build --no-browser` skips the CEF build while still bundling the client
and server scripts.

## Commands

| Command | What it does |
| --- | --- |
| `pnpm dev` | `cybermp run`: start the server against this project. |
| `pnpm prod` | `cybermp run --prod`: the same, with `NODE_ENV=production`. |
| `pnpm build` | Build every addon, materialize the resources, rewrite `server.toml`. |
| `pnpm check` | Validate the project: addon manifests and the `server.toml` order. |
| `pnpm download` | Fetch the server binaries into `.cybermp/mp`. |
| `pnpm lint` | Run Biome over the project. |
| `pnpm typecheck` | Typecheck every realm package recursively, in the manager's own form. |
| `cybermp create addon <name>` | Scaffold another local addon. |

The type packages each realm's `mp` global comes from are pinned by
`cybermp init`: the official `@cybermp/*` packages by default. Pass
`--types=community` to pin the community set instead (it refuses a realm the
typecheck gate has blocked until that package compiles), and bump the pins
together with the CLI so the whole project compiles against one API version.

`biome.json` ignores the generated and runtime directories (`resources`,
`.cybermp`, `dist`, `logs`, `crashdumps`, `cache`, `mp`) explicitly. Biome
cannot read `cybermp.config.json`, so a project that sets a custom
`resourcesDir` must add it to `files.includes` itself.
