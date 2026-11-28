# __PROJECT_NAME__

A CyberMP project scaffolded by `cybermp init`: one project configuration, local
addons under `addons/`, and a `server.toml` the build keeps in sync.

## Getting started

```sh
__PACKAGE_MANAGER__ install
cybermp download   # fetch the CyberMP server binaries
cybermp build      # build the addons and rewrite server.toml
cybermp run        # start the server against this project
```

## Layout

| Path | What it is |
| --- | --- |
| `cybermp.config.json` | Project settings: where addons live, build state directory, redscripts. |
| `server.toml` | The server configuration. `cybermp build` rewrites `resources`. |
| `addons/gamemode` | The example addon: client and server scripts, a shared module, a Vue page. |
| `addons/gamemode/browser` | The CEF page, built with Vite into `dist/` and copied by the build. |

## Commands

| Command | What it does |
| --- | --- |
| `cybermp check` | Validate the project: addon manifests and the `server.toml` order. |
| `cybermp build` | Build every addon, materialize the resources, rewrite `server.toml`. |
| `cybermp download` | Fetch the server binaries into `.cybermp/mp`. |
| `cybermp run` | Start the downloaded server with this project as its working directory. |
| `cybermp create addon <name>` | Scaffold another local addon. |

## The example addon

`addons/gamemode/package.json` carries the `cybermp` marker: the resource name
and the build settings. Every directory matching `addons/*` is a local addon, so
copy the example or scaffold a new one and it is picked up automatically.

The `cybermp` marker is what makes a directory an addon:

```json
"cybermp": {
  "resource": "gamemode",
  "build": {
    "client": { "entry": "client/src/index.ts" },
    "server": { "entry": "server/src/index.ts" },
    "browser": { "dist": "dist" }
  }
}
```

The type packages each realm's `mp` global comes from are pinned by
`cybermp init`: the community packages where the typecheck gate passes them, the
official `@cybermp/*` package for a realm it has blocked. Pass
`--types=community` or `--types=official` to pin one set for every realm, and
bump the pins together with the CLI so the whole project compiles against one
API version.
