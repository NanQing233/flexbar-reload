import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HotReloader, readManifest, runBuild, watchIncludes } from '../src/reloader.js';
import { buildConfigFromCli, findPluginDir } from '../src/cli.js';

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeProject({ manifest = {}, withEntry = true } = {}) {
  const dir = tempDir('flexbar-hot-proj-');
  const projectDir = path.join(dir, 'demo');
  const pluginDir = path.join(projectDir, 'com.example.demo.plugin');
  fs.mkdirSync(path.join(projectDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'ui'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'resources'), { recursive: true });
  fs.mkdirSync(path.join(pluginDir, 'backend'), { recursive: true });
  fs.mkdirSync(path.join(pluginDir, 'ui'), { recursive: true });
  fs.writeFileSync(path.join(projectDir, 'package.json'), JSON.stringify({ name: 'demo', scripts: { build: 'node build.mjs' } }));
  fs.writeFileSync(path.join(projectDir, 'src', 'app.js'), 'export const value = 1;\n');
  fs.writeFileSync(path.join(pluginDir, 'ui', 'main.vue'), '<template><div>hi</div></template>\n');
  const full = {
    name: 'Demo', uuid: 'com.example.demo', version: '0.0.1', entry: 'backend/plugin.cjs',
    author: 'test', description: 'demo', sdk: { version: '1.0.9' }, software: { minimumVersion: '1.0.0' },
    os: [{ platform: 'windows', minimumVersion: '10' }], keyLibrary: { title: 'Demo', style: { icon: 'mdi mdi-puzzle' } },
    ...manifest,
  };
  fs.writeFileSync(path.join(pluginDir, 'manifest.json'), JSON.stringify(full, null, 2));
  if (withEntry) fs.writeFileSync(path.join(pluginDir, 'backend', 'plugin.cjs'), 'module.exports = {};\n');
  return { dir, projectDir, pluginDir };
}

function fakeHost({ plugins = [], workspacePath = null } = {}) {
  const ops = [];
  let current = plugins.map((item) => ({ ...item }));
  const host = {
    ops,
    async list() {
      ops.push({ op: 'list' });
      return current.map((item) => ({ ...item }));
    },
    async link({ uuid, pluginPath }) {
      ops.push({ op: 'link', uuid, pluginPath });
      if (current.some((item) => item.uuid === uuid)) throw new Error(`Plugin already loaded: ${uuid}`);
      current.push({ uuid, path: pluginPath, manifest: JSON.parse(fs.readFileSync(path.join(pluginPath, 'manifest.json'), 'utf8')) });
    },
    async unlink(uuid) {
      ops.push({ op: 'unlink', uuid });
      current = current.filter((item) => item.uuid !== uuid);
    },
    async restart(uuid) {
      ops.push({ op: 'restart', uuid });
      const found = current.find((item) => item.uuid === uuid);
      if (!found) throw new Error(`Plugin not found: ${uuid}`);
    },
  };
  return host;
}

const quietLog = () => {};
const dumpLog = (...args) => { quietLog(...args); };

function buildResult(ok = true, code = ok ? 0 : 1) {
  return { ok, code };
}

async function waitFor(predicate, timeoutMs = 2000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('watch matcher covers source, manifest and UI but excludes generated/runtime paths', () => {
  const { projectDir, pluginDir } = makeProject();
  const matcher = watchIncludes({ projectDir, pluginDir });
  assert.equal(matcher.accepts('src/app.js'), true);
  assert.equal(matcher.accepts('src/nested/thing.ts'), true);
  assert.equal(matcher.accepts('ui/page.vue'), true);
  assert.equal(matcher.accepts('resources/a.png'), true);
  assert.equal(matcher.accepts('package.json'), true);
  assert.equal(matcher.accepts('rollup.config.mjs'), true);
  assert.equal(matcher.accepts('com.example.demo.plugin/manifest.json'), true);
  assert.equal(matcher.accepts('com.example.demo.plugin/ui/main.vue'), true);
  assert.equal(matcher.accepts('com.example.demo.plugin/backend/plugin.cjs'), false);
  assert.equal(matcher.accepts('com.example.demo.plugin/backend/package.json'), false);
  assert.equal(matcher.accepts('com.example.demo.plugin/logs/2026-01-01.log'), false);
  assert.equal(matcher.accepts('logs/app.log'), false);
  assert.equal(matcher.accepts('config.json'), false);
  assert.equal(matcher.accepts('node_modules/pkg/index.js'), false);
  assert.equal(matcher.accepts('.git/index'), false);
  assert.equal(matcher.accepts('test/app.test.mjs'), false);
  assert.equal(matcher.accepts('readme.md'), false);
});

test('explicit --watch replaces default roots and still excludes runtime paths', () => {
  const { projectDir, pluginDir } = makeProject();
  const matcher = watchIncludes({ projectDir, pluginDir, extra: ['bin, theme'] });
  assert.equal(matcher.accepts('bin/run.js'), true);
  assert.equal(matcher.accepts('theme/dark.css'), true);
  assert.equal(matcher.accepts('src/app.js'), false);
  assert.equal(matcher.accepts('com.example.demo.plugin/backend/plugin.cjs'), false);
});



test('initial run builds, links the workspace plugin directory once, and reports reload', async () => {
  const { projectDir, pluginDir } = makeProject();
  const host = fakeHost();
  const builds = [];
  const events = [];
  const reloader = new HotReloader({
    projectDir, pluginDir, host, buildCommand: 'npm run build', once: true,
    log: dumpLog, logError: dumpLog, onEvent: (event) => events.push(event),
    build: async (command, opts) => { builds.push({ command, cwd: opts.cwd }); return buildResult(); },
  });
  const stats = await reloader.start();
  assert.equal(stats.builds, 1);
  assert.equal(stats.reloads, 1);
  assert.deepEqual(builds, [{ command: 'npm run build', cwd: projectDir }]);
  assert.equal(host.ops.filter((op) => op.op === 'link').length, 1);
  assert.equal(host.ops.filter((op) => op.op === 'restart').length, 0);
  const link = host.ops.find((op) => op.op === 'link');
  assert.equal(link.pluginPath, pluginDir);
  assert.deepEqual(events.filter((event) => event === 'reloaded').length, 1);
});

test('already linked to workspace: initial run sends restart, not link/unlink', async () => {
  const { projectDir, pluginDir } = makeProject();
  const manifest = readManifest(pluginDir);
  const host = fakeHost({ plugins: [{ uuid: manifest.uuid, path: pluginDir, manifest }] });
  const reloader = new HotReloader({
    projectDir, pluginDir, host, buildCommand: 'build', once: true,
    log: dumpLog, logError: dumpLog, build: async () => buildResult(),
  });
  const stats = await reloader.start();
  assert.equal(stats.reloads, 1);
  assert.deepEqual(host.ops.filter((op) => op.op !== 'list').map((op) => op.op), ['restart']);
});

test('plugin linked from another directory is rejected by default, replaced only with takeover', async () => {
  const { projectDir, pluginDir } = makeProject();
  const manifest = readManifest(pluginDir);
  const host = fakeHost({ plugins: [{ uuid: manifest.uuid, path: 'C:\\other\\somewhere.else', manifest }] });
  const reloader = new HotReloader({
    projectDir, pluginDir, host, buildCommand: 'build', once: true,
    log: dumpLog, logError: dumpLog, build: async () => buildResult(),
  });
  await assert.rejects(reloader.start(), /--takeover/);
  assert.equal(host.ops.filter((op) => op.op !== 'list').length, 0);

  const host2 = fakeHost({ plugins: [{ uuid: manifest.uuid, path: 'C:\\other\\somewhere.else', manifest }] });
  const takeover = new HotReloader({
    projectDir, pluginDir, host: host2, buildCommand: 'build', once: true, takeover: true,
    log: dumpLog, logError: dumpLog, build: async () => buildResult(),
  });
  const stats = await takeover.start();
  assert.equal(stats.relinks, 1);
  assert.deepEqual(host2.ops.filter((op) => op.op !== 'list').map((op) => op.op), ['unlink', 'link']);
  assert.equal(host2.ops.find((op) => op.op === 'link').pluginPath, pluginDir);
});

test('a failed build never restarts or relinks; fixed build resumes restarting', async () => {
  const { projectDir, pluginDir } = makeProject();
  const manifest = readManifest(pluginDir);
  const host = fakeHost({ plugins: [{ uuid: manifest.uuid, path: pluginDir, manifest }] });
  let attempt = 0;
  const reloader = new HotReloader({
    projectDir, pluginDir, host, buildCommand: 'build', once: true,
    log: dumpLog, logError: dumpLog,
    build: async () => {
      attempt += 1;
      return attempt === 1 ? buildResult(false, 1) : buildResult(true, 0);
    },
  });
  let stats = await reloader.start();
  assert.equal(stats.buildFailures, 1);
  assert.equal(stats.reloads, 0);
  assert.deepEqual(host.ops.filter((op) => op.op !== 'list'), []);

  reloader.once = true;
  reloader.running = false;
  reloader.dirty = false;
  stats = (await reloader.start());
  assert.equal(stats.reloads, 1);
  assert.deepEqual(host.ops.filter((op) => op.op !== 'list').map((op) => op.op), ['restart']);
});

test('timed-out build is treated as failure and does not reload', async () => {
  const { projectDir, pluginDir } = makeProject();
  const manifest = readManifest(pluginDir);
  const host = fakeHost({ plugins: [{ uuid: manifest.uuid, path: pluginDir, manifest }] });
  const reloader = new HotReloader({
    projectDir, pluginDir, host, buildCommand: 'build', once: true, timeoutMs: 50,
    log: dumpLog, logError: dumpLog,
    build: async () => ({ ok: false, timedOut: true, code: null }),
  });
  const stats = await reloader.start();
  assert.equal(stats.buildFailures, 1);
  assert.equal(stats.reloads, 0);
  assert.deepEqual(host.ops.filter((op) => op.op !== 'list'), []);
});

test('missing build entry after successful build skips reload', async () => {
  const { projectDir, pluginDir } = makeProject({ withEntry: false });
  const host = fakeHost();
  const errors = [];
  const reloader = new HotReloader({
    projectDir, pluginDir, host, buildCommand: 'build', once: true,
    log: dumpLog, logError: (...args) => errors.push(args.join(' ')),
    build: async () => buildResult(),
  });
  const stats = await reloader.start();
  assert.equal(stats.reloads, 0);
  assert.ok(errors.some((line) => line.includes('构建产物入口不存在')));
  assert.deepEqual(host.ops.filter((op) => op.op !== 'list'), []);
});

test('manifest change relinks instead of plain restart; formatting-only edit does not', async () => {
  const { projectDir, pluginDir } = makeProject();
  const manifest = readManifest(pluginDir);
  const host = fakeHost({ plugins: [{ uuid: manifest.uuid, path: pluginDir, manifest }] });

  // Whitespace/key-order only: rewritten file, same canonical content.
  fs.writeFileSync(path.join(pluginDir, 'manifest.json'), JSON.stringify({ ...manifest }, null, 4));
  let reloader = new HotReloader({
    projectDir, pluginDir, host, buildCommand: 'build', once: true,
    log: dumpLog, logError: dumpLog, build: async () => buildResult(),
  });
  await reloader.start();
  assert.deepEqual(host.ops.filter((op) => op.op !== 'list').map((op) => op.op), ['restart']);

  // Real manifest change: relink; then a plain backend change goes back to restart.
  host.ops.length = 0;
  const changed = { ...manifest, version: '0.0.2', description: 'changed' };
  fs.writeFileSync(path.join(pluginDir, 'manifest.json'), JSON.stringify(changed, null, 2));
  reloader = new HotReloader({
    projectDir, pluginDir, host, buildCommand: 'build', once: true,
    log: dumpLog, logError: dumpLog, build: async () => buildResult(),
  });
  const stats = await reloader.start();
  assert.equal(stats.relinks, 1);
  assert.deepEqual(host.ops.filter((op) => op.op !== 'list').map((op) => op.op), ['unlink', 'link']);
  assert.equal(host.ops.filter((op) => op.op === 'link').at(-1).pluginPath, pluginDir);

  host.ops.length = 0;
  const again = new HotReloader({
    projectDir, pluginDir, host, buildCommand: 'build', once: true,
    log: dumpLog, logError: dumpLog, build: async () => buildResult(),
  });
  await again.start();
  assert.deepEqual(host.ops.filter((op) => op.op !== 'list').map((op) => op.op), ['restart']);
});

test('if the workspace link disappeared host-side, publish heals it instead of restarting', async () => {
  const { projectDir, pluginDir } = makeProject();
  const manifest = readManifest(pluginDir);
  const host = fakeHost({ plugins: [{ uuid: manifest.uuid, path: 'C:\\elsewhere', manifest }] });
  // Simulate: list shows it linked at startup, first link/restart attempt finds it unlinked.
  let listCalls = 0;
  const list = host.list;
  host.list = async () => { listCalls += 1; return list(); };
  const reloader = new HotReloader({
    projectDir, pluginDir, host, buildCommand: 'build', once: true, takeover: true,
    log: dumpLog, logError: dumpLog, build: async () => buildResult(),
  });
  const stats = await reloader.start();
  assert.equal(stats.reloads, 1);
  assert.equal(host.ops.filter((op) => op.op === 'link').length, 1);
  assert.ok(listCalls >= 2);
});

test('debounced watcher batches rapid saves into one build and reload', async () => {
  const { projectDir, pluginDir } = makeProject();
  const manifest = readManifest(pluginDir);
  const host = fakeHost({ plugins: [{ uuid: manifest.uuid, path: pluginDir, manifest }] });
  let listener = null;
  let closed = false;
  let builds = 0;
  const reloader = new HotReloader({
    projectDir, pluginDir, host, buildCommand: 'build', debounceMs: 40,
    log: dumpLog, logError: dumpLog,
    watchFactory: (dir, opts, cb) => { listener = cb; return { close: () => { closed = true; } }; },
    build: async () => { builds += 1; return buildResult(); },
  });
  // Don't await start(): in watch mode it returns after the initial build.
  await reloader.start();
  assert.equal(builds, 1);
  assert.equal(host.ops.filter((op) => op.op === 'restart').length, 1);

  fs.writeFileSync(path.join(projectDir, 'src', 'app.js'), 'export const value = 2;\n');
  reloader.onFsEvent('change', 'src/app.js');
  reloader.onFsEvent('change', 'src/app.js');
  fs.writeFileSync(path.join(projectDir, 'ui', 'main.vue'), '<template><div>edited</div></template>\n');
  reloader.onFsEvent('change', 'ui/main.vue');
  await waitFor(() => builds === 2);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(builds, 2, 'three quick saves must coalesce into one rebuild');
  assert.equal(host.ops.filter((op) => op.op === 'restart').length, 2);

  // Ignored files must not trigger anything.
  reloader.onFsEvent('change', 'com.example.demo.plugin/backend/plugin.cjs');
  reloader.onFsEvent('change', 'node_modules/x/index.js');
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(builds, 2);

  await reloader.dispose();
  assert.equal(closed, true);
  assert.ok(listener);
});

test('changes arriving during a build coalesce: intermediate output is never published', async () => {
  const { projectDir, pluginDir } = makeProject();
  const manifest = readManifest(pluginDir);
  const host = fakeHost({ plugins: [{ uuid: manifest.uuid, path: pluginDir, manifest }] });
  const gate = [];
  const starts = [];
  let reloadEvents = 0;
  const reloader = new HotReloader({
    projectDir, pluginDir, host, buildCommand: 'build', debounceMs: 5,
    log: dumpLog, logError: dumpLog, onEvent: (event) => { if (event === 'reloaded') reloadEvents += 1; },
    watchFactory: () => ({ close() {} }),
    build: async () => {
      starts.push(Date.now());
      return new Promise((resolve) => {
        gate.push(async (v) => {
          // Simulate the build writing its output: the real edit took place before
          // this build finished, while the generated output lands now.
          resolve(v);
          await new Promise((r) => setTimeout(r, 1));
        });
      });
    },
  });
  const initialDone = reloader.start();
  await waitFor(() => gate.length === 1);
  // A save arrives while the first build is still running.
  reloader.onFsEvent('change', 'src/app.js');
  fs.writeFileSync(path.join(projectDir, 'src', 'app.js'), 'export const value = 2;\n');
  gate[0](buildResult());
  await waitFor(() => gate.length === 2);
  // First output was discarded; the second build publishes exactly once.
  assert.equal(host.ops.filter((op) => op.op === 'restart').length, 0);
  assert.equal(reloader.stats.reloads, 0);
  gate[1](buildResult());
  await initialDone;
  assert.equal(reloader.stats.reloads, 1);
  assert.equal(reloadEvents, 1);
  assert.equal(host.ops.filter((op) => op.op === 'restart').length, 1);
  assert.equal(reloader.stats.queuedRebuilds, 1);
  await reloader.dispose();
});

test('failure then save during build leaves old process; the next successful build reloads once', async () => {
  const { projectDir, pluginDir } = makeProject();
  const manifest = readManifest(pluginDir);
  const host = fakeHost({ plugins: [{ uuid: manifest.uuid, path: pluginDir, manifest }] });
  const gate = [];
  const reloader = new HotReloader({
    projectDir, pluginDir, host, buildCommand: 'build', debounceMs: 5,
    log: dumpLog, logError: dumpLog,
    watchFactory: () => ({ close() {} }),
    build: async () => {
      return new Promise((resolve) => gate.push(resolve));
    },
  });
  const done = reloader.start();
  await waitFor(() => gate.length === 1);
  reloader.onFsEvent('change', 'src/app.js');
  fs.writeFileSync(path.join(projectDir, 'src', 'app.js'), 'export const value = 3;\n');
  gate[0](buildResult(false, 1));
  await waitFor(() => gate.length === 2);
  assert.equal(host.ops.filter((op) => op.op !== 'list').length, 0);
  gate[1](buildResult(true, 0));
  await waitFor(() => host.ops.some((op) => op.op === 'restart'));
  await done;
  assert.equal(host.ops.filter((op) => op.op === 'restart').length, 1);
  assert.equal(reloader.stats.buildFailures, 1);
  assert.equal(reloader.stats.queuedRebuilds, 1);
  await reloader.dispose();
});

test('host restart error is reported but does not throw out of the watch loop', async () => {
  const { projectDir, pluginDir } = makeProject();
  const manifest = readManifest(pluginDir);
  const host = fakeHost({ plugins: [{ uuid: manifest.uuid, path: pluginDir, manifest }] });
  const events = [];
  let fail = true;
  const plainRestart = host.restart;
  host.restart = async (uuid) => {
    if (fail) throw new Error('host unavailable');
    return plainRestart(uuid);
  };
  const reloader = new HotReloader({
    projectDir, pluginDir, host, buildCommand: 'build', once: true,
    log: dumpLog, logError: dumpLog, onEvent: (event) => events.push(event),
    build: async () => buildResult(),
  });
  const stats = await reloader.start();
  assert.equal(stats.reloads, 0);
  assert.ok(events.includes('reload-failed'));
  fail = false;
  reloader.running = false;
  const stats2 = await reloader.start();
  assert.equal(stats2.reloads, 1);
});

test('runBuild streams output, resolves exit code, and kills a hanging build', async () => {
  const dir = tempDir('flexbar-hot-build-');
  const chunks = [];
  const ok = await runBuild('node -e "console.log(\'hello-build\')"', {
    cwd: dir, timeoutMs: 5000, stdout: { write: (chunk) => chunks.push(String(chunk)) }, stderr: { write() {} },
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.code, 0);
  assert.match(chunks.join(''), /hello-build/);
  const bad = await runBuild('node -e "process.exit(7)"', { cwd: dir, timeoutMs: 5000, stdout: { write() {} }, stderr: { write() {} } });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 7);
  const started = Date.now();
  const hung = await runBuild('node -e "setTimeout(() => {}, 30000)"', {
    cwd: dir, timeoutMs: 300, stdout: { write() {} }, stderr: { write() {} },
  });
  assert.equal(hung.ok, false);
  assert.equal(hung.timedOut, true);
  assert.ok(Date.now() - started < 5000, 'hanging build should be killed promptly');
});

test('CLI config resolves project, unique plugin dir, build command, flags, and env', () => {
  const { projectDir, pluginDir } = makeProject();
  assert.equal(findPluginDir(projectDir), pluginDir);
  const config = buildConfigFromCli({ build: 'npm run build', debounce: '250', watch: ['src', 'extra'] }, { cwd: projectDir, env: {} });
  assert.equal(config.projectDir, projectDir);
  assert.equal(config.pluginDir, pluginDir);
  assert.equal(config.uuid, 'com.example.demo');
  assert.equal(config.debounceMs, 250);
  assert.equal(config.timeoutMs, 120000);
  assert.deepEqual(config.watch, ['src', 'extra']);
  const fromEnv = buildConfigFromCli({ once: true }, { cwd: projectDir, env: { FLEXBAR_BUILD: 'custom build' } });
  assert.equal(fromEnv.buildCommand, 'custom build');
  assert.equal(fromEnv.once, true);
  assert.throws(() => buildConfigFromCli({}, { cwd: projectDir, env: {} }), /缺少构建命令/);
  assert.throws(() => buildConfigFromCli({ build: 'x', debounce: '-1' }, { cwd: projectDir, env: {} }), /--debounce/);
});

test('CLI rejects missing or ambiguous plugin directories with actionable messages', () => {
  const dir = tempDir('flexbar-hot-empty-');
  assert.throws(() => findPluginDir(dir), /没找到含 manifest.json 的 \*\.plugin 目录/);
  fs.mkdirSync(path.join(dir, 'a.plugin'));
  fs.writeFileSync(path.join(dir, 'a.plugin', 'manifest.json'), '{}');
  fs.mkdirSync(path.join(dir, 'b.plugin'));
  fs.writeFileSync(path.join(dir, 'b.plugin', 'manifest.json'), '{}');
  assert.throws(() => findPluginDir(dir), /找到多个 \*\.plugin 目录/);
});