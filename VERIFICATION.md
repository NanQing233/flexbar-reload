# flexbar-reload 验证记录

日期：2026-12-19（Windows，FlexDesigner 2.2.5，Node.js 26.12.0）。
主程序 PID 全程为 `32888`（`FlexDesigner - MyProject.flexbar`）。

## 真实宿主端到端

使用临时探针插件 `com.local.hotprobe`（验证后已卸载并删除，不在交付物中）。探针后端启动时把版本和 PID 写入 `probe-run.log` 并常驻，便于核对宿主实际拉起的进程。

| 操作 | 观察结果 |
|---|---|
| 首次成功构建后自动链接 | `plugin list` 出现 `com.local.hotprobe`，路径指向工作区 `com.local.hotprobe.plugin`；主程序 PID 不变 |
| 源码保存 P4 → P5 | 工具构建成功并只发 `plugin restart`；`probe-run.log` 由 P4/PID 43660 变为 P5/PID 2388，旧 PID 退出；新后端为 FlexDesigner 子进程 |
| 修改 `manifest.json` 版本 0.0.1 → 0.0.2 | 工具执行 unlink + link；宿主 `plugin list` 返回 `version: 0.0.2`，后端重启为 P5/PID 46200 |
| 再次保存源码 P5 → P6 | 仅重启后端，PID 47952 |
| 构造构建失败（退出码 1） | 工具报告构建失败、不发送重载；原后端 PID 47952 仍在运行，`probe-run.log` 最后一版仍是 P6 |
| 移除失败条件后保存 P8 | 自动恢复：重启后端，新 PID 48944；主程序 PID 仍为 32888 |
| 停止监听工具 | 监听进程退出；已运行的后端 PID 48944 继续存活 |
| 卸载探针 | `plugin list` 不再含 `com.local.hotprobe`，探针目录删除 |

补充：探针清单最初缺 `author`、`sdk`（须为对象）、`software.minimumVersion`、`keyLibrary.style` 时，FlexDesigner 拒绝链接，工具均如实报告“当前未在 FlexDesigner 中挂载”，没有假装成功或自动盲试。清单补齐为合法结构后链接成功。

## 自动化测试

```
cd flexbar-reload
npm ci
npm test
```

结果：`tests 42 / pass 42 / fail 0`（Node.js 26.12.0，干净安装后运行）。

删除了 1 项纯复述实现的断言（`canonicalJson`/`signature` 输入输出对照）；行为测试保留，并做了两次变异验证：

- 把“构建失败不重载”的判断去掉：3 项测试失败；恢复后 42 项通过。
- 把“清单变化重新链接”的判断去掉：3 项测试失败；恢复后 42 项通过。

说明：

- 测试覆盖匹配器、协议命令、首次链接、已链接时只重启、构建失败/超时不重载、清单变化重链、外部切换链接保护、`--takeover`、构建期保存合并、重载期保存补一轮、退出时完成在途操作、真实 `runBuild` 进程超时与输出转发等。
- 不新增仅检查变量名或复制实现输出的测试；真实宿主上的行为由上表实测佐证，无法在 GitHub Actions 中依赖本机 FlexDesigner 的集成事实不在 CI 中伪造。

## CI

工作流：[`.github/workflows/test.yml`](./.github/workflows/test.yml)

- 触发：push / pull_request
- 运行环境：ubuntu-latest，Node.js 22
- 步骤：`actions/checkout@v4` → `actions/setup-node@v4` → `npm ci` → `npm test`
- `npm test` 使用 `node --test --test-force-exit`（自动发现 `test/*.test.mjs`；Node 22 不把目录参数当测试发现路径）。
- 该工作流按 `flexbar-reload` 作为独立仓库根目录编写（工作流位于仓库根的 `.github/workflows/`）。
- 若目录被并入其他仓库，请把工作流移到那个仓库的根 `.github/workflows/`，并给 `npm ci` / `npm test` 两步加上 `working-directory: flexbar-reload`。
- 推送后由 GitHub Actions 在 `ubuntu-latest` / Node.js 22 上运行；本地已按相同步骤干净安装并跑过 `npm test`。
