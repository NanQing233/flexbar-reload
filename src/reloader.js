/**
 * Watch -> debounce -> rebuild -> reload pipeline.
 *
 * Reload policy (verified against FlexDesigner 2.2.5):
 * - Backend/entry changes: official `plugin restart` forks only that plugin's
 *   backend process; FlexDesigner itself is not restarted.
 * - manifest.json changes: the host caches plugin metadata; `restart` alone
 *   does not refresh it. The tool does `unlink` then `link` to the same
 *   workspace directory, which also leaves FlexDesigner running.
 * - A failed build never triggers restart/relink: the previous good backend
 *   keeps serving.
 * - Watch events caused by our own build writing generated files (e.g. a
 *   build copying ui/ into the plugin package) are recognised by comparing a
 *   content digest of all watched inputs before/after the build, so they do
 *   not cause a reload loop.
 * - A save arriving while a build is running makes that build's output
 *   provisional: it is not published, and one more build runs for the latest
 *   content. A save arriving while a reload command is already in flight is
 *   served by a later cycle (an issued restart cannot be un-sent).
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

export function toPosix(value) {
  return String(value).split(path.sep).join('/').replace(/\\/g, '/');
}

/** Stable JSON for comparing manifests independent of key order / whitespace. */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function signature(value) {
  return crypto.createHash('sha256').update(canonicalJson(value)).digest('hex');
}

function samePath(a, b) {
  const norm = (p) => {
    try {
      return fs.realpathSync(path.resolve(p));
    } catch {
      return path.resolve(p);
    }
  };
  const left = norm(a);
  const right = norm(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

export function readManifest(pluginDir) {
  const file = path.join(pluginDir, 'manifest.json');
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw new Error(`读不到插件清单 ${file}：${error?.message || error}`);
  }
  raw = raw.replace(/^\uFEFF/, '');
  let manifest;
  try {
    manifest = JSON.parse(raw);
  } catch (error) {
    throw new Error(`插件清单不是合法 JSON（${file}）：${error?.message || error}`);
  }
  if (!manifest || typeof manifest !== 'object' || typeof manifest.uuid !== 'string' || typeof manifest.entry !== 'string') {
    throw new Error(`插件清单缺少 uuid 或 entry（${file}）`);
  }
  return manifest;
}

const caseInsensitive = process.platform === 'win32';

function normKey(value) {
  return caseInsensitive ? value.toLowerCase() : value;
}

/**
 * Default watched roots. Host-owned runtime paths (backend outputs, logs,
 * config.json, node_modules) are always ignored. Paths are POSIX-normalized
 * so matching works the same on Windows and macOS.
 * `--watch .` (or `./`) watches every non-ignored file under the project.
 */
export function watchIncludes({ projectDir, pluginDir, extra = [] }) {
  const pluginRelRaw = toPosix(path.relative(projectDir, pluginDir));
  if (pluginRelRaw.startsWith('../') || path.isAbsolute(pluginRelRaw)) {
    throw new Error(`--plugin 必须位于 --project 目录内：插件包 ${pluginDir} 不在工程 ${projectDir} 下`);
  }
  const pluginRel = normKey(pluginRelRaw);
  const explicit = extra.flatMap((item) => String(item).split(',')).map((item) => item.trim()).filter(Boolean);
  const defaults = [
    'src',
    'lib',
    'ui',
    'resources',
    'package.json',
    'rollup.config.js',
    'rollup.config.mjs',
    'rollup.config.cjs',
    'tsconfig.json',
    pluginRelRaw ? `${pluginRelRaw}/manifest.json` : 'manifest.json',
    pluginRelRaw ? `${pluginRelRaw}/ui` : 'ui',
    pluginRelRaw ? `${pluginRelRaw}/resources` : 'resources',
  ];
  const normalizeInclude = (item) => {
    let rel = toPosix(path.normalize(String(item))).replace(/^\.\//, '');
    if (rel === '.' || rel === '') return ''; // project root wildcard
    rel = rel.replace(/\/+$/, '');
    if (rel.startsWith('../') || path.isAbsolute(rel)) {
      throw new Error(`监听路径必须位于工程目录内：${item}`);
    }
    return normKey(rel);
  };
  const includes = (explicit.length > 0 ? explicit : defaults).map(normalizeInclude);
  const ignoredDirSegments = new Set(['node_modules', '.git', 'logs']);
  const pluginAlwaysIgnored = pluginRel
    ? ['config.json', `${pluginRel}/backend`, `${pluginRel}/logs`, `${pluginRel}/config.json`]
    : ['config.json', 'backend', 'logs'];
  const pluginOutputPrefixes = [`${pluginRel}/ui`, `${pluginRel}/resources`];
  const rootWildcard = includes.includes('');

  const isIgnored = (relative) => {
    const rel = normKey(toPosix(relative).replace(/^\.\//, '').replace(/\/+$/, ''));
    if (!rel) return false;
    const segments = rel.split('/');
    if (segments.some((segment) => ignoredDirSegments.has(segment))) return true;
    return pluginAlwaysIgnored.some((prefix) => rel === prefix || rel.startsWith(`${prefix}/`));
  };

  return {
    pluginRel,
    includes,
    isIgnored,
    /** Files a build may legitimately regenerate inside the plugin package. */
    isBuildOutput(relative) {
      const rel = normKey(toPosix(relative).replace(/^\.\//, ''));
      return pluginOutputPrefixes.some((prefix) => rel === prefix || rel.startsWith(`${prefix}/`));
    },
    accepts(relative) {
      if (!relative) return false;
      const rel = normKey(toPosix(relative).replace(/^\.\//, ''));
      if (!rel || isIgnored(rel)) return false;
      if (rootWildcard) return true;
      return includes.some((include) => rel === include || rel.startsWith(`${include}/`));
    },
  };
}

/**
 * Content digest of every file the matcher watches. Used only to tell whether
 * a watch event reflects a real input change or our own build touching its
 * output inside a watched folder.
 */
export function watchedDigest(projectDir, matcher) {
  const hash = crypto.createHash('sha256');
  const seen = new Set();
  const addFile = (rel) => {
    const key = normKey(rel);
    if (seen.has(key)) return;
    if (!matcher.accepts(rel)) return;
    const abs = path.join(projectDir, ...rel.split('/'));
    let stat;
    try {
      stat = fs.lstatSync(abs);
    } catch { return; }
    if (stat.isSymbolicLink()) {
      try { stat = fs.statSync(abs); } catch { return; }
    }
    if (!stat.isFile()) return;
    seen.add(key);
    hash.update(`${rel}\0${stat.size}\0`);
    try {
      hash.update(fs.readFileSync(abs));
    } catch (error) {
      hash.update(`<unreadable:${error?.code || 'error'}>`);
    }
    hash.update('\0');
  };
  const scanDirectory = (absDir, relDir) => {
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch { return; }
    for (const entry of entries) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (matcher.isIgnored(rel)) continue;
      const abs = path.join(absDir, entry.name);
      if (entry.isDirectory()) scanDirectory(abs, rel);
      else if (entry.isFile()) addFile(rel);
      else if (entry.isSymbolicLink()) {
        try {
          if (fs.statSync(abs).isFile()) addFile(rel);
        } catch { /* dangling link */ }
      }
    }
  };
  const includes = matcher.includes.includes('') ? [''] : matcher.includes;
  for (const include of includes) {
    if (include.includes('/')) {
      // Nested single include (e.g. "src/app.js" or "src/nested"): walk from its parent.
      const parent = path.dirname(include);
      let parentStat;
      try { parentStat = fs.statSync(path.join(projectDir, ...parent.split('/'))); } catch { continue; }
      if (parentStat.isDirectory()) {
        scanDirectory(path.join(projectDir, ...parent.split('/')), parent);
      }
      continue;
    }
    const abs = include ? path.join(projectDir, include) : projectDir;
    let stat;
    try { stat = fs.statSync(abs); } catch { continue; }
    if (stat.isDirectory()) {
      if (!include || !matcher.isIgnored(include)) scanDirectory(abs, include);
    } else if (stat.isFile()) {
      addFile(include);
    }
  }
  hash.update(`count:${seen.size}`);
  return hash.digest('hex');
}

export function killTree(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      return;
    } catch { /* fall through */ }
  }
  // POSIX builds run in their own process group (spawn detached: true), so
  // the whole tree (shell + compiler/node) can be signalled, not just the shell.
  const signalGroup = (signal) => {
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch {
      return false;
    }
  };
  if (!signalGroup('SIGTERM')) {
    try {
      child.kill('SIGTERM');
    } catch { /* already gone */ }
  }
  setTimeout(() => {
    try {
      if (child.exitCode !== null) return;
      if (!signalGroup('SIGKILL')) {
        if (child.exitCode === null) child.kill('SIGKILL');
      }
    } catch { /* already gone */ }
  }, 800).unref?.();
}

/**
 * Runs the user's build command through the shell, streams its output, and
 * resolves with { ok, code, signal, timedOut, error }. A build that hangs is
 * killed after timeoutMs.
 */
export function runBuild(command, { cwd, timeoutMs = 120000, stdout = process.stdout, stderr = process.stderr, onChild } = {}) {
  return new Promise((resolve) => {
    let child;
    let settled = false;
    let timedOut = false;
    let timer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    try {
      child = spawn(command, {
        cwd,
        shell: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
        env: process.env,
      });
    } catch (error) {
      finish({ ok: false, code: null, timedOut: false, error });
      return;
    }
    onChild?.(child);
    child.stdout.on('data', (chunk) => stdout.write(chunk));
    child.stderr.on('data', (chunk) => stderr.write(chunk));
    timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    child.on('error', (error) => finish({ ok: false, code: null, timedOut: false, error }));
    child.on('close', (code, signal) => finish({ ok: code === 0 && !timedOut, code, signal, timedOut }));
  });
}

export class HotReloader {
  /**
   * @param {object} options
   * @param {string} options.projectDir project root containing package.json and src
   * @param {string} options.pluginDir plugin package directory (manifest.json, backend/plugin.cjs)
   * @param {{list:Function, link:Function, unlink:Function, restart:Function}} options.host
   * @param {string} options.buildCommand shell command run in projectDir
   * @param {(event: string, info: object) => void} [options.onEvent]
   */
  constructor(options) {
    if (!options.projectDir || !options.pluginDir) throw new Error('需要 projectDir 与 pluginDir');
    if (!options.host) throw new Error('需要 FlexDesigner host 客户端');
    if (!options.buildCommand) throw new Error('需要构建命令（--build）');
    this.projectDir = path.resolve(options.projectDir);
    this.pluginDir = path.resolve(options.pluginDir);
    this.host = options.host;
    this.buildCommand = options.buildCommand;
    this.debounceMs = options.debounceMs ?? 300;
    this.timeoutMs = options.timeoutMs ?? 120000;
    this.takeover = Boolean(options.takeover);
    this.once = Boolean(options.once);
    this.log = options.log || ((...args) => console.log('[flexbar-reload]', ...args));
    this.logError = options.logError || ((...args) => console.error('[flexbar-reload]', ...args));
    this.build = options.build || runBuild;
    this.watchFactory = options.watchFactory || ((dir, opts, listener) => fs.watch(dir, opts, listener));
    this.manifest = readManifest(this.pluginDir);
    this.uuid = options.uuid || this.manifest.uuid;
    if (this.uuid !== this.manifest.uuid) {
      throw new Error(`--uuid=${this.uuid} 与插件清单中的 uuid=${this.manifest.uuid} 不一致`);
    }
    this.matcher = watchIncludes({ projectDir: this.projectDir, pluginDir: this.pluginDir, extra: options.watch || [] });
    this.watchers = [];
    this.dirty = false;
    this.running = false;
    this.disposed = false;
    this.timer = null;
    this.activeBuild = null;
    this.cyclePromise = null;
    this.lastDigest = null;
    this.building = false;
    this.buildEvents = [];
    this.lastPublishedManifestSig = null;
    this.lastEventFile = null;
    this.onEvent = options.onEvent || null;
    this.stats = { builds: 0, buildFailures: 0, reloads: 0, relinks: 0, queuedRebuilds: 0 };
  }

  emit(event, info = {}) {
    if (typeof this.onEvent === 'function') {
      try {
        this.onEvent(event, { ...this.stats, ...info });
      } catch { /* observers must never break reloading */ }
    }
  }

  digestWatched() {
    return watchedDigest(this.projectDir, this.matcher);
  }

  async initHostState() {
    const plugins = await this.host.list();
    const existing = plugins.find((item) => item.uuid === this.uuid);
    if (existing && !samePath(existing.path, this.pluginDir)) {
      if (!this.takeover) {
        throw new Error(
          `插件 ${this.uuid} 目前链接自 ${existing.path}，不是本工具指向的 ${this.pluginDir}。` +
            `如果确定要用工作区目录替换当前链接，请加 --takeover（FlexDesigner 不会重启，但该插件会被先卸载再链接）。`
        );
      }
      this.log(`--takeover：${this.uuid} 当前链接自 ${existing.path}；首次构建成功后改为链接工作区目录。`);
      return;
    }
    if (existing) {
      this.lastPublishedManifestSig = existing.manifest ? signature(existing.manifest) : signature(this.manifest);
      this.log(`${this.uuid} 已经链接到工作区目录。`);
    } else {
      this.log(`${this.uuid} 尚未链接；首次构建成功后会自动链接工作区目录。`);
    }
  }

  startWatching() {
    const watcher = this.watchFactory(this.projectDir, { recursive: true }, (eventType, filename) => this.onFsEvent(eventType, filename));
    this.watchers.push(watcher);
    this.log(`监听：${this.matcher.includes.map((item) => item || '.').join(', ')}（项目根目录 ${this.projectDir}）`);
  }

  onFsEvent(eventType, filename) {
    if (this.disposed) return;
    const relative = filename ? toPosix(String(filename)) : '';
    if (!relative) return; // filename-less events are noise; Windows/NTFS reports exact paths
    if (!this.matcher.accepts(relative)) return;
    this.lastEventFile = relative;
    this.dirty = true;
    if (this.building) this.buildEvents.push(relative);
    this.emit('change', { file: relative });
    if (!this.running && !this.once) this.schedule();
  }

  beginCycle(reason) {
    if (this.cyclePromise || this.disposed) return;
    this.cyclePromise = this.runCycle(reason).finally(() => {
      this.cyclePromise = null;
      this.running = false;
    });
  }

  schedule() {
    if (this.disposed || this.running || this.once) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.disposed || this.running) return;
      const current = this.digestWatched();
      if (current === this.lastDigest) {
        // Events were caused by our own build writing outputs, or by a
        // touch that left all watched contents identical: nothing to do.
        this.dirty = false;
        this.emit('ignored-output');
        return;
      }
      this.beginCycle('change');
    }, this.debounceMs);
    // Do not unref: a pending follow-up rebuild is real work, and Node 22's
    // test runner resolves when the event loop has nothing left to do.
  }

  async runCycle(reason) {
    if (this.disposed || this.running) return;
    this.running = true;
    try {
      for (;;) {
        if (this.disposed) return;
        this.dirty = false;
        this.buildEvents = [];
        const previousDigest = this.lastDigest;
        const wasInitial = reason === 'initial';
        if (wasInitial) this.log(`首次构建：${this.buildCommand}`);
        else this.log(`检测到改动${this.lastEventFile ? `（${this.lastEventFile}）` : ''}，正在构建：${this.buildCommand}`);
        const result = await this.runBuildOnce();
        if (this.disposed) return;
        if (!result.ok) {
          this.stats.buildFailures += 1;
          const why = result.timedOut
            ? `构建超时（${this.timeoutMs}ms）`
            : result.error
              ? `构建启动失败：${result.error.message || result.error}`
              : `构建失败（退出码 ${result.code}${result.signal ? `，信号 ${result.signal}` : ''}）`;
          this.logError(`${why}。保留上一版插件进程，不发送重载；修复后保存即可。`);
          this.emit('build-failed', { timedOut: Boolean(result.timedOut) });
          if (this.dirty && !this.once) {
            this.lastEventFile = null;
            this.stats.queuedRebuilds += 1;
            this.log('上一轮构建失败期间又有保存，等本轮构建的是最后一次改动。');
            this.emit('queued');
            reason = 'queued';
            continue;
          }
          return;
        }
        // Digest is taken right after the build: any events our own build
        // caused are now reflected in it, so they will not look like edits.
        const afterDigest = this.digestWatched();
        this.lastDigest = afterDigest;
        let nextManifest;
        try {
          nextManifest = readManifest(this.pluginDir);
          if (nextManifest.uuid !== this.uuid) {
            throw new Error(`manifest.json 的 uuid 已改成 ${nextManifest.uuid}，本监听器仍固定为 ${this.uuid}；请改回或重启工具`);
          }
          const entryFile = path.join(this.pluginDir, nextManifest.entry);
          if (!fs.existsSync(entryFile)) throw new Error(`构建产物入口不存在：${entryFile}`);
        } catch (error) {
          this.logError(`${error.message || error}；跳过本次重载。`);
          this.emit('build-failed', { manifest: true });
          return;
        }
        // Events delivered while our own build was running and pointing only at
        // the plugin package's generated ui/resources are self-output side
        // effects (e.g. build copying ui/ into the plugin package). Ignore them.
        const eventsCaptured = this.buildEvents.slice();
        const sourceChangeDuringBuild = eventsCaptured.some((rel) => !this.matcher.isBuildOutput(rel));
        if (this.dirty && !sourceChangeDuringBuild && eventsCaptured.length > 0) {
          const changedDigest = afterDigest !== previousDigest;
          this.dirty = false;
          this.emit('ignored-output');
          if (!changedDigest) {
            // Nothing in the watched content actually changed: skip publishing.
            return;
          }
        }
        // Any watched content change while the build was running invalidates that
// output. Output-only events that left watched content unchanged do not.
        const watchedChangedDuringBuild = afterDigest !== previousDigest;
        const realChangeDuringBuild = this.dirty && !this.once && (sourceChangeDuringBuild || watchedChangedDuringBuild);
        if (realChangeDuringBuild) {
          this.stats.queuedRebuilds += 1;
          this.lastEventFile = null;
          this.log('构建期间又有源码改动，合并到下一次构建；先不重载中间版本。');
          this.emit('queued');
          reason = 'queued';
          continue;
        }
        this.dirty = false;
        await this.publish(nextManifest);
        return;
      }
    } catch (error) {
      this.logError(`重载流程异常：${error?.message || error}`);
      this.emit('failed', { error });
    } finally {
      this.running = false;
      if (this.dirty && !this.disposed && !this.once) this.schedule();
    }
  }

  async runBuildOnce() {
    this.stats.builds += 1;
    let child = null;
    let killImmediately = false;
    this.activeBuild = {
      kill: () => {
        killImmediately = true;
        killTree(child);
      },
    };
    const opts = {
      cwd: this.projectDir,
      timeoutMs: this.timeoutMs,
      stdout: process.stdout,
      stderr: process.stderr,
      onChild: (spawned) => { child = spawned; },
    };
    this.building = true;
    try {
      const result = await this.build(this.buildCommand, opts);
      if (killImmediately) return { ok: false, code: null, timedOut: false, cancelled: true };
      return result || { ok: false, code: null, error: new Error('build 未返回结果') };
    } finally {
      this.building = false;
      this.activeBuild = null;
    }
  }

  /**
   * Apply one successful build to the host. Every call re-reads the host's
   * plugin list and verifies the linked path, so a link switched externally
   * can never be silently overwritten or mistaken for our workspace.
   */
  async publish(manifest) {
    const diskSig = signature(manifest);
    let existing;
    try {
      existing = (await this.host.list()).find((item) => item.uuid === this.uuid);
    } catch (error) {
      this.logError(`重载前无法读取宿主插件列表：${error?.message || error}。旧进程可能仍在运行；下次保存会再试。`);
      this.emit('reload-failed', { error });
      return;
    }
    try {
      if (!existing) {
        await this.linkToWorkspace();
        this.lastPublishedManifestSig = diskSig;
        this.stats.reloads += 1;
        this.log(`已链接并启动 ${this.uuid}（${this.pluginDir}）。FlexDesigner 主程序未重启。`);
        this.emit('reloaded', { mode: 'link' });
        return;
      }
      if (!samePath(existing.path, this.pluginDir)) {
        if (!this.takeover) {
          this.logError(
            `插件 ${this.uuid} 当前链接自 ${existing.path}，不是本工作区（${this.pluginDir}）；未做任何改动。` +
              `如需替换请加 --takeover。`
          );
          this.emit('reload-failed', { foreign: true });
          return;
        }
        await this.linkToWorkspace();
        this.lastPublishedManifestSig = diskSig;
        this.stats.reloads += 1;
        this.stats.relinks += 1;
        this.log(`已用工作区目录替换 ${this.uuid} 原先的链接并启动（FlexDesigner 主程序未重启）。`);
        this.emit('reloaded', { mode: 'relink' });
        return;
      }
      if (diskSig !== this.lastPublishedManifestSig) {
        await this.linkToWorkspace();
        this.lastPublishedManifestSig = diskSig;
        this.stats.reloads += 1;
        this.stats.relinks += 1;
        this.log(`manifest.json 已变化：${this.uuid} 重新链接并从工作区启动（FlexDesigner 主程序未重启）。`);
        this.emit('reloaded', { mode: 'relink' });
        return;
      }
      await this.host.restart(this.uuid);
      this.lastPublishedManifestSig = diskSig;
      this.stats.reloads += 1;
      this.log(`构建成功，已请求 FlexDesigner 仅重启 ${this.uuid} 的后端；主程序未重启。`);
      this.emit('reloaded', { mode: 'restart' });
    } catch (error) {
      await this.reportPublishFailure(error, diskSig, { manifestChangeExpected: diskSig !== this.lastPublishedManifestSig });
    }
  }

  /** Describe the real host state after a failed command; never claim a dead plugin is running. */
  async reportPublishFailure(error, diskSig, { manifestChangeExpected = false } = {}) {
    let existing;
    try {
      existing = (await this.host.list()).find((item) => item.uuid === this.uuid);
    } catch { /* state unknown */ }
    if (existing && samePath(existing.path, this.pluginDir)) {
      // A lost response to link/unlink can still leave the new manifest live;
      // only the host's own plugin list can confirm that, and only when this
      // cycle was actually changing the manifest.
      if (manifestChangeExpected && existing.manifest && signature(existing.manifest) === diskSig) {
        this.lastPublishedManifestSig = diskSig;
        this.stats.reloads += 1;
        this.log(`宿主响应异常（${error?.message || error}），但插件列表显示 ${this.uuid} 已从工作区加载最新清单，按已重载处理。`);
        this.emit('reloaded', { mode: 'recovered' });
        return;
      }
      this.logError(`重载失败：${error?.message || error}。插件 ${this.uuid} 仍从工作区链接（可能仍是上一版后端；如本次是清单或链接变更，请重新保存或重启本工具以重试）。`);
      this.emit('reload-failed', { error });
      return;
    }
    if (existing) {
      this.lastPublishedManifestSig = null;
      this.logError(
        `重载失败：${error?.message || error}。插件 ${this.uuid} 当前链接自 ${existing.path}（不是本工作区）；` +
          `未自动覆盖，需要 --takeover 才能替换。`
      );
      this.emit('reload-failed', { error, foreign: true });
      return;
    }
    this.lastPublishedManifestSig = null;
    this.logError(
      `重载失败：${error?.message || error}。插件 ${this.uuid} 当前未在 FlexDesigner 中挂载。` +
        `下次保存成功或重新运行本工具时会再次链接恢复。`
    );
    this.emit('reload-failed', { error, unmounted: true });
  }

  async linkToWorkspace() {
    await this.unlinkIfPresent();
    await this.linkWithRetry();
  }

  async unlinkIfPresent() {
    let existing = (await this.host.list()).find((item) => item.uuid === this.uuid);
    if (!existing) return;
    await this.host.unlink(this.uuid);
    for (let attempt = 0; attempt < 30; attempt += 1) {
      existing = (await this.host.list()).find((item) => item.uuid === this.uuid);
      if (!existing) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`卸载后宿主仍报告 ${this.uuid} 已加载`);
  }

  async linkWithRetry() {
    let lastError = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await this.host.link({ uuid: this.uuid, pluginPath: this.pluginDir });
        return;
      } catch (error) {
        lastError = error;
        if (attempt < 4) await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }
    throw new Error(`链接插件失败：${lastError?.message || lastError}`);
  }

  async start() {
    await this.initHostState();
    const run = () => {
      this.cyclePromise = this.runCycle('initial').finally(() => {
        this.cyclePromise = null;
        this.running = false;
      });
      return this.cyclePromise;
    };
    if (this.once) {
      await run();
      return this.stats;
    }
    this.lastDigest = this.digestWatched();
    this.startWatching();
    this.log('就绪：保存源码后会自动构建并只重载该插件；按 Ctrl+C 会先完成当前操作再停止监听（不会停止已运行的插件）。');
    await run();
    return this.stats;
  }

  /**
   * Stop watching. A build in progress is killed; a publish already in flight
   * (unlink/link/restart) is awaited so the plugin is not left unmounted.
   */
  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    for (const watcher of this.watchers) {
      try {
        watcher.close();
      } catch { /* ignore */ }
    }
    this.watchers = [];
    try {
      this.activeBuild?.kill?.();
    } catch { /* ignore */ }
    if (this.cyclePromise) {
      try { await this.cyclePromise; } catch { /* already reported */ }
    }
  }
}