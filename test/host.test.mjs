import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FlexHost, defaultPortFile, readPort } from '../src/host.js';
import { WebSocketServer } from 'ws';

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Minimal fake FlexDesigner plugin-management server. */
async function startFakeHost({ handler, portFile }) {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve) => wss.once('listening', resolve));
  const { port } = wss.address();
  fs.writeFileSync(portFile, String(port));
  const received = [];
  const sockets = [];
  wss.on('connection', (ws) => {
    sockets.push(ws);
    ws.on('message', (raw) => {
      const message = JSON.parse(String(raw));
      received.push(message);
      if (message.type !== 'plugin-command') return;
      const reply = handler(message.payload, message.uuid);
      ws.send(JSON.stringify(reply));
    });
  });
  return {
    port,
    received,
    close: async () => {
      for (const ws of sockets) ws.close();
      await new Promise((resolve) => wss.close(resolve));
    },
  };
}

test('defaultPortFile follows FlexDesigner per-platform data/temp layout', () => {
  const win = defaultPortFile('win32', { APPDATA: 'C:\\Users\\me\\AppData\\Roaming' }, 'C:\\Users\\me');
  assert.equal(win, path.join('C:\\Users\\me\\AppData\\Roaming', 'FlexDesigner', 'data', 'temp', 'plugin_port.txt'));
  const mac = defaultPortFile('darwin', {}, '/Users/me');
  assert.equal(
    mac,
    path.join('/Users/me', 'Library', 'Application Support', 'FlexDesigner', 'data', 'temp', 'plugin_port.txt')
  );
  const linux = defaultPortFile('linux', {}, '/home/me');
  assert.equal(linux, path.join('/home/me', '.config', 'FlexDesigner', 'data', 'temp', 'plugin_port.txt'));
});

test('readPort reads the host-written file and validates explicit overrides', () => {
  const dir = tempDir('flexbar-hot-port-');
  const portFile = path.join(dir, 'plugin_port.txt');
  fs.writeFileSync(portFile, ' 57451 \n');
  assert.equal(readPort({ portFile }), 57451);
  assert.equal(readPort({ portFile, explicitPort: '60109' }), 60109);
  assert.throws(() => readPort({ portFile, explicitPort: 'abc' }), /端口无效/);
  assert.throws(() => readPort({ portFile, explicitPort: '70000' }), /超出范围/);
  fs.writeFileSync(portFile, '');
  assert.throws(() => readPort({ portFile }), /端口无效/);
  assert.throws(() => readPort({ portFile: path.join(dir, 'missing.txt') }), /读不到 FlexDesigner/);
});

test('FlexHost.command uses the plugin_port socket and matches responses by uuid', async () => {
  const dir = tempDir('flexbar-hot-host-');
  const portFile = path.join(dir, 'plugin_port.txt');
  const fake = await startFakeHost({
    portFile,
    handler: (payload, uuid) => ({ type: 'plugin-command', status: 'success', payload: [{ uuid: 'com.example.demo' }], uuid }),
  });
  try {
    const host = new FlexHost({ portFile });
    assert.equal(host.resolvePort(), fake.port);
    const response = await host.command({ cmd: 'plugin', operation: 'list' });
    assert.equal(response.status, 'success');
    assert.equal(fake.received.length, 1);
    assert.equal(fake.received[0].type, 'plugin-command');
    assert.deepEqual(fake.received[0].payload, { cmd: 'plugin', operation: 'list' });
    assert.ok(typeof fake.received[0].uuid === 'string' && fake.received[0].uuid.length > 0);
  } finally {
    await fake.close();
  }
});

test('FlexHost sends exact link/restart/unlink payloads and surfaces host errors', async () => {
  const dir = tempDir('flexbar-hot-host-');
  const portFile = path.join(dir, 'plugin_port.txt');
  const replies = [];
  const fake = await startFakeHost({
    portFile,
    handler: (payload, uuid) => {
      if (payload.operation === 'restart' && payload.uuid === 'com.example.missing') {
        return { type: 'plugin-command', uuid, status: 'error', error: 'Plugin not found: com.example.missing' };
      }
      return { type: 'plugin-command', uuid, status: 'success', payload: [] };
    },
  });
  try {
    const host = new FlexHost({ portFile });
    await host.link({ uuid: 'com.example.demo', pluginPath: 'C:\\work\\demo.plugin', debug: false });
    await host.restart('com.example.demo');
    await host.unlink('com.example.demo');
    assert.deepEqual(fake.received.map((item) => item.payload), [
      { cmd: 'plugin', operation: 'link', uuid: 'com.example.demo', path: 'C:\\work\\demo.plugin', debug: false },
      { cmd: 'plugin', operation: 'restart', uuid: 'com.example.demo' },
      { cmd: 'plugin', operation: 'unlink', uuid: 'com.example.demo' },
    ]);
    await assert.rejects(host.restart('com.example.missing'), /Plugin not found/);
    replies.push(true);
  } finally {
    await fake.close();
  }
});

test('FlexHost reports unreachable host and response timeout clearly', async () => {
  const dir = tempDir('flexbar-hot-host-');
  const portFile = path.join(dir, 'plugin_port.txt');
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve) => wss.once('listening', resolve));
  const { port } = wss.address();
  const sockets = [];
  wss.on('connection', (ws) => { sockets.push(ws); /* never reply */ });
  try {
    const host = new FlexHost({ portFile, port, timeoutMs: 150 });
    await assert.rejects(host.list(), /150ms 内没有响应/);
    const closed = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise((resolve) => closed.once('listening', resolve));
    const deadPort = closed.address().port;
    await new Promise((resolve) => closed.close(resolve));
    const host2 = new FlexHost({ portFile, port: deadPort, timeoutMs: 1000 });
    await assert.rejects(host2.list(), /无法连接 FlexDesigner/);
  } finally {
    for (const ws of sockets) ws.terminate();
    await new Promise((resolve) => wss.close(resolve));
  }
});