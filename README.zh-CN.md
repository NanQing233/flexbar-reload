# flexbar-reload

[English](README.md) | 简体中文

开发 Flexbar / FlexDesigner 插件时的后端热重载：保存源码后自动构建，**构建成功才只重启当前插件的后端进程**。FlexDesigner 主程序不重启，其他插件不受影响。

适用于 FlexDesigner 的 v1 插件工程（含 `manifest.json` 的 `*.plugin` 目录，如 `backend/plugin.cjs` + `ui/`），不适用于 FlexStudio / `@flexsdk/*` v2。

## 安装

需要 Node.js 22+（使用内置 WebSocket，无运行时依赖）和正在运行的 FlexDesigner。

```bash
npm install -g flexbar-reload
flexbar-reload --help
```

也可以不安装，直接运行：`npx flexbar-reload --help`。

## 使用

在**插件工程根目录**（`package.json` 和唯一的 `*.plugin` 目录所在处）保持运行：

```bash
flexbar-reload --build "npm run build"
```

也可以写进 `package.json`，之后用 `npm run dev`：

```json
"dev": "flexbar-reload --build \"npm run build\""
```

然后保存 `src/` 下的源码即可。`--build` 必须是会正常退出的一次性命令，不要在里面放 `rollup -w` 这类常驻监听。

- **首次运行**：uuid 未安装时，构建成功后自动 `link` 到工作区插件目录。
- **已安装为 AppData 副本**（或链接到别的目录）：首次需加 `--takeover`，会短暂卸载并重新链接**当前 uuid** 到工作区，之后不再需要。
- **改 `manifest.json`**：自动 `unlink` + `link` 同一目录，刷新宿主缓存的版本/键库信息。
- **构建失败或超时**：不重载，上一版后端继续运行；修好保存即恢复。
- **构建期间再保存**：只构建并重载最后的结果。
- **Ctrl+C**：等当前操作收尾后停止监听，已启动的插件继续运行。

> 重载的是后端子进程，不是 Node 模块级热替换。前端配置页 `ui/*.vue` 改完后若已打开页面没更新，关闭再打开该页即可。

## 选项

| 选项 | 说明 |
|---|---|
| `--build <cmd>` | **必填**，在工程目录执行的一次性构建命令；可用环境变量 `FLEXBAR_BUILD` |
| `--project <dir>` | 工程根目录，默认当前目录 |
| `--plugin <dir>` | 插件包目录（含 `manifest.json`）；默认自动取工程下唯一的 `*.plugin` |
| `--watch <paths>` | 逗号分隔的相对路径，替代默认监听集合（`--watch .` 表示全工程） |
| `--debounce <ms>` | 保存后构建延迟，默认 `300` |
| `--timeout <ms>` | 单次构建超时，默认 `120000` |
| `--once` | 只构建并重载一次就退出 |
| `--takeover` | 允许替换该 uuid 已指向其他目录的链接 |
| `--port <n>` / `--port-file <file>` | 手动指定 FlexDesigner 端口/端口文件（通常自动读取）；端口文件也可用 `FLEXBAR_PORT_FILE` |
| `-h`, `--help` | 显示帮助 |

默认监听：`src/`、`lib/`、`ui/`、`resources/`、`manifest.json`、`package.json`、`rollup.config.*`、`tsconfig.json`，以及插件包内的 `manifest.json`、`ui/`、`resources/`。

始终忽略：`node_modules/`、`.git/`、`logs/`、`config.json`、插件包内 `backend/`（构建产物）。`--plugin` 必须位于 `--project` 内。

## 状态

Windows + FlexDesigner 2.2.5 真机验证通过：保存源码自动重载、构建失败保留旧进程、修复恢复、改清单重链接，全程 FlexDesigner 主进程未重启。`npm test` 42 项全部通过。详见 [VERIFICATION.md](./VERIFICATION.md)。

macOS / Linux 未实机验证；工具不修改 FlexDesigner 本体，不启动或重启它。

## 许可证

[Apache License 2.0](./LICENSE)