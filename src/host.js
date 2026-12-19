/**
 * Minimal client for FlexDesigner's local plugin-management WebSocket.
 *
 * Protocol observed in FlexDesigner 2.2.5 and FlexCLI 1.0.7:
 *   client -> { type: 'plugin-command', payload: { cmd: 'plugin', operation, uuid, ... }, uuid }
 *   host   -> { status: 'success' | 'error', payload?, error?, uuid }
 *
 * The connection is loopback only. No third-party module is needed: Node 22+
 * ships a WHATWG WebSocket client, and FlexDesigner writes the port to its
 * data/temp/plugin_port.txt file on every launch.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export function defaultPortFile(platform = process.platform, env = process.env, home = os.homedir()) {
  if (platform === 'win32') {
    const base = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return path.join(base, 'FlexDesigner', 'data', 'temp', 'plugin_port.txt');
  }
  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'FlexDesigner', 'data', 'temp', 'plugin_port.txt');
  }
  const base = env.XDG_CONFIG_HOME || path.join(home, '.config');
  return path.join(base, 'FlexDesigner', 'data', 'temp', 'plugin_port.txt');
}

function parsePort(raw) {
  const text = String(raw ?? '').trim();
  if (!/^\d+$/.test(text)) throw new Error(`FlexDesigner 端口无效：${JSON.stringify(text)}`);
  const port = Number(text);
  if (port < 1 || port > 65535) throw new Error(`FlexDesigner 端口超出范围：${text}`);
  return port;
}

export function readPort({ portFile = defaultPortFile(), explicitPort = null } = {}) {
  if (explicitPort !== null && explicitPort !== undefined && explicitPort !== '') {
    return parsePort(explicitPort);
  }
  let text;
  try {
    text = fs.readFileSync(portFile, 'utf8');
  } catch (error) {
    throw new Error(
      `读不到 FlexDesigner 插件管理端口（${portFile}）。请确认 FlexDesigner 正在运行；` +
        `也可以用 --port 指定端口。${error && error.code ? `（${error.code}）` : ''}`
    );
  }
  return parsePort(text);
}

export class FlexHost {
  /**
   * @param {object} options
   * @param {string} [options.portFile] host-written port file (re-read before every command)
   * @param {number|string|null} [options.port] fixed port override
   * @param {number} [options.timeoutMs]
   * @param {typeof WebSocket} [options.WebSocketImpl]
   */
  constructor(options = {}) {
    this.portFile = options.portFile || defaultPortFile();
    this.explicitPort = options.port ?? null;
    this.timeoutMs = options.timeoutMs ?? 8000;
    this.WebSocketImpl = options.WebSocketImpl || globalThis.WebSocket;
    if (typeof this.WebSocketImpl !== 'function') {
      throw new Error('需要 Node.js 22 或更高版本（内置 WebSocket）');
    }
  }

  resolvePort() {
    return readPort({ portFile: this.portFile, explicitPort: this.explicitPort });
  }

  /**
   * Send one plugin-command and resolve with the matching response message.
   * Connections are deliberately per-command: FlexDesigner restarts change the
   * port file, and a long-lived socket here would hide that.
   */
  command(payload, { timeoutMs = this.timeoutMs } = {}) {
    const id = randomUUID();
    const port = this.resolvePort();
    const Ws = this.WebSocketImpl;
    return new Promise((resolve, reject) => {
      let ws;
      let settled = false;
      let timer = null;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        try {
          ws?.close();
        } catch { /* socket already closed */ }
        if (error) reject(error);
        else resolve(value);
      };
      try {
        ws = new Ws(`ws://127.0.0.1:${port}`);
      } catch (error) {
        reject(new Error(`无法连接 FlexDesigner（端口 ${port}）：${error?.message || error}`));
        return;
      }
      timer = setTimeout(() => {
        finish(new Error(`FlexDesigner 在 ${timeoutMs}ms 内没有响应（端口 ${port}）`));
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      ws.addEventListener('open', () => {
        try {
          ws.send(JSON.stringify({ type: 'plugin-command', payload, uuid: id }));
        } catch (error) {
          finish(new Error(`发送插件命令失败：${error?.message || error}`));
        }
      });
      ws.addEventListener('message', (event) => {
        let message;
        try {
          message = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data));
        } catch {
          return; // broadcasts or unrelated frames
        }
        if (message?.uuid !== id) return;
        if (message.status === 'success') finish(null, message);
        else finish(new Error(message.error || `FlexDesigner 拒绝了 ${payload.operation} 命令`));
      });
      ws.addEventListener('error', () => {
        finish(new Error(`无法连接 FlexDesigner（端口 ${port}）。宿主可能未运行或已更换端口。`));
      });
      ws.addEventListener('close', () => {
        if (!settled) finish(new Error(`FlexDesigner 在回复前关闭了连接（端口 ${port}）`));
      });
    });
  }

  async list() {
    const response = await this.command({ cmd: 'plugin', operation: 'list' });
    return Array.isArray(response.payload) ? response.payload : [];
  }

  async link({ uuid, pluginPath, debug = false }) {
    await this.command({
      cmd: 'plugin',
      operation: 'link',
      uuid,
      path: pluginPath,
      debug,
    });
  }

  async unlink(uuid) {
    await this.command({ cmd: 'plugin', operation: 'unlink', uuid });
  }

  async restart(uuid) {
    await this.command({ cmd: 'plugin', operation: 'restart', uuid });
  }
}