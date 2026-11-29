# __PROJECT_NAME__

A CyberMP project scaffolded by `cybermp init`: one project configuration, local
addons under `addons/` as realm packages, and a `server.toml` the build keeps in
sync. Requires Node.js 22.13 or newer.

## Getting started

```sh
__PACKAGE_MANAGER__ install
__PACKAGE_MANAGER__ run download   # fetch the CyberMP server binaries
__PACKAGE_MANAGER__ run build      # build the addons and rewrite server.toml
__PACKAGE_MANAGER__ run dev        # start the server against this project
```

`__PACKAGE_MANAGER__ run prod` starts the server with `NODE_ENV=production`;
both scripts delegate to `cybermp run`. The script names are identical for
every package manager — `npm run dev`, `yarn dev` and `bun run dev` are the
same commands.

## Layout

| Path | What it is |
| --- | --- |
| `cybermp.config.json` | Project settings: where addons live, build state directory, redscripts. |
| `server.toml` | The server configuration. `cybermp build` rewrites `resources`; the `[core]` and `[core.overrides]` blocks are shipped in full. |
| `addons/gamemode` | The example addon's root: the `cybermp` marker plus a description — no scripts, no dependencies. |
| `addons/gamemode/client` | The client realm package: its own `tsconfig.json`, typecheck and type package. |
| `addons/gamemode/server` | The server realm package, with `@types/node` for the Node bundle. |
| `addons/gamemode/shared` | A plain TypeScript package the other realms import by name. |
| `addons/gamemode/browser` | The CEF page package, built with Vite into `dist/` and copied by the build. |

## Realm packages

A realm (`client`, `server`, `shared`, `browser`) is a workspace package of its
own, so dependencies and type packages stay isolated and the client and server
can share code without a relative path:

```
addons/gamemode/package.json            # the cybermp marker and a description
addons/gamemode/<realm>/package.json    # name, scripts, dependencies, type package
addons/gamemode/<realm>/tsconfig.json   # extends the builder's tsconfig.base.json
addons/gamemode/<realm>/src/index.ts
```

The realm packages are workspace members (`pnpm-workspace.yaml` for pnpm, the
root `package.json#workspaces` array for npm, yarn and bun). The client and
server depend on the shared package — with `workspace:*` under pnpm and bun, and
with `*` under npm and yarn, which link the member by its version.

`cybermp check` and `cybermp build` reject a source addon that is still a single
package with `layout.legacy`: every realm directory needs a `package.json` with
a name, a declared client/server entry must stay inside its realm, and
`shared/package.json` must point `main` and `types` at its `.ts` entry. To move
an older addon over, recreate it with `cybermp create addon <name>` and copy the
sources into the generated realm packages. Prebuilt addons (npm packages,
release archives, `"build": false`) are not checked this way.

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
out; `cybermp create addon <name> --browser=<flavor>` picks it for a new addon
too. Without either, the example addon gets the `html` page. When a browser
realm exists, `resource.toml` declares the page and the assets that ship with
it:

```toml
cef_url = "./browser/index.html"
file = ["./browser/**/*", "./assets/**/*.reds"]
```

The example also ships a REDscript file, `assets/reds/TestReds.reds`. `cybermp
build` collects every `.reds` matched by `file` and compiles it into
`final_redscripts`; the client waits for `mp.game.onGameLoaded`, calls
`mp.game.TestReds.Hello()` and sends the result to the page through
`mp.events.emitCef('gamemode:sendToCef', …)`. Every browser flavor subscribes to
that event and renders the text.

`cybermp build --no-browser` skips the CEF build while still bundling the client
and server scripts.

## Commands

| Command | What it does |
| --- | --- |
| `__PACKAGE_MANAGER__ run dev` | `cybermp run`: start the server against this project. |
| `__PACKAGE_MANAGER__ run prod` | `cybermp run --prod`: the same, with `NODE_ENV=production`. |
| `__PACKAGE_MANAGER__ run build` | Build every addon, materialize the resources, rewrite `server.toml`. |
| `__PACKAGE_MANAGER__ run check` | Validate the project: addon manifests and the `server.toml` order. |
| `__PACKAGE_MANAGER__ run download` | Fetch the server binaries into `.cybermp/mp`. |
| `__PACKAGE_MANAGER__ run lint` | Run Biome over the project. |
| `__PACKAGE_MANAGER__ run typecheck` | Typecheck every realm package recursively, in the manager's own form. |
| `cybermp create addon <name>` | Scaffold another local addon. |

`cybermp` lives in `node_modules/.bin`; if it is not on your `PATH`, run it
through the package manager (`pnpm exec cybermp`, `npm exec cybermp`,
`yarn cybermp`, `bun x cybermp`).

The type packages each realm's `mp` global comes from are pinned by
`cybermp init`: the official `@cybermp/*` packages by default. Pass
`--types=community` to pin the community set instead (it refuses a realm the
typecheck gate has blocked until that package compiles), and bump the pins
together with the CLI so the whole project compiles against one API version.

`biome.json` ignores the generated and runtime directories (`resources`,
`.cybermp`, `dist`, `logs`, `crashdumps`, `cache`, `mp`) explicitly. Biome
cannot read `cybermp.config.json`, so a project that sets a custom
`resourcesDir` must add it to `files.includes` itself.
