/**
 * Antigravity Meter — tiny zero-dependency CDP overlay injector.
 * Reads DevToolsActivePort, connects via Node 24 built-in WebSocket,
 * and pushes live snapshots into the main Antigravity Desktop window.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { OVERLAY_SCRIPT } from './overlay.js';

const OVERLAY_SIG = createHash('sha1').update(OVERLAY_SCRIPT).digest('hex').slice(0, 12);

export function getAntigravityUserDataDir() {
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'Antigravity');
  }
  if (process.platform === 'win32') {
    return join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'Antigravity');
  }
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'Antigravity');
}

export const DEVTOOLS_PORT_PATH = join(getAntigravityUserDataDir(), 'DevToolsActivePort');

export class CdpOverlay {
  constructor() {
    this.ws = null;
    this.targetId = null;
    this.seq = 1;
    this.pending = new Map();
    this.injected = false;
    this.portReachable = false;
    this.connecting = null;
  }

  readPort() {
    try {
      if (!existsSync(DEVTOOLS_PORT_PATH)) return 0;
      const first = readFileSync(DEVTOOLS_PORT_PATH, 'utf8').split(/\r?\n/)[0]?.trim();
      const port = Number(first);
      return Number.isInteger(port) && port > 0 ? port : 0;
    } catch {
      return 0;
    }
  }

  async findMainTarget(port) {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 1500);
      const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: ctrl.signal });
      clearTimeout(t);
      const list = res.ok ? await res.json() : null;
      // DevToolsActivePort is left behind after exit, so only trust a port that answers.
      this.portReachable = Array.isArray(list);
      if (!this.portReachable) return null;
      return (
        list.find(
          (item) =>
            item.type === 'page' &&
            /^http:\/\/127\.0\.0\.1:\d+\//.test(String(item.url || '')) &&
            item.webSocketDebuggerUrl
        ) || null
      );
    } catch {
      this.portReachable = false;
      return null;
    }
  }

  close() {
    this.injected = false;
    this.targetId = null;
    if (this.ws) {
      try { this.ws.close(); } catch {}
      this.ws = null;
    }
    for (const [, p] of this.pending) p.reject(new Error('closed'));
    this.pending.clear();
  }

  ensureConnected() {
    // The panel poll and the overlay tick can overlap; share one attempt between them.
    if (!this.connecting) {
      this.connecting = this.connect().finally(() => { this.connecting = null; });
    }
    return this.connecting;
  }

  async connect() {
    const port = this.readPort();
    if (!port) {
      this.portReachable = false;
      this.close();
      return false;
    }
    const target = await this.findMainTarget(port);
    if (!target) {
      this.close();
      return false;
    }
    if (this.ws && this.ws.readyState === 1 && this.targetId === target.id) {
      return true;
    }
    this.close();
    this.targetId = target.id;

    return new Promise((resolve) => {
      const ws = new WebSocket(target.webSocketDebuggerUrl);
      const timeout = setTimeout(() => {
        try { ws.close(); } catch {}
        resolve(false);
      }, 2500);

      ws.addEventListener('open', () => {
        clearTimeout(timeout);
        this.ws = ws;
        resolve(true);
      });
      ws.addEventListener('error', () => {
        clearTimeout(timeout);
        if (this.ws === ws) this.close();
        resolve(false);
      });
      ws.addEventListener('close', () => {
        // Ignore a late close from a socket that has already been replaced.
        if (this.ws === ws) this.close();
      });
      ws.addEventListener('message', (ev) => {
        try {
          const msg = JSON.parse(String(ev.data));
          if (msg.id && this.pending.has(msg.id)) {
            const p = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
            else p.resolve(msg.result);
          }
        } catch {}
      });
    });
  }

  evaluate(expression) {
    if (!this.ws || this.ws.readyState !== 1) return Promise.resolve(null);
    const id = this.seq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('CDP eval timeout'));
      }, 2500);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.ws.send(
        JSON.stringify({
          id,
          method: 'Runtime.evaluate',
          params: { expression, returnByValue: true },
        })
      );
    });
  }

  async push(data, prefs) {
    const ok = await this.ensureConnected();
    if (!ok) return false;
    try {
      const check = await this.evaluate(
        `window.__agMeterInstalled && window.__agMeterScriptSig === ${JSON.stringify(OVERLAY_SIG)}`
      );
      if (!check?.result?.value) {
        await this.evaluate('window.__agMeterUnmount && window.__agMeterUnmount()');
        await this.evaluate(OVERLAY_SCRIPT);
        await this.evaluate(`window.__agMeterScriptSig = ${JSON.stringify(OVERLAY_SIG)}`);
        this.injected = true;
      }
      const payload = JSON.stringify({ data, prefs });
      await this.evaluate(
        `(() => { const p = ${payload}; window.__agMeterUpdate && window.__agMeterUpdate(p.data, p.prefs); })()`
      );
      return true;
    } catch {
      this.close();
      return false;
    }
  }
}
