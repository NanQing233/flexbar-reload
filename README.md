# flexbar-reload

English | [简体中文](README.zh-CN.md)

Backend hot reload for Flexbar / FlexDesigner plugin development: save your source and it builds automatically, then **restarts only the current plugin's backend process once the build succeeds**. FlexDesigner itself is not restarted, and other plugins keep running.

For FlexDesigner v1 plugins (a `*.plugin` directory with `manifest.json`, `backend/plugin.cjs`, `ui/`, etc.). Not for FlexStudio / `@flexsdk/*` v2.

## Install

Requires Node.js 22+ (built-in WebSocket, no runtime dependencies) and a running FlexDesigner.

```bash
npm install -g flexbar-reload
flexbar-reload --help
```

Or run it without installing: `npx flexbar-reload --help`.

## Usage

Run this in your **plugin project root** (where `package.json` and the single `*.plugin` directory live) and keep it running:

```bash
flexbar-reload --build "npm run build"
```

Or add it to `package.json` and use `npm run dev`:

```json
"dev": "flexbar-reload --build \"npm run build\""
```

Then save files under `src/`. `--build` must be a one-shot command that exits; do not use it for a persistent watcher like `rollup -w`.

- **First run**: if the uuid is not installed, links it to the workspace plugin directory after a successful build.
- **Already installed as an AppData copy** (or linked elsewhere): add `--takeover` for the first run. It briefly unlinks and relinks **this uuid** to the workspace; you will not need it again.
- **`manifest.json` changed**: automatically `unlink`s and `link`s the same directory to refresh the host's cached version/key library info.
- **Build fails or times out**: nothing is reloaded and the previous backend keeps running; saving a valid build resumes the reload.
- **Saved again while a build is running**: builds and reloads only the final result.
- **Ctrl+C**: stops watching once the current operation finishes; the already-running plugin keeps running.

> Reload restarts the backend process, not Node modules in place. After editing a UI config page (`ui/*.vue`), close and reopen that page if it does not refresh by itself.

## Options

| Option | Description |
|---|---|
| `--build <cmd>` | **Required.** One-shot build command run in the project directory; or use `FLEXBAR_BUILD` |
| `--project <dir>` | Project root, defaults to the current directory |
| `--plugin <dir>` | Plugin package directory (containing `manifest.json`); defaults to the single `*.plugin` under the project |
| `--watch <paths>` | Comma-separated relative paths; replaces the default watch set (`--watch .` watches the whole project) |
| `--debounce <ms>` | Delay before building after a save, default `300` |
| `--timeout <ms>` | Per-build timeout, default `120000` |
| `--once` | Build and reload once, then exit |
| `--takeover` | Allow replacing an existing link of this uuid that points to another directory |
| `--port <n>` / `--port-file <file>` | Manually set the FlexDesigner port / port file (normally auto-detected); `FLEXBAR_PORT_FILE` also works |
| `-h`, `--help` | Show help |

Watched by default: `src/`, `lib/`, `ui/`, `resources/`, `manifest.json`, `package.json`, `rollup.config.*`, `tsconfig.json`, plus the plugin package's `manifest.json`, `ui/`, and `resources/`.

Always ignored: `node_modules/`, `.git/`, `logs/`, `config.json`, and the plugin package's `backend/` (build output). `--plugin` must be inside `--project`.

## Status

Verified on Windows with FlexDesigner 2.2.5: source-save auto reload, failed-build preservation of the old process, recovery after a fix, and relink on manifest change — all with the FlexDesigner main process never restarted. `npm test`: 42/42 passing. Details in [VERIFICATION.md](./VERIFICATION.md).

Not verified on macOS / Linux. The tool does not modify FlexDesigner, nor start or restart it.

## License

[Apache License 2.0](./LICENSE)