/**
 * Antigravity Meter — Sidecar HTTP server entrypoint.
 * Serves the panel UI, /api/stats, /api/prefs, /api/fx, /api/reset-cache,
 * and pushes live telemetry to the CDP titlebar & above-chat strip.
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CdpOverlay } from './cdp.mjs';
import { MeterCollector } from './collector.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PANEL_HTML_PATH = join(HERE, 'panel.html');
const NO_STORE = { 'Cache-Control': 'no-store, no-cache, must-revalidate' };

const DATA_DIR =
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ||
  join(homedir(), '.gemini', 'antigravity', 'sidecar_data', 'antigravity-meter');
const PREFS_PATH = join(DATA_DIR, 'prefs.json');

const DEFAULT_PREFS = {
  theme: 'auto',
  qStyle: 'rings',
  titlebarStyle: 'rings',
  composerStyle: 'rings',
  currency: 'USD',
  inrRate: 85.5,
  showTitlebar: true,
  showComposer: true,
  showSpeed: true,
  showThinkTime: true,
  showLastReply: true,
  showChatCost: true,
  showCtxChips: true,
  showPaceMarker: true,
  paceOnRings: true,
  paceOnBars: true,
  showSubagents: true,
  refreshMs: 3000,
  warnPct: 30,
  critPct: 10,
};

function clampNum(v, min, max, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
}

function normalizePrefs(raw = {}, base = DEFAULT_PREFS) {
  return {
    theme: ['auto', 'light', 'dark'].includes(raw.theme) ? raw.theme : base.theme,
    qStyle: ['rings', 'bars'].includes(raw.qStyle) ? raw.qStyle : base.qStyle,
    titlebarStyle: ['rings', 'bars'].includes(raw.titlebarStyle) ? raw.titlebarStyle : base.titlebarStyle || base.qStyle,
    composerStyle: ['rings', 'bars'].includes(raw.composerStyle) ? raw.composerStyle : base.composerStyle || base.qStyle,
    currency: ['USD', 'INR'].includes(raw.currency) ? raw.currency : base.currency,
    inrRate: clampNum(raw.inrRate, 1, 500, base.inrRate),
    showTitlebar: typeof raw.showTitlebar === 'boolean' ? raw.showTitlebar : base.showTitlebar,
    showComposer: typeof raw.showComposer === 'boolean' ? raw.showComposer : base.showComposer,
    showSpeed: typeof raw.showSpeed === 'boolean' ? raw.showSpeed : base.showSpeed,
    showThinkTime: typeof raw.showThinkTime === 'boolean' ? raw.showThinkTime : base.showThinkTime,
    showLastReply: typeof raw.showLastReply === 'boolean' ? raw.showLastReply : base.showLastReply,
    showChatCost: typeof raw.showChatCost === 'boolean' ? raw.showChatCost : base.showChatCost,
    showCtxChips: typeof raw.showCtxChips === 'boolean' ? raw.showCtxChips : base.showCtxChips,
    showPaceMarker: typeof raw.showPaceMarker === 'boolean' ? raw.showPaceMarker : base.showPaceMarker,
    paceOnRings: typeof raw.paceOnRings === 'boolean'
      ? raw.paceOnRings
      : (raw.showPaceMarker === false ? false : base.paceOnRings),
    paceOnBars: typeof raw.paceOnBars === 'boolean'
      ? raw.paceOnBars
      : (raw.showPaceMarker === false ? false : base.paceOnBars),
    showSubagents: typeof raw.showSubagents === 'boolean' ? raw.showSubagents : base.showSubagents,
    refreshMs: [2000, 3000, 5000, 10000].includes(Number(raw.refreshMs))
      ? Number(raw.refreshMs)
      : base.refreshMs,
    warnPct: Math.round(clampNum(raw.warnPct, 5, 80, base.warnPct)),
    critPct: Math.round(clampNum(raw.critPct, 1, 50, base.critPct)),
  };
}

function loadPrefs() {
  try {
    if (!existsSync(PREFS_PATH)) return { ...DEFAULT_PREFS };
    return normalizePrefs(JSON.parse(readFileSync(PREFS_PATH, 'utf8')), DEFAULT_PREFS);
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

function savePrefs(next) {
  try {
    mkdirSync(dirname(PREFS_PATH), { recursive: true });
    writeFileSync(PREFS_PATH, JSON.stringify(next, null, 2));
  } catch {}
}

let prefs = loadPrefs();
const collector = new MeterCollector({ dataDir: DATA_DIR });
const overlay = new CdpOverlay();
let overlayConnected = false;

function readPanelHtml() {
  return readFileSync(PANEL_HTML_PATH, 'utf8');
}

async function syncHostContextFromCdp() {
  try {
    const port = overlay.readPort();
    if (!port) {
      overlayConnected = false;
      collector.setHostContext({ selectedModel: '' });
      return;
    }
    const ok = await overlay.ensureConnected();
    overlayConnected = ok;
    if (!ok) {
      collector.setHostContext({ selectedModel: '' });
      return;
    }
    const res = await overlay.evaluate(
      'window.__agMeterReadHostContext ? window.__agMeterReadHostContext() : null'
    );
    const val = res?.result?.value;
    if (val) {
      collector.setHostContext({
        chatId: val.chatId || '',
        selectedModel: val.selectedModel || '',
      });
    }
  } catch {
    overlayConnected = false;
  }
}

async function getStatsPayload() {
  await syncHostContextFromCdp();
  try {
    const snap = await collector.collect();
    return {
      ...snap,
      prefs,
      overlayStatus: {
        connected: overlayConnected,
        debugPortActive: overlay.readPort() > 0,
      },
    };
  } catch (err) {
    return {
      ok: false,
      error: err?.message || 'Unable to reach Antigravity language server',
      updatedAt: Date.now(),
      prefs,
      overlayStatus: {
        connected: overlayConnected,
        debugPortActive: overlay.readPort() > 0,
      },
      quotaPools: [],
      activeChat: null,
      aggregates: {
        totals: { tokens: 0, costUsd: 0, cacheHitPct: 0, todayTokens: 0, todayCostUsd: 0, calls: 0, conversations: 0 },
        daily: [], weekly: [], monthly: [], all: [], byModel: [],
      },
      conversations: [],
    };
  }
}

function updatePrefs(body) {
  prefs = normalizePrefs(body || {}, prefs);
  savePrefs(prefs);
  if (collector.lastSnapshot) {
    overlay.push(collector.lastSnapshot, prefs).catch(() => {});
  }
  return { ok: true, prefs };
}

async function fetchLiveInrRate() {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 5000);
    const res = await fetch('https://open.er-api.com/v6/latest/USD', { signal: ctrl.signal });
    clearTimeout(t);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = await res.json();
    const rate = Number(j?.rates?.INR);
    if (!Number.isFinite(rate) || rate < 10) throw new Error('Invalid INR rate');
    prefs = normalizePrefs({ inrRate: Number(rate.toFixed(2)) }, prefs);
    savePrefs(prefs);
    return { ok: true, inrRate: prefs.inrRate, prefs };
  } catch (err) {
    return { ok: false, error: err?.message || 'Failed to fetch FX rate' };
  }
}

function relaunchWithDebugPort() {
  if (process.platform === 'darwin') {
    const logFile = join(DATA_DIR, 'relaunch.log');
    const lockFile = join(homedir(), 'Library', 'Application Support', 'Antigravity', 'SingletonLock');
    mkdirSync(DATA_DIR, { recursive: true });
    // Critical: strip ELECTRON_RUN_AS_NODE, NODE_*, and ANTIGRAVITY_* so Electron
    // opens as a normal GUI app instead of exiting immediately as a Node script.
    const cleanEnv = {
      HOME: process.env.HOME || homedir(),
      USER: process.env.USER || '',
      LOGNAME: process.env.LOGNAME || process.env.USER || '',
      SHELL: process.env.SHELL || '/bin/zsh',
      TMPDIR: process.env.TMPDIR || '/tmp',
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    };
    const script = [
      `echo "[$(date)] Starting relaunch with --remote-debugging-port=0" > "${logFile}"`,
      'sleep 0.5',
      'MAIN_PID="$(ps -axo pid,args | awk \'/\\/Applications\\/Antigravity\\.app\\/Contents\\/MacOS\\/Antigravity( |$)/ && !/awk/ {print $1; exit}\')"',
      `echo "MAIN_PID=$MAIN_PID" >> "${logFile}"`,
      `if [ -n "$MAIN_PID" ]; then kill -TERM "$MAIN_PID" 2>>"${logFile}" || true; fi`,
      'if [ -n "$MAIN_PID" ]; then for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do kill -0 "$MAIN_PID" 2>/dev/null || break; sleep 0.3; done; fi',
      'if [ -n "$MAIN_PID" ] && kill -0 "$MAIN_PID" 2>/dev/null; then kill -KILL "$MAIN_PID" 2>/dev/null || true; sleep 0.4; fi',
      `for i in 1 2 3 4 5 6 7 8 9 10; do [ ! -e "${lockFile}" ] && break; sleep 0.25; done`,
      'sleep 0.4',
      `/usr/bin/open -n -a "/Applications/Antigravity.app" --args --remote-debugging-port=0 >> "${logFile}" 2>&1`,
      `echo "[$(date)] open exit=$?" >> "${logFile}"`,
      'sleep 2',
      'NEW_PID="$(ps -axo pid,args | awk \'/\\/Applications\\/Antigravity\\.app\\/Contents\\/MacOS\\/Antigravity( |$)/ && !/awk/ {print $1; exit}\')"',
      `echo "[$(date)] NEW_PID=$NEW_PID" >> "${logFile}"`,
      `if [ -z "$NEW_PID" ]; then /usr/bin/open -a "/Applications/Antigravity.app" --args --remote-debugging-port=0 >> "${logFile}" 2>&1; echo "[$(date)] retry exit=$?" >> "${logFile}"; fi`,
    ].join('\n');
    const child = spawn('/bin/sh', ['-c', script], {
      detached: true,
      stdio: 'ignore',
      env: cleanEnv,
    });
    child.unref();
    return { ok: true, logFile };
  }
  return {
    ok: false,
    error: 'Automatic relaunch is currently supported on macOS only.',
  };
}

let overlayBusy = false;
async function tickOverlay() {
  if (overlayBusy) return;
  overlayBusy = true;
  try {
    await syncHostContextFromCdp();
    const snap = await collector.collect();
    if (overlay.readPort() > 0) {
      overlayConnected = await overlay.push(snap, prefs);
    } else {
      overlayConnected = false;
    }
  } catch {
  } finally {
    overlayBusy = false;
  }
}

const isPreview = process.argv.includes('--preview');

if (isPreview) {
  const portIdx = process.argv.indexOf('--preview');
  const port = Number(process.argv[portIdx + 1]) || 8799;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${port}`);
    if (url.pathname === '/api/stats') {
      const payload = await getStatsPayload();
      res.writeHead(200, { 'Content-Type': 'application/json', ...NO_STORE });
      res.end(JSON.stringify(payload));
      return;
    }
    if (url.pathname === '/api/prefs' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json', ...NO_STORE });
        res.end(JSON.stringify(updatePrefs(body ? JSON.parse(body) : {})));
      });
      return;
    }
    if (url.pathname === '/api/fx' && req.method === 'POST') {
      const out = await fetchLiveInrRate();
      res.writeHead(200, { 'Content-Type': 'application/json', ...NO_STORE });
      res.end(JSON.stringify(out));
      return;
    }
    if (url.pathname === '/api/reset-cache' && req.method === 'POST') {
      collector.resetCache();
      res.writeHead(200, { 'Content-Type': 'application/json', ...NO_STORE });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (url.pathname === '/api/relaunch-debug' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json', ...NO_STORE });
      res.end(JSON.stringify(relaunchWithDebugPort()));
      return;
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...NO_STORE });
      res.end(readPanelHtml());
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });
  server.listen(port, '127.0.0.1', () => {
    console.log(`[antigravity-meter] preview listening on http://127.0.0.1:${port}`);
  });
} else {
  const { SidecarApp, Response } = await import('sidecar_sdk');
  const app = new SidecarApp();

  app.page('/', () => new Response(readPanelHtml(), {
    contentType: 'text/html; charset=utf-8',
    headers: NO_STORE,
  }));

  app.api('/api/stats', async () => {
    const payload = await getStatsPayload();
    if (overlay.readPort() > 0) {
      overlay.push(payload, prefs).then((ok) => { overlayConnected = ok; }).catch(() => {});
    }
    return new Response(JSON.stringify(payload), {
      contentType: 'application/json',
      headers: NO_STORE,
    });
  }, 'GET');

  app.api('/api/prefs', async (data) => updatePrefs(data || {}), 'POST');
  app.api('/api/fx', async () => fetchLiveInrRate(), 'POST');
  app.api('/api/reset-cache', async () => {
    collector.resetCache();
    return { ok: true };
  }, 'POST');
  app.api('/api/relaunch-debug', async () => relaunchWithDebugPort(), 'POST');

  await app.run();
  setTimeout(() => tickOverlay(), 500);
  setInterval(() => tickOverlay(), 3000);
}
