import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HotReloader, readManifest, watchIncludes, watchedDigest } from '../src/reloader.js';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js');

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeProject() {
  const dir = tempDir('flexbar-hot-hard-');
  const projectDir = path.join(dir, 'demo');
  const pluginDir = path.join(projectDir, 'com.example.demo.plugin');
  for (const rel of ['src', 'ui', 'resources', path.join('com.example.demo.plugin', 'backend'), path.join('com.example.demo.plugin', 'ui'), path.join('com.example.demo.plugin', 'resources')]) {
    fs.mkdirSync(path.join(projectDir, rel), { recursive: true });
  }
  fs.writeFileSync(path.join(projectDir, 'package.json'), JSON.stringify({ name: 'demo' }));
  fs.writeFileSync(path.join(projectDir, 'src', 'app.js'), 'export const value = 1;\n');
  fs.writeFileSync(path.join(projectDir, 'ui', 'main.vue'), '<template><div>hi</div></template>\n');
  fs.writeFileSync(path.join(pluginDir, 'ui', 'main.vue'), '<template><div>hi</div></template>\n');
  const manifest = {
    name: 'Demo', uuid: 'com.example.demo', version: '0.0.1', entry: 'backend/plugin.cjs',
    author: 'test', description: 'demo', sdk: { version: '1.0.9' }, software: { minimumVersion: '1.0.0' },
    os: [{ platform: 'windows', minimumVersion: '10' }], keyLibrary: { title: 'Demo', style: { icon: 'mdi mdi-puzzle' } },
  };
  fs.writeFileSync(path.join(pluginDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  fs.writeFileSync(path.join(pluginDir, 'backend', 'plugin.cjs'), 'module.exports = 1;\n');
  return { projectDir, pluginDir, manifest };
}

function fakeHost({ manifest, pluginDir, mounted = true }) {
  const ops = [];
  let current = mounted ? [{ uuid: manifest.uuid, path: pluginDir, manifest: { ...manifest } }] : [];
  const host = {
    ops,
    current: () => ({ ...(current[0] || {}) }),
    setCurrent(item) { current = item ? [item] : []; },
    async list() { ops.push({ op: 'list' }); return current.map((item) => ({ ...item })); },
    async link({ uuid, pluginPath }) { ops.push({ op: 'link', uuid, pluginPath }); current = [{ uuid, path: pluginPath, manifest: JSON.parse(fs.readFileSync(path.join(pluginPath, 'manifest.json'), 'utf8')) }]; },
    async unlink(uuid) { ops.push({ op: 'unlink', uuid }); current = current.filter((item) => item.uuid !== uuid); },
    async restart(uuid) { ops.push({ op: 'restart', uuid }); if (!current.some((item) => item.uuid === uuid)) throw new Error(`Plugin not found: ${uuid}`); },
  };
  return host;
}

const quiet = () => {};
const deferred = () => { let resolve; let reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; };

for (const style of ['', 'lower', 'upper', 'trailing', 'nested']) {
  test(`watch matcher path case/style edge: ${style || 'normal'}`, () => {
    const { projectDir, pluginDir } = makeProject();
    let watch;
    if (style === 'lower') watch = ['src/'];
    else if (style === 'upper') watch = ['SRC'];
    else if (style === 'trailing') watch = ['./src///'];
    else if (style === 'nested') watch = ['src/app.js'];
    else watch = [];
    const matcher = watchIncludes({ projectDir, pluginDir, extra: watch });
    if (style === 'lower' || style === 'trailing' || style === '') assert.equal(matcher.accepts('src/app.js'), true, `${style} dir include should match`);
    if (style === 'nested') assert.equal(matcher.accepts('src/app.js'), true, 'single file include matches');
    if (style === 'nested') assert.equal(matcher.accepts('src/other.js'), false);
    if (style === 'lower' || style === 'trailing' || style === '') assert.equal(matcher.accepts('src/nested/x.js'), true);
    if (style === 'upper') {
      assert.equal(matcher.accepts('SRC/app.js'), true);
      assert.equal(matcher.accepts('src/app.js'), process.platform === 'win32');
    }
  });
}

test('watch "." matches all non-ignored files without matching runtime dirs', () => {
  const { projectDir, pluginDir } = makeProject();
  const matcher = watchIncludes({ projectDir, pluginDir, extra: ['.'] });
  assert.deepEqual(matcher.includes, ['']);
  assert.equal(matcher.accepts('src/app.js'), true);
  assert.equal(matcher.accepts('any/other/file.txt'), true);
  assert.equal(matcher.accepts('com.example.demo.plugin/backend/plugin.cjs'), false);
  assert.equal(matcher.accepts('com.example.demo.plugin/manifest.json'), true);
  assert.equal(matcher.accepts('node_modules/x/index.js'), false);
  assert.equal(matcher.accepts('com.example.demo.plugin/logs/2026.log'), false);
  assert.equal(matcher.accepts('config.json'), false);
});

test('watch paths and plugin dir outside the project are rejected', () => {
  const { projectDir, pluginDir } = makeProject();
  assert.throws(() => watchIncludes({ projectDir, pluginDir, extra: ['../elsewhere'] }), /必须位于工程目录内/);
  assert.throws(() => watchIncludes({ projectDir, pluginDir: path.join(path.dirname(projectDir), 'x.plugin') }), /必须位于 --project 目录内/);
});

test('watch digest changes on real edits and is stable across reads', () => {
  const { projectDir, pluginDir } = makeProject();
  const matcher = watchIncludes({ projectDir, pluginDir });
  const first = watchedDigest(projectDir, matcher);
  assert.equal(watchedDigest(projectDir, matcher), first);
  fs.writeFileSync(path.join(projectDir, 'src', 'app.js'), 'export const value = 2;\n');
  const second = watchedDigest(projectDir, matcher);
  assert.notEqual(second, first);
  fs.writeFileSync(path.join(projectDir, 'src', 'app.js'), 'export const value = 1;\n');
  assert.equal(watchedDigest(projectDir, matcher), first);
});

test('build writing files into watched plugin/ui does not cause a self-trigger loop', async () => {
  const { projectDir, pluginDir, manifest } = makeProject();
  const host = fakeHost({ manifest, pluginDir });
  let builds = 0;
  let listener = null;
  const reloader = new HotReloader({
    projectDir, pluginDir, host, buildCommand: 'build', debounceMs: 60,
    log: quiet, logError: quiet,
    watchFactory: (dir, opts, cb) => { listener = cb; return { close() {} }; },
    build: async () => {
      builds += 1;
      // Build copies source UI into the plugin package, which is watched.
      fs.writeFileSync(path.join(pluginDir, 'ui', 'main.vue'), `<template><div>built ${builds}</div></template>\n`);
     listener?.('change', 'com.example.demo.plugin/ui/main.vue');
      return { ok: true, code: 0 };
    },
  });
  await reloader.start();
  const firstBuilds = builds;
  const firstRestarts = host.ops.filter((op) => op.op === 'restart').length;
  // Real fs.watch will deliver the write event shortly after the build exits.
  await new Promise((resolve) => setTimeout(resolve, 350));
  assert.equal(builds, firstBuilds, 'output write must not trigger a second build');
  assert.equal(reloader.stats.builds, 1);
  assert.equal(reloader.stats.reloads, 1);
  assert.equal(host.ops.filter((op) => op.op === 'restart').length, firstRestarts);

  // A genuine source edit after that still rebuilds once and publishes.
  fs.writeFileSync(path.join(projectDir, 'ui', 'main.vue'), '<template><div>source edit</div></template>\n');
  reloader.onFsEvent('change', 'ui/main.vue');
  for (let i = 0; i < 100 && reloader.stats.builds < 2; i += 1) await new Promise((r) => setTimeout(r, 10));
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(reloader.stats.builds, 2);
  assert.equal(reloader.stats.reloads, 2);
  assert.equal(host.ops.filter((op) => op.op === 'restart').length, 2);
  await reloader.dispose();
});

test('publish checks host path every time: a foreign link is never restarted silently', async () => {
  const { projectDir, pluginDir, manifest } = makeProject();
  const host = fakeHost({ manifest, pluginDir });
  const errors = [];
  const events = [];
  const reloader = new HotReloader({
    projectDir, pluginDir, host, buildCommand: 'build', debounceMs: 10,
    log: quiet, logError: (...args) => errors.push(args.join(' ')),
    onEvent: (event) => events.push(event),
    watchFactory: () => ({ close() {} }),
    build: async () => ({ ok: true, code: 0 }),
  });
  await reloader.start();
  assert.equal(reloader.stats.reloads, 1);
  host.ops.length = 0;
  // Externally re-linked to another directory after the initial reload.
  host.setCurrent({ uuid: manifest.uuid, path: 'C:\\elsewhere\\other.plugin', manifest });
  fs.writeFileSync(path.join(projectDir, 'src', 'app.js'), 'export const value = 2;\n');
  reloader.onFsEvent('change', 'src/app.js');
  for (let i = 0; i < 100 && !events.includes('reload-failed'); i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.ok(events.includes('reload-failed'));
  assert.deepEqual(host.ops.filter((op) => op.op !== 'list'), []);
  assert.ok(errors.some((line) => line.includes('不是本工作区')));
  assert.equal(reloader.stats.reloads, 1);
  await reloader.dispose();
});

test('manifest edit while host was externally re-linked to another dir is refused without takeover', async () => {
  const { projectDir, pluginDir, manifest } = makeProject();
  const host = fakeHost({ manifest, pluginDir });
  const events = [];
  const reloader = new HotReloader({
    projectDir, pluginDir, host, buildCommand: 'build', debounceMs: 10,
    log: quiet, logError: quiet, onEvent: (event) => events.push(event),
    watchFactory: () => ({ close() {} }),
    build: async () => ({ ok: true, code: 0 }),
  });
  await reloader.start();
  host.ops.length = 0;
  events.length = 0;
  host.setCurrent({ uuid: manifest.uuid, path: 'C:\\elsewhere\\other.plugin', manifest });
  fs.writeFileSync(path.join(pluginDir, 'manifest.json'), JSON.stringify({ ...manifest, version: '9.9.9' }, null, 2));
  reloader.onFsEvent('change', 'com.example.demo.plugin/manifest.json');
  for (let i = 0; i < 100 && !events.includes('reload-failed'); i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.ok(events.includes('reload-failed'));
  assert.deepEqual(host.ops.filter((op) => op.op !== 'list'), []);
  assert.equal(host.current().path, 'C:\\elsewhere\\other.plugin');
  assert.equal(reloader.stats.reloads, 1);
  await reloader.dispose();
});

test('takeover replaces an externally switched link during publish', async () => {
  const { projectDir, pluginDir, manifest } = makeProject();
  const host = fakeHost({ manifest, pluginDir });
  const reloader = new HotReloader({
    projectDir, pluginDir, host, buildCommand: 'build', debounceMs: 10, takeover: true,
    log: quiet, logError: quiet,
    watchFactory: () => ({ close() {} }),
    build: async () => ({ ok: true, code: 0 }),
  });
  await reloader.start();
  host.ops.length = 0;
  host.setCurrent({ uuid: manifest.uuid, path: 'C:\\elsewhere\\other.plugin', manifest });
  fs.writeFileSync(path.join(projectDir, 'src', 'app.js'), 'export const value = 2;\n');
  reloader.onFsEvent('change', 'src/app.js');
  for (let i = 0; i < 100 && reloader.stats.reloads < 2; i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.equal(reloader.stats.reloads, 2);
  assert.equal(reloader.stats.relinks, 1);
  assert.deepEqual(host.ops.filter((op) => op.op !== 'list').map((op) => op.op), ['unlink', 'link']);
  assert.equal(host.current().path, pluginDir);
  await reloader.dispose();
});

test('after unlink succeeded but link fails, report the plugin is unmounted and recover on next save', async () => {
  const { projectDir, pluginDir, manifest } = makeProject();
  const host = fakeHost({ manifest, pluginDir });
  const errors = [];
  const events = [];
  let linkFailure = true;
  const originalLink = host.link;
  host.link = async (args) => {
    if (linkFailure) { host.ops.push({ op: 'link-failed', uuid: args.uuid }); throw new Error('simulated link failure'); }
    return originalLink(args);
  };
  const reloader = new HotReloader({
    projectDir, pluginDir, host, buildCommand: 'build', debounceMs: 20,
    log: quiet, logError: (...args) => errors.push(args.join(' ')),
    onEvent: (event) => events.push(event),
    watchFactory: () => ({ close() {} }),
    build: async () => ({ ok: true, code: 0 }),
  });
  fs.writeFileSync(path.join(pluginDir, 'manifest.json'), JSON.stringify({ ...manifest, version: '0.0.2' }, null, 2));
  await reloader.start();
  assert.equal(host.current().uuid, undefined, 'host has no mounted plugin after failed relink');
  assert.equal(reloader.stats.reloads, 0);
  assert.ok(errors.some((line) => line.includes('当前未在 FlexDesigner 中挂载')), 'failure must clearly say plugin is unmounted');
  assert.ok(!errors.some((line) => line.includes('旧进程可能仍在运行')));

  // Next successful save (plain source change, manifest unchanged) must link back without needing takeover.
  linkFailure = false;
  fs.writeFileSync(path.join(projectDir, 'src', 'app.js'), 'export const value = 9;\n');
  reloader.onFsEvent('change', 'src/app.js');
  for (let i = 0; i < 100 && reloader.stats.reloads < 1; i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.equal(reloader.stats.reloads, 1);
  assert.equal(host.current().uuid, manifest.uuid);
  assert.equal(host.current().path, pluginDir);
  assert.equal(host.current().manifest.version, '0.0.2');
  await reloader.dispose();
});

test('link reply lost after host applied it: reconcile from plugin list instead of unlinking', async () => {
  const { projectDir, pluginDir, manifest } = makeProject();
  const host = fakeHost({ manifest, pluginDir, mounted: false });
  const events = [];
  const realLink = host.link;
  host.link = async (args) => {
    await realLink(args);
    // Host applied it but every response was lost.
    host.ops.push({ op: 'reply-timeout' });
    throw new Error('response timeout');
  };
  const reloader = new HotReloader({
    projectDir, pluginDir, host, buildCommand: 'build', once: true,
    log: quiet, logError: quiet, onEvent: (event) => events.push(event),
    build: async () => ({ ok: true, code: 0 }),
  });
  const stats = await reloader.start();
  assert.equal(host.current().uuid, manifest.uuid);
  assert.equal(host.ops.filter((op) => op.op === 'unlink').length, 0, 'must not unlink a plugin the host already mounted');
  assert.equal(stats.reloads, 1, 'the host list confirms the newly linked manifest, so that outcome is confirmed');
  assert.equal(events.includes('reload-failed'), false);
});

test('manifest link reply lost but host list shows new manifest: confirmed applied', async () => {
  const { projectDir, pluginDir, manifest } = makeProject();
  const host = fakeHost({ manifest, pluginDir });
  const events = [];
  const realLink = host.link;
  let loseOnce = true;
  host.link = async (args) => {
    await realLink(args);
    if (loseOnce) { loseOnce = false; throw new Error('response timeout'); }
  };
  const reloader = new HotReloader({
    projectDir, pluginDir, host, buildCommand: 'build', once: true,
    log: quiet, logError: quiet, onEvent: (event) => events.push(event),
    build: async () => ({ ok: true, code: 0 }),
  });
  fs.writeFileSync(path.join(pluginDir, 'manifest.json'), JSON.stringify({ ...manifest, version: '0.0.3' }, null, 2));
  const stats = await reloader.start();
  assert.equal(stats.reloads, 1);
  assert.ok(events.includes('reloaded'));
  assert.equal(host.current().manifest.version, '0.0.3');
});

test('stop during an in-flight restart waits for that restart and sends nothing afterward', async () => {
  const { projectDir, pluginDir, manifest } = makeProject();
  const host = fakeHost({ manifest, pluginDir });
  const restarted = deferred();
  const started = deferred();
  const realRestart = host.restart;
  host.restart = async (uuid) => {
    started.resolve();
    await restarted.promise;
    return realRestart(uuid);
  };
  const reloader = new HotReloader({
    projectDir, pluginDir, host, buildCommand: 'build', once: true,
    log: quiet, logError: quiet, watchFactory: () => ({ close() {} }),
    build: async () => ({ ok: true, code: 0 }),
  });
  const running = reloader.start();
  await started.promise;
  let disposed = false;
  const stopping = reloader.dispose().then(() => { disposed = true; });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(disposed, false, 'dispose must wait until the in-flight command settles');
  restarted.resolve();
  await Promise.all([running, stopping]);
  assert.equal(disposed, true);
  assert.equal(host.ops.filter((op) => op.op === 'restart').length, 1);
});

test('stop during in-flight unlink completes the link before returning (never leaves plugin unmounted)', async () => {
  const { projectDir, pluginDir, manifest } = makeProject();
  const host = fakeHost({ manifest, pluginDir });
  const unlinkEntered = deferred();
  const release = deferred();
  const realUnlink = host.unlink;
  host.unlink = async (uuid) => {
    unlinkEntered.resolve();
    await release.promise;
    return realUnlink(uuid);
  };
  const reloader = new HotReloader({
    projectDir, pluginDir, host, buildCommand: 'build', once: true,
    log: quiet, logError: quiet, watchFactory: () => ({ close() {} }),
    build: async () => ({ ok: true, code: 0 }),
  });
  fs.writeFileSync(path.join(pluginDir, 'manifest.json'), JSON.stringify({ ...manifest, version: '0.0.4' }, null, 2));
  const running = reloader.start();
  await unlinkEntered.promise;
  let disposed = false;
  const stopping = reloader.dispose().then(() => { disposed = true; });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(disposed, false);
  release.resolve();
  await Promise.all([running, stopping]);
  assert.equal(disposed, true);
  assert.equal(host.current().uuid, manifest.uuid, 'plugin must be re-linked before the process exits');
  assert.equal(host.current().path, pluginDir);
  assert.equal(host.ops.filter((op) => op.op === 'link').length, 1);
});

test('stop during an in-flight build kills it and never publishes the interrupted output', async () => {
  const { projectDir, pluginDir, manifest } = makeProject();
  const host = fakeHost({ manifest, pluginDir });
  const entered = deferred();
  let finish;
  const reloader = new HotReloader({
    projectDir, pluginDir, host, buildCommand: 'build', once: true,
    log: quiet, logError: quiet, watchFactory: () => ({ close() {} }),
    build: async () => {
      entered.resolve();
      return new Promise((resolve) => { finish = resolve; });
    },
  });
  const running = reloader.start();
  await entered.promise;
  let disposed = false;
  const stopping = reloader.dispose().then(() => { disposed = true; });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(disposed, false, 'dispose waits for the in-flight build promise');
  finish?.({ ok: false, code: null, timedOut: true });
  await Promise.all([running, stopping]);
  assert.equal(disposed, true);
  assert.equal(reloader.stats.builds, 1);
  assert.equal(host.ops.filter((op) => op.op !== 'list').length, 0);
});

test('a save during the actual publish command causes one follow-up build/reload, never a lost edit', async () => {
  const { projectDir, pluginDir, manifest } = makeProject();
  const host = fakeHost({ manifest, pluginDir });
  const restartEntered = deferred();
  const releaseRestart = deferred();
  let restartCalls = 0;
  const realRestart = host.restart;
  host.restart = async (uuid) => {
    restartCalls += 1;
    if (restartCalls === 2) { restartEntered.resolve(); await releaseRestart.promise; }
    return realRestart(uuid);
  };
  let builds = 0;
  const reloader = new HotReloader({
    projectDir, pluginDir, host, buildCommand: 'build', debounceMs: 10,
    log: quiet, logError: quiet, watchFactory: () => ({ close() {} }),
    build: async () => { builds += 1; return { ok: true, code: 0 }; },
  });
  await reloader.start();
  assert.equal(builds, 1);
  // Start a change cycle and let it enter the publish/restart call.
  fs.writeFileSync(path.join(projectDir, 'src', 'app.js'), 'export const value = 2;\n');
  reloader.onFsEvent('change', 'src/app.js');
  await restartEntered.promise;
  // Edit arrives while restart is in flight.
  fs.writeFileSync(path.join(projectDir, 'src', 'app.js'), 'export const value = 3;\n');
  reloader.onFsEvent('change', 'src/app.js');
  releaseRestart.resolve();
  for (let i = 0; i < 200 && reloader.stats.reloads < 3; i += 1) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(builds, 3, 'initial build + change + final change during publish');
  assert.equal(reloader.stats.reloads, 3);
  assert.equal(host.ops.filter((op) => op.op === 'restart').length, 3);
  await reloader.dispose();
});

test('CLI exits with friendly errors for unknown flags, missing build, invalid plugin dir', () => {
  const { projectDir } = makeProject();
  const unknown = spawnSync(process.execPath, [CLI, '--bogus'], { cwd: projectDir, encoding: 'utf8' });
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /运行 flexbar-reload --help/);
  assert.doesNotMatch(unknown.stderr, /^file:\/\//m);
  const missingBuild = spawnSync(process.execPath, [CLI, '--project', projectDir], { cwd: projectDir, encoding: 'utf8' });
  assert.equal(missingBuild.status, 2);
  assert.match(missingBuild.stderr, /缺少构建命令/);
  const empty = tempDir('flexbar-hot-cli-');
  const noPlugin = spawnSync(process.execPath, [CLI, '--project', empty, '--build', 'node -v'], { cwd: empty, encoding: 'utf8' });
  assert.equal(noPlugin.status, 2);
  assert.match(noPlugin.stderr, /没找到含 manifest\.json/);
  const help = spawnSync(process.execPath, [CLI, '--help'], { cwd: empty, encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /flexbar-reload/);
});