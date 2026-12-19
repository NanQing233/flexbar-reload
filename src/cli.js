#!/usr/bin/env node
/**
 * flexbar-reload: run beside FlexDesigner while developing a Flexbar plugin.
 *
 *   flexbar-reload --build "npm run build"
 *
 * projectDir defaults to cwd; pluginDir is the unique *.plugin directory next
 * to it. With no --project the tool works in the current plugin workspace.
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { FlexHost, defaultPortFile } from './host.js';
import { HotReloader, readManifest } from './reloader.js';

const HELP = `flexbar-reload — FlexDesigner / Flexbar 插件后端热重载

用法：
  flexbar-reload --build <command> [选项]

常用：
  --build <command>    构建命令，在工程目录里用 shell 执行（如 "npm run build"）
                       也可用环境变量 FLEXBAR_BUILD 提供
  --project <dir>      插件工程目录（默认当前目录）
  --plugin <dir>       含 manifest.json 的插件包目录（默认自动找当前目录下唯一的 *.plugin）
  --watch <paths>      额外/替代的监听路径（逗号分隔，相对工程目录）
  --once               只构建并重载一次就退出（不常驻）
  -h, --help           显示本帮助

高级：
  --debounce <ms>      保存后等待多久再构建（默认 300）
  --timeout <ms>       单次构建最长等待（默认 120000）
  --takeover           该 uuid 目前链接自别的目录时，构建成功后改为链接当前工作区
  --uuid <uuid>        覆盖 manifest.json 的 uuid（默认用清单里的）
  --port <n>           指定 FlexDesigner 插件管理端口（默认读宿主写出的端口文件）
  --port-file <file>   指定端口文件路径

监听范围（默认）：
  src/、lib/、ui/、resources/、manifest.json、package.json、rollup/ts 配置
  始终忽略：node_modules/、.git/、logs/、插件包内 backend/、config.json

行为：
  * 构建失败或超时：保留上一版正在运行的插件进程，不发送重载
  * 构建期间又有保存：等最后改动再构建一次，只重载最终结果
  * 后端代码改动：仅重启该插件的后端子进程，FlexDesigner 主程序不重启
  * manifest.json 改动：卸载并从同一工作区重新链接该插件（主程序不重启）

环境变量：FLEXBAR_BUILD、FLEXBAR_PORT_FILE`;

function fail(message, code = 2) {
  console.error(`[flexbar-reload] ${message}`);
  process.exitCode = code;
}

function parsePositiveInt(value, fallback, name) {
  if (value === undefined || value === null || value === '') return fallback;
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) throw new Error(`${name} 需要正数，收到 ${JSON.stringify(value)}`);
  return Math.floor(number);
}

/** Find the single plugin package directory next to the project root. */
export function findPluginDir(projectDir, fsImpl = fs) {
  const entries = fsImpl
    .readdirSync(projectDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.endsWith('.plugin'))
    .map((entry) => path.join(projectDir, entry.name))
    .filter((dir) => fsImpl.existsSync(path.join(dir, 'manifest.json')));
  if (entries.length === 1) return entries[0];
  if (entries.length === 0) {
    throw new Error(`在 ${projectDir} 下没找到含 manifest.json 的 *.plugin 目录；请用 --plugin 明确指定`);
  }
  throw new Error(
    `在 ${projectDir} 下找到多个 *.plugin 目录：${entries.map((entry) => path.basename(entry)).join('、')}；请用 --plugin 指定`
  );
}

export function buildConfigFromCli(values, { cwd = process.cwd(), env = process.env } = {}) {
  if (!values) throw new Error('缺少命令行参数');
  const projectDir = path.resolve(cwd, values.project || '.');
  const buildCommand = (values.build || env.FLEXBAR_BUILD || '').trim();
  if (!buildCommand) throw new Error('缺少构建命令：请传 --build "npm run build" 或设置 FLEXBAR_BUILD');
  const pluginDir = path.resolve(projectDir, values.plugin || findPluginDir(projectDir));
  const manifest = readManifest(pluginDir);
  return {
    projectDir,
    pluginDir,
    uuid: values.uuid || manifest.uuid,
    buildCommand,
    debounceMs: parsePositiveInt(values.debounce, 300, '--debounce'),
    timeoutMs: parsePositiveInt(values.timeout, 120000, '--timeout'),
    watch: values.watch || [],
    takeover: Boolean(values.takeover),
    once: Boolean(values.once),
    port: values.port ?? null,
    portFile: values['port-file'] || env.FLEXBAR_PORT_FILE || defaultPortFile(),
  };
}

async function main(argv = process.argv.slice(2)) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        project: { type: 'string' },
        plugin: { type: 'string' },
        build: { type: 'string' },
        debounce: { type: 'string' },
        timeout: { type: 'string' },
        watch: { type: 'string', multiple: true },
        takeover: { type: 'boolean', default: false },
        once: { type: 'boolean', default: false },
        port: { type: 'string' },
        'port-file': { type: 'string' },
        uuid: { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
      allowPositionals: false,
    });
  } catch (error) {
    fail(`${error?.message || error}。运行 flexbar-reload --help 查看用法。`, 2);
    return 2;
  }
  const values = parsed.values;
  if (values.help) {
    console.log(HELP);
    return 0;
  }
  let reloader;
  let host;
  let config;
  try {
    config = buildConfigFromCli(values);
    host = new FlexHost({ port: config.port, portFile: config.portFile });
    reloader = new HotReloader({ ...config, host });
  } catch (error) {
    fail(error?.message || String(error), 2);
    return 2;
  }
  let stopping = false;
  const stop = (signal) => {
    if (stopping) return;
    stopping = true;
    console.log(`\n[flexbar-reload] 收到 ${signal}，停止监听（等待正在进行的重载步骤结束；已运行的插件保持不动）。`);
    void reloader.dispose().then(() => {
      process.exitCode = 0;
      // Do not call process.exit immediately: let stdio drain naturally.
    });
  };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
  try {
    await reloader.start();
    if (config.once) {
      console.log(
        `[flexbar-reload] 单次完成：构建 ${reloader.stats.builds} 次，重载 ${reloader.stats.reloads} 次` +
          (reloader.stats.buildFailures ? `，失败 ${reloader.stats.buildFailures} 次` : '')
      );
      process.exitCode = reloader.stats.reloads > 0 ? 0 : 1;
      return process.exitCode;
    }
    return undefined;
  } catch (error) {
    fail(error?.message || String(error), 1);
    await reloader.dispose();
    return 1;
  }
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const code = await main();
  if (code !== undefined) process.exitCode = code;
}