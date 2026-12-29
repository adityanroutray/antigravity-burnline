/**
 * Antigravity Meter — local telemetry collector.
 * - Live quota, selected model & active sessions from loopback Antigravity RPC.
 * - Full conversation index from ~/.gemini/antigravity/conversation_summaries.db (node:sqlite, read-only).
 * - Persistent compact history cache (history-cache.json) for fast polling.
 * - Cost-weighted (% per $) burn estimates alongside exact % remaining & reset times.
 */

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const WINDOW_5H_MS = 5 * 60 * 60 * 1000;
const WINDOW_WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const MIN_SPEED_DURATION_SEC = 0.5;
const MIN_ESTIMATE_USED_PCT = 2;
const MAX_HISTORY_CONVS = 250;
const BACKFILL_BATCH = 10;
const FETCH_RETRY_MS = 60_000;
// 15 min so buckets line up with local midnight in every timezone (e.g. IST is UTC+5:30).
const STEP_BUCKET_MS = 15 * 60_000;
const CACHE_VERSION = 3;

// Public per-1M-token API reference prices (USD) for rough cost estimation.
const PRICING_RULES = [
  { match: /helium|hydrogen/i, input: 1.5, cache: 0.075, output: 7.5 },
  { match: /neon/i, input: 3.0, cache: 0.15, output: 15.0 },
  { match: /carbon|argon/i, input: 4.0, cache: 0.2, output: 20.0 },
  { match: /flash/i, input: 0.5, cache: 0.05, output: 3.0 },
  { match: /gemini.*pro/i, input: 2.0, cache: 0.2, output: 12.0 },
  { match: /opus/i, input: 5.0, cache: 0.5, output: 25.0 },
  { match: /sonnet/i, input: 3.0, cache: 0.3, output: 15.0 },
  { match: /haiku/i, input: 0.8, cache: 0.08, output: 4.0 },
  { match: /gpt-5|o3|o4/i, input: 2.5, cache: 0.25, output: 10.0 },
];
const FALLBACK_PRICE = { input: 1.5, cache: 0.075, output: 7.5 };

const CTX_COLORS = {
  'Chat Messages': '#0A84FF',
  Tools: '#5E5CE6',
  Skills: '#30D158',
  System: '#8E8E93',
  'System Prompt': '#8E8E93',
  Subagents: '#FF9F0A',
  Rules: '#BF5AF2',
  Plugins: '#64D2FF',
  'Mcp Tools': '#FF375F',
};

function getPrice(modelName) {
  const key = String(modelName || '');
  for (const rule of PRICING_RULES) {
    if (rule.match.test(key)) return rule;
  }
  return FALLBACK_PRICE;
}

function estimateCostUsd(modelName, inputTokens, cacheReadTokens, outputTokens) {
  const p = getPrice(modelName);
  return (
    (Math.max(0, inputTokens) * p.input +
      Math.max(0, cacheReadTokens) * p.cache +
      Math.max(0, outputTokens) * p.output) /
    1_000_000
  );
}

function parseDurationSec(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw !== 'string') return null;
  const m = raw.trim().match(/^([0-9]+(?:\.[0-9]+)?)s$/);
  return m ? Number(m[1]) : null;
}

const MIN_VALID_TS_MS = Date.UTC(2020, 0, 1);

function parseIsoMs(raw) {
  if (!raw) return 0;
  const normalized =
    typeof raw === 'string' && /^\d{4}-\d{2}-\d{2} /.test(raw) ? raw.replace(' ', 'T') : raw;
  const t = Date.parse(normalized);
  // Reject Go zero timestamps (0001-01-01) and bogus pre-2020 epochs
  return Number.isFinite(t) && t >= MIN_VALID_TS_MS ? t : 0;
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function cleanModelLabel(chatModel) {
  return (
    chatModel?.modelDisplayName ||
    chatModel?.responseModel ||
    chatModel?.usage?.model ||
    chatModel?.model ||
    'Unknown'
  );
}

function shortModelKey(raw) {
  return String(raw || 'unknown')
    .trim()
    .replace(/^gemini-4-/, 'gemini-')
    .replace(/\s+\([^)]+\)$/, '')
    .trim();
}

function toDayKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function toMonthKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function toWeekStartKey(ms) {
  const d = new Date(ms);
  const day = (d.getDay() + 6) % 7;
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - day);
  return toDayKey(d.getTime());
}

function safeReadJson(path, fallback) {
  try {
    if (!existsSync(path)) return fallback;
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

function safeWriteJson(path, obj) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(obj));
  } catch {}
}

function clampPct(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, n));
}

function fmtRateVal(v) {
  if (!Number.isFinite(v)) return '0';
  return v >= 10 || Math.abs(v - Math.round(v)) < 0.05 ? String(Math.round(v)) : v.toFixed(1);
}

function fmtDur(ms) {
  const totalMins = Math.max(0, Math.round(ms / 60_000));
  if (totalMins < 60) return `${totalMins}m`;
  const days = Math.floor(totalMins / 1440);
  const hrs = Math.floor((totalMins % 1440) / 60);
  const mins = totalMins % 60;
  if (days > 0) return hrs > 0 ? `${days}d ${hrs}h` : `${days}d`;
  return mins > 0 ? `${hrs}h ${mins}m` : `${hrs}h`;
}

const SAMPLE_MAX_AGE_MS = 26 * 3600_000;
const SAMPLE_MIN_STEP_MS = 5 * 60_000;
const SAMPLE_RESET_JUMP_MS = 10 * 60_000;
// 26h at one sample per 5 min is ~312, so thinning always brings the list back under this.
const SAMPLE_MAX_COUNT = 400;
const RATE_WINDOW_MS = 2 * 3600_000;
const WK_DAY_WINDOW_MS = 24 * 3600_000;
const RATE_MIN_SPAN_MS = 15 * 60_000;

export function recordQuotaSample(samples, nowMs, remPct, resetMs) {
  const rem = clampPct(remPct);
  const rMs = Number(resetMs) || 0;
  let list = Array.isArray(samples) ? samples.filter((s) => s && Number.isFinite(s.t) && Number.isFinite(s.rem)) : [];
  if (list.length > 0 && Math.abs((Number(list[list.length - 1].resetMs) || 0) - rMs) > SAMPLE_RESET_JUMP_MS) {
    list = [];
  }
  list = list.filter((s) => nowMs - s.t <= SAMPLE_MAX_AGE_MS && s.t <= nowMs + 60_000);
  const last = list[list.length - 1];
  // Clear pre-refill samples if Antigravity refills quota upward without shifting resetTime.
  if (last && rem > last.rem + 2) {
    list = [];
  }
  const prev = list[list.length - 1];
  if (!prev || Math.abs(prev.rem - rem) >= 0.05 || nowMs - prev.t >= SAMPLE_MIN_STEP_MS) {
    list.push({ t: nowMs, rem, resetMs: rMs });
  }
  // Thin to one sample per 5 min instead of dropping the oldest, so the 24h window stays covered.
  if (list.length > SAMPLE_MAX_COUNT) {
    let keptT = -Infinity;
    list = list.filter((s, i) => {
      if (i !== list.length - 1 && s.t - keptT < SAMPLE_MIN_STEP_MS) return false;
      keptT = s.t;
      return true;
    });
  }
  return list;
}

export function computeDailyUsedPct(samples, nowMs, resetMs) {
  if (!Array.isArray(samples) || samples.length < 2) return null;
  const rMs = Number(resetMs) || 0;
  const daySamples = samples.filter(
    (s) =>
      s &&
      Number.isFinite(s.t) &&
      Number.isFinite(s.rem) &&
      nowMs - s.t <= WK_DAY_WINDOW_MS &&
      s.t <= nowMs + 60_000 &&
      Math.abs((Number(s.resetMs) || 0) - rMs) <= SAMPLE_RESET_JUMP_MS
  );
  if (daySamples.length < 2) return null;
  const oldest = daySamples[0];
  const latest = daySamples[daySamples.length - 1];
  if (latest.t - oldest.t < RATE_MIN_SPAN_MS) return null;
  return Math.max(0, oldest.rem - latest.rem);
}

export function computeRecentBurnRate(samples, nowMs, resetMs) {
  if (!Array.isArray(samples) || samples.length < 2) return null;
  const rMs = Number(resetMs) || 0;
  const recent = samples.filter(
    (s) =>
      s &&
      Number.isFinite(s.t) &&
      Number.isFinite(s.rem) &&
      nowMs - s.t <= RATE_WINDOW_MS &&
      s.t <= nowMs + 60_000 &&
      Math.abs((Number(s.resetMs) || 0) - rMs) <= SAMPLE_RESET_JUMP_MS
  );
  if (recent.length < 2) return null;
  const oldest = recent[0];
  const latest = recent[recent.length - 1];
  const spanMs = nowMs - oldest.t;
  if (spanMs < RATE_MIN_SPAN_MS) return null;
  const deltaUsed = oldest.rem - latest.rem;
  if (deltaUsed <= 0.05) return 0;
  return deltaUsed / (spanMs / 3600_000);
}

function formatSafePace(usablePct, remMs, is5h, cappedByWeekly) {
  if (remMs <= 0) return 'Resetting soon';
  if (usablePct <= 0.1) return 'Wait for reset';
  const suffix = cappedByWeekly ? ' (Weekly)' : '';
  const hrsLeft = remMs / 3600_000;
  if (hrsLeft < 1) {
    const mins = Math.max(1, Math.round(remMs / 60_000));
    return `~${Math.round(usablePct)}% left in ${mins}m${suffix}`;
  }
  if (is5h) {
    return `~${Math.round(usablePct / hrsLeft)}% / hr${suffix}`;
  }
  const daysLeft = remMs / 86_400_000;
  return daysLeft >= 1
    ? `~${(usablePct / daysLeft).toFixed(1)}% / day`
    : `~${(usablePct / hrsLeft).toFixed(1)}% / hr`;
}

function computeLiveMetrics(b, usablePct, remMs, is5h) {
  const resetMs = Number(b?.resetMs) || 0;
  const rem = clampPct(b?.remainingPct);
  const hrsLeft = remMs / 3600_000;
  const daysLeft = remMs / 86_400_000;

  // Weekly (>=1d left): compare actual % used in the last 24h directly against safe % / day (never 2h × 24!).
  if (!is5h && daysLeft >= 1) {
    const safePerDay = daysLeft > 0 ? usablePct / daysLeft : 0;
    const elapsedDays = Math.max(0, (WINDOW_WEEK_MS - remMs) / 86_400_000);
    let used24h = null;
    if (b?.usedLast24hPct != null && Number.isFinite(Number(b.usedLast24hPct))) {
      used24h = Math.max(0, Number(b.usedLast24hPct));
    } else if (elapsedDays <= 1 && resetMs > 0) {
      used24h = 100 - rem;
    }
    if (used24h === null) {
      return {
        actualRatePerHr: null,
        burnRatio: null,
        liveBurnLabel: 'Measuring…',
        liveBurnTone: 'muted',
        runwayLabel: '—',
        runwayTone: 'muted',
      };
    }
    if (used24h <= 0.05) {
      return {
        actualRatePerHr: 0,
        burnRatio: 0,
        liveBurnLabel: 'Idle',
        liveBurnTone: 'muted',
        runwayLabel: 'Lasts past reset',
        runwayTone: 'green',
      };
    }
    const burnRatio = safePerDay > 0 ? used24h / safePerDay : 99;
    const liveBurnLabel = burnRatio > 1.5 ? 'Bleeding' : burnRatio > 1.15 ? 'Burning' : 'Normal';
    const liveBurnTone = burnRatio > 1.5 ? 'red' : burnRatio > 1.15 ? 'amber' : 'green';
    return {
      actualRatePerHr: used24h / 24,
      burnRatio,
      liveBurnLabel,
      liveBurnTone,
      runwayLabel: burnRatio > 1.02 ? `Dry in ${fmtDur((usablePct / used24h) * 86_400_000)}` : 'Lasts past reset',
      runwayTone: burnRatio > 1.5 ? 'red' : burnRatio > 1.02 ? 'amber' : 'green',
    };
  }

  if (remMs <= 0) {
    return {
      actualRatePerHr: 0,
      burnRatio: 0,
      liveBurnLabel: 'Idle',
      liveBurnTone: 'muted',
      runwayLabel: '—',
      runwayTone: 'muted',
    };
  }

  const safeRatePerHr = usablePct / Math.max(1 / 60, hrsLeft);

  let actualRatePerHr = null;
  if (b?.recentBurnRatePerHr != null && Number.isFinite(Number(b.recentBurnRatePerHr))) {
    actualRatePerHr = Math.max(0, Number(b.recentBurnRatePerHr));
  } else if (is5h && resetMs > 0) {
    const elapsedMs = Math.max(0, WINDOW_5H_MS - remMs);
    const used = 100 - rem;
    if (elapsedMs >= RATE_MIN_SPAN_MS || used >= 10) {
      actualRatePerHr = used / Math.max(RATE_MIN_SPAN_MS / 3600_000, elapsedMs / 3600_000);
    }
  }

  if (actualRatePerHr === null) {
    return {
      actualRatePerHr: null,
      burnRatio: null,
      liveBurnLabel: 'Measuring…',
      liveBurnTone: 'muted',
      runwayLabel: '—',
      runwayTone: 'muted',
    };
  }
  if (actualRatePerHr <= 0.05) {
    return {
      actualRatePerHr: 0,
      burnRatio: 0,
      liveBurnLabel: 'Idle',
      liveBurnTone: 'muted',
      runwayLabel: 'Lasts past reset',
      runwayTone: 'green',
    };
  }

  const burnRatio = safeRatePerHr > 0 ? actualRatePerHr / safeRatePerHr : 99;
  const liveBurnLabel = burnRatio > 1.5 ? 'Bleeding' : burnRatio > 1.15 ? 'Burning' : 'Normal';
  const liveBurnTone = burnRatio > 1.5 ? 'red' : burnRatio > 1.15 ? 'amber' : 'green';

  const dryMs = (usablePct / actualRatePerHr) * 3600_000;
  const runsDryEarly = remMs > 0 && dryMs < remMs * 0.98;
  const runwayLabel = runsDryEarly
    ? `Dry in ${fmtDur(dryMs)} (${fmtDur(remMs - dryMs)} early)`
    : 'Lasts past reset';
  const runwayTone = runsDryEarly ? (burnRatio > 1.5 ? 'red' : 'amber') : 'green';

  return { actualRatePerHr, burnRatio, liveBurnLabel, liveBurnTone, runwayLabel, runwayTone };
}

export function computePoolRatioFromSamples(b5Samples, wkSamples) {
  if (!Array.isArray(b5Samples) || !Array.isArray(wkSamples) || b5Samples.length < 2 || wkSamples.length < 2) {
    return null;
  }
  // Find earliest and latest timestamps that exist in both series (within 2 min tolerance).
  const match = (arr, t) => {
    let best = null;
    let bestDiff = 2 * 60_000;
    for (const s of arr) {
      if (!s || !Number.isFinite(s.t) || !Number.isFinite(s.rem)) continue;
      const d = Math.abs(s.t - t);
      if (d <= bestDiff) {
        bestDiff = d;
        best = s;
      }
    }
    return best;
  };
  let start5 = null;
  let startW = null;
  let end5 = null;
  let endW = null;
  for (const s5 of b5Samples) {
    const sw = match(wkSamples, s5.t);
    if (!sw) continue;
    if (!start5) {
      start5 = s5;
      startW = sw;
    }
    end5 = s5;
    endW = sw;
  }
  if (!start5 || !end5 || start5.t >= end5.t) return null;
  if (Math.abs((Number(start5.resetMs) || 0) - (Number(end5.resetMs) || 0)) > SAMPLE_RESET_JUMP_MS) return null;
  if (Math.abs((Number(startW.resetMs) || 0) - (Number(endW.resetMs) || 0)) > SAMPLE_RESET_JUMP_MS) return null;
  const d5 = start5.rem - end5.rem;
  const dW = startW.rem - endW.rem;
  if (dW < 1 || d5 < 2) return null;
  return Math.max(1, d5 / dW);
}

export function computeBurnline(b, weeklyBucket = null) {
  const rem = clampPct(b?.remainingPct);
  const is5h = b?.window === '5h';
  const resetMs = Number(b?.resetMs) || 0;
  const remMs = Number(b?.remainingMs) || 0;
  const wkRem = weeklyBucket ? clampPct(weeklyBucket.remainingPct) : null;

  // Prefer exact overlapping % drop ratio (Δ5h ÷ Δwk); fall back to cost ratio only if measured.
  let ratio = null;
  let wkCapIn5hPctRaw = null;
  let wkCapIn5hPct = null;
  if (is5h && wkRem != null) {
    const directRatio = Number(b?.poolRatio);
    if (Number.isFinite(directRatio) && directRatio >= 1) {
      ratio = directRatio;
    } else {
      const wkFullUsd = Number(weeklyBucket.estFullCostUsd);
      const b5FullUsd = Number(b?.estFullCostUsd);
      if (wkFullUsd > 0 && b5FullUsd > 0) {
        ratio = Math.max(1, wkFullUsd / b5FullUsd);
      }
    }
    if (ratio != null) {
      wkCapIn5hPctRaw = wkRem * ratio;
      wkCapIn5hPct = clampPct(wkCapIn5hPctRaw);
    }
  }

  let weeklyFitLabel = null;
  let weeklyFitTone = null;
  if (is5h && wkRem != null) {
    if (wkRem <= 0.1) {
      weeklyFitLabel = '0 left';
      weeklyFitTone = 'red';
    } else if (wkCapIn5hPctRaw != null) {
      const burstsLeft = wkCapIn5hPctRaw / 100;
      weeklyFitLabel = `~${burstsLeft.toFixed(1)} left`;
      weeklyFitTone = burstsLeft < 1 ? 'red' : burstsLeft < 2 ? 'amber' : 'green';
    }
  }

  if (is5h && wkRem != null && wkRem <= 0.1) {
    return {
      status: 'blocked',
      tone: 'red',
      targetPct: 0,
      deltaPct: 0,
      label: 'Weekly empty',
      safePace: 'Wait for Weekly',
      actualRatePerHr: null,
      burnRatio: null,
      liveBurnLabel: 'Blocked',
      liveBurnTone: 'red',
      runwayLabel: 'Wait for Weekly',
      runwayTone: 'red',
      weeklyFitLabel,
      weeklyFitTone,
    };
  }

  if (is5h && resetMs <= 0 && rem >= 99.9) {
    return {
      status: 'ready',
      tone: 'green',
      targetPct: 100,
      deltaPct: 0,
      label: 'Not started',
      safePace: 'Starts on first msg',
      actualRatePerHr: 0,
      burnRatio: 0,
      liveBurnLabel: 'Idle',
      liveBurnTone: 'muted',
      runwayLabel: '—',
      runwayTone: 'muted',
      weeklyFitLabel,
      weeklyFitTone,
    };
  }

  if (is5h && wkCapIn5hPct != null && wkCapIn5hPct < rem) {
    const live = computeLiveMetrics(b, wkCapIn5hPct, remMs, true);
    return {
      status: 'capped',
      tone: wkRem < 25 ? 'red' : 'amber',
      targetPct: wkCapIn5hPct,
      deltaPct: 0,
      label: `Weekly low (${Math.round(wkRem)}%)`,
      safePace: formatSafePace(wkCapIn5hPct, remMs, true, true),
      ...live,
      weeklyFitLabel,
      weeklyFitTone,
    };
  }

  const rawExpected = clampPct(b?.expectedRemainingPct);
  const targetPct = is5h && wkCapIn5hPct != null ? Math.min(rawExpected, wkCapIn5hPct) : rawExpected;
  const deltaPct = targetPct - rem;
  const usablePct = is5h && wkCapIn5hPct != null ? Math.min(rem, wkCapIn5hPct) : rem;
  const live = computeLiveMetrics(b, usablePct, remMs, is5h);

  let status = 'on_track';
  let tone = 'green';
  let label = 'On track';
  if (deltaPct > 20) {
    status = 'too_fast';
    tone = 'red';
    label = `Too fast (${Math.round(deltaPct)}% ahead)`;
  } else if (deltaPct > 10) {
    status = 'fast';
    tone = 'amber';
    label = `Fast (${Math.round(deltaPct)}% ahead)`;
  } else if (deltaPct < 0) {
    const extra = Math.round(-deltaPct);
    if (extra > 10) {
      status = 'plenty';
      tone = 'blue';
      label = `Plenty left (${extra}%)`;
    } else if (extra > 0) {
      status = 'spare';
      tone = 'blue';
      label = `${extra}% left`;
    }
  }

  return {
    status,
    tone,
    targetPct,
    deltaPct,
    label,
    safePace: formatSafePace(usablePct, remMs, is5h, false),
    ...live,
    weeklyFitLabel,
    weeklyFitTone,
  };
}

export class MeterCollector {
  constructor({ lsAddr, csrfToken, timeoutMs = 5000, dataDir } = {}) {
    this.lsAddr = lsAddr || process.env.ANTIGRAVITY_LS_ADDRESS || '';
    this.csrfToken = csrfToken || process.env.ANTIGRAVITY_CSRF_TOKEN || '';
    this.timeoutMs = timeoutMs;
    this.geminiBase = join(homedir(), '.gemini', 'antigravity');
    this.summariesDbPath = join(this.geminiBase, 'conversation_summaries.db');
    this.dataDir =
      dataDir ||
      process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ||
      join(this.geminiBase, 'sidecar_data', 'antigravity-meter');
    this.cachePath = join(this.dataDir, 'history-cache.json');
    this.quotaHistoryPath = join(this.dataDir, 'quota-history.json');
    this.cache = new Map();
    this.quotaHistory = {};
    this.quotaRatios = {};
    this.quotaHistoryDirty = false;
    this.lastQuotaHistorySaveMs = 0;
    this.failedKeys = new Map();
    this.cacheDirty = false;
    this.lastSnapshot = null;
    this.preferredChatId = '';
    this.uiSelectedModel = '';
    this.loadCache();
  }

  setHostContext({ chatId, selectedModel } = {}) {
    if (typeof chatId === 'string') this.preferredChatId = chatId.trim();
    if (typeof selectedModel === 'string') this.uiSelectedModel = selectedModel.trim();
  }

  readCompactionState(cascadeId) {
    if (!cascadeId) return { compacted: false };
    const p = join(this.geminiBase, 'brain', cascadeId, '.system_generated', 'logs', 'transcript.jsonl');
    let fd;
    try {
      if (!existsSync(p)) return { compacted: false };
      const st = statSync(p);
      if (!st.size) return { compacted: false };
      const readLen = Math.min(st.size, 256 * 1024);
      const start = Math.max(0, st.size - readLen);
      const buf = Buffer.allocUnsafe(readLen);
      fd = openSync(p, 'r');
      const bytesRead = readSync(fd, buf, 0, readLen, start);
      const lines = buf.toString('utf8', 0, bytesRead).split(/\r?\n/);
      if (start > 0) lines.shift();

      let lastCheckpoint = null;
      let lastPlannerStep = -1;
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const line = lines[i];
        if (!line || (!line.includes('"CHECKPOINT"') && !line.includes('"PLANNER_RESPONSE"'))) continue;
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        const idx = Number(row?.step_index);
        if (!Number.isFinite(idx)) continue;
        if (row.type === 'PLANNER_RESPONSE' && lastPlannerStep < 0) {
          lastPlannerStep = idx;
          if (lastCheckpoint) break;
        } else if (row.type === 'CHECKPOINT' && row.status === 'DONE' && !lastCheckpoint) {
          lastCheckpoint = { step: idx, createdAt: row.created_at || '' };
          if (lastPlannerStep >= 0) break;
        }
      }
      if (lastCheckpoint && lastCheckpoint.step > lastPlannerStep) {
        return {
          compacted: true,
          checkpointStep: lastCheckpoint.step,
          compactedAt: lastCheckpoint.createdAt,
        };
      }
      return { compacted: false };
    } catch {
      return { compacted: false };
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch {}
      }
    }
  }

  resetCache() {
    // Mark every chat stale but keep its last known numbers until the re-fetch lands,
    // so totals don't collapse to the first batch while history backfills.
    for (const entry of this.cache.values()) entry.key = '';
    this.failedKeys.clear();
    this.cacheDirty = false;
    try {
      if (existsSync(this.cachePath)) rmSync(this.cachePath, { force: true });
    } catch {}
  }

  loadCache() {
    const raw = safeReadJson(this.cachePath, null);
    if (raw?.v === CACHE_VERSION && raw.entries) {
      for (const [id, entry] of Object.entries(raw.entries)) {
        if (entry?.key && entry?.parsed) this.cache.set(id, entry);
      }
    }
    const qRaw = safeReadJson(this.quotaHistoryPath, null);
    if (qRaw && typeof qRaw === 'object') {
      if (qRaw.buckets) this.quotaHistory = qRaw.buckets;
      if (qRaw.ratios) this.quotaRatios = qRaw.ratios;
    }
  }

  saveQuotaHistory(nowMs) {
    if (!this.quotaHistoryDirty && nowMs - this.lastQuotaHistorySaveMs < 60_000) return;
    if (!this.quotaHistoryDirty) return;
    this.quotaHistoryDirty = false;
    this.lastQuotaHistorySaveMs = nowMs;
    safeWriteJson(this.quotaHistoryPath, { v: 1, savedAt: nowMs, buckets: this.quotaHistory, ratios: this.quotaRatios });
  }

  saveCache() {
    if (!this.cacheDirty) return;
    this.cacheDirty = false;
    const entries = {};
    for (const [id, entry] of this.cache.entries()) entries[id] = entry;
    safeWriteJson(this.cachePath, { v: CACHE_VERSION, savedAt: Date.now(), entries });
  }

  async rpc(method, body = {}) {
    if (!this.lsAddr || !this.csrfToken) {
      throw new Error('Missing ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN');
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
    try {
      const res = await fetch(
        `http://${this.lsAddr}/exa.language_server_pb.LanguageServerService/${method}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-codeium-csrf-token': this.csrfToken,
          },
          body: JSON.stringify(body),
          signal: ctrl.signal,
        }
      );
      if (!res.ok) throw new Error(`${method} returned HTTP ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  resolveSelectedModelFromUserStatus(userRes) {
    const cfg = userRes?.userStatus?.cascadeModelConfigData;
    const overrideId = cfg?.defaultOverrideModelConfig?.modelOrAlias?.model || '';
    const configs = Array.isArray(cfg?.clientModelConfigs) ? cfg.clientModelConfigs : [];
    if (overrideId) {
      const match = configs.find((m) => m?.modelOrAlias?.model === overrideId);
      if (match?.label) return { id: overrideId, label: match.label };
    }
    return null;
  }

  resolvePoolFamily(name, desc = '') {
    const txt = `${name} ${desc}`.toLowerCase();
    if (/claude|anthropic|opus|sonnet|haiku|gpt|openai/.test(txt)) return 'claude';
    if (/\bargon\b/.test(txt)) return 'argon';
    if (/\bcarbon\b/.test(txt)) return 'carbon';
    if (/\bneon\b/.test(txt)) return 'neon';
    if (/gemini|helium|hydrogen|flash/.test(txt)) return 'gemini';
    return 'other';
  }

  resolveModelFamily(modelName = '') {
    const m = String(modelName || '').toLowerCase();
    if (/claude|opus|sonnet|haiku|gpt|o3|o4/.test(m)) return 'claude';
    if (/\bargon\b/.test(m)) return 'argon';
    if (/\bcarbon\b/.test(m)) return 'carbon';
    if (/\bneon\b/.test(m)) return 'neon';
    if (/gemini|helium|hydrogen|flash|pro/.test(m)) return 'gemini';
    return 'other';
  }

  poolShortPrefix(pool) {
    const f = pool?.family || this.resolvePoolFamily(pool?.name || '');
    if (f === 'claude') return 'C';
    if (f === 'argon') return 'A';
    if (f === 'carbon') return 'Ca';
    if (f === 'neon') return 'N';
    if (f === 'gemini') return 'G';
    return '';
  }

  extractListedModels(description = '') {
    const m = String(description || '').match(/models within this group\s*:\s*([^\n.]+)/i);
    if (!m) return [];
    return m[1]
      .split(/,| and /i)
      .map((s) => s.trim())
      .filter(Boolean);
  }

  matchPoolForModel(pools, modelName) {
    if (!pools.length) {
      return { poolIndex: -1, matched: false, reason: 'no_pools', poolName: '', prefix: '' };
    }
    const cleanModel = String(modelName || '')
      .toLowerCase()
      .replace(/\s*\([^)]*\)\s*/g, ' ')
      .replace(/\b(extra high|xhigh|high|medium|low|thinking|preview)\b/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    // 1. Exact/substring match against pool's advertised model list (future-proof for any plan/model)
    for (let i = 0; i < pools.length; i += 1) {
      const listed = pools[i].models || [];
      const hit = listed.some((lm) => {
        const l = lm.toLowerCase().trim();
        return l && (cleanModel.includes(l) || l.includes(cleanModel));
      });
      if (hit) {
        return {
          poolIndex: i,
          matched: true,
          reason: 'listed_model',
          poolName: pools[i].name,
          prefix: pools[i].shortPrefix,
        };
      }
    }

    // 2. Family match — only auto-match if the pool didn't explicitly exclude this model
    const modelFamily = this.resolveModelFamily(modelName);
    for (let i = 0; i < pools.length; i += 1) {
      const p = pools[i];
      const hasExplicitList = (p.models || []).length > 0;
      if (p.family === modelFamily && !hasExplicitList) {
        return {
          poolIndex: i,
          matched: true,
          reason: 'family',
          poolName: p.name,
          prefix: p.shortPrefix,
        };
      }
    }

    // 3. Fallback honestly to first available pool, explicitly flagged as unmatched
    return {
      poolIndex: 0,
      matched: false,
      reason: 'no_separate_pool',
      poolName: pools[0].name,
      prefix: pools[0].shortPrefix,
      selectedModel: modelName,
    };
  }

  readSummariesIndex(liveSummaries) {
    const merged = new Map();

    if (existsSync(this.summariesDbPath)) {
      let db;
      try {
        db = new DatabaseSync(this.summariesDbPath, { readOnly: true });
        const rows = db
          .prepare(
            `SELECT conversation_id, title, step_count, last_modified_time,
                    status, agent_name, parent_conversation_id, last_user_input_time
             FROM conversation_summaries
             ORDER BY last_modified_time DESC
             LIMIT ?`
          )
          .all(MAX_HISTORY_CONVS);

        for (const r of rows) {
          const id = r.conversation_id;
          if (!id) continue;
          const isSubagent = Boolean(r.parent_conversation_id);
          const cleanTitle =
            String(r.title || '').trim() ||
            (isSubagent
              ? `Subagent${r.agent_name ? ` · ${r.agent_name}` : ''} (${id.slice(0, 6)})`
              : `Chat ${id.slice(0, 8)}`);
          merged.set(id, {
            id,
            title: cleanTitle,
            stepCount: num(r.step_count),
            lastModifiedTime: r.last_modified_time || '',
            lastModifiedMs: parseIsoMs(r.last_modified_time),
            createdTime: r.last_user_input_time || r.last_modified_time || '',
            status: r.status || 'CASCADE_RUN_STATUS_IDLE',
            isSubagent,
            parentId: r.parent_conversation_id || '',
          });
        }
      } catch {
        // Fallback silently to live RPC summaries
      } finally {
        try { db?.close(); } catch {}
      }
    }

    for (const [id, s] of Object.entries(liveSummaries || {})) {
      const prev = merged.get(id);
      const isSubagent = Boolean(s?.parentConversationId || prev?.isSubagent);
      merged.set(id, {
        id,
        title: String(s?.summary || prev?.title || `Chat ${id.slice(0, 8)}`).trim(),
        stepCount: num(s?.stepCount || prev?.stepCount),
        lastModifiedTime: s?.lastModifiedTime || prev?.lastModifiedTime || '',
        lastModifiedMs: parseIsoMs(s?.lastModifiedTime) || prev?.lastModifiedMs || 0,
        createdTime: s?.createdTime || prev?.createdTime || s?.lastModifiedTime || '',
        status: s?.status || prev?.status || 'CASCADE_RUN_STATUS_IDLE',
        isSubagent,
        parentId: s?.parentConversationId || prev?.parentId || '',
      });
    }

    return [...merged.values()]
      .sort((a, b) => b.lastModifiedMs - a.lastModifiedMs)
      .slice(0, MAX_HISTORY_CONVS);
  }

  parseGeneratorMetadata(cascadeId, summary, rawList) {
    const lastMs = summary.lastModifiedMs || Date.now();
    const createdMs = parseIsoMs(summary.createdTime) || lastMs;
    const spanMs = Math.max(0, lastMs - Math.min(createdMs, lastMs));
    const totalItems = Array.isArray(rawList) ? rawList.length : 0;

    let inputTokens = 0;
    let cacheReadTokens = 0;
    let outputTokens = 0;
    let thinkingTokens = 0;
    let responseTokens = 0;
    let costUsd = 0;
    let speedTokSum = 0;
    let speedSecSum = 0;
    let ttftSum = 0;
    let ttftCount = 0;

    const steps = [];
    const byModel = new Map();

    for (let i = 0; i < totalItems; i += 1) {
      const cm = rawList[i]?.chatModel;
      if (!cm) continue;

      const u = cm.usage || {};
      const inTok = num(u.inputTokens);
      const cacheTok = num(u.cacheReadTokens || u.cachedInputTokens);
      const outTok = num(u.outputTokens);
      const thinkTok = num(u.thinkingOutputTokens);
      const respTok =
        u.responseOutputTokens != null
          ? num(u.responseOutputTokens)
          : Math.max(0, outTok - thinkTok);

      const modelRaw = cm.responseModel || u.model || cm.model || '';
      const modelLabel = cleanModelLabel(cm);
      const modelKey = shortModelKey(modelLabel);
      const stepCost = estimateCostUsd(modelRaw || modelLabel, inTok, cacheTok, outTok);

      const ttftSec = parseDurationSec(cm.timeToFirstToken);
      const streamSec = parseDurationSec(cm.streamingDuration);
      const totalDurationSec =
        ttftSec != null && streamSec != null ? ttftSec + streamSec : null;
      const tps =
        totalDurationSec != null && totalDurationSec >= MIN_SPEED_DURATION_SEC && outTok > 0
          ? outTok / totalDurationSec
          : null;
      const streamTps =
        streamSec != null && streamSec >= MIN_SPEED_DURATION_SEC && outTok > 0
          ? outTok / streamSec
          : null;

      if (tps != null) {
        speedTokSum += outTok;
        speedSecSum += totalDurationSec;
      }
      if (ttftSec != null && ttftSec > 0) {
        ttftSum += ttftSec;
        ttftCount += 1;
      }

      const tsMs =
        parseIsoMs(cm.chatStartMetadata?.createdAt) ||
        (totalItems > 1
          ? Math.round(Math.min(createdMs, lastMs) + (spanMs * i) / (totalItems - 1))
          : lastMs);

      inputTokens += inTok;
      cacheReadTokens += cacheTok;
      outputTokens += outTok;
      thinkingTokens += thinkTok;
      responseTokens += respTok;
      costUsd += stepCost;

      const prevM = byModel.get(modelKey) || {
        model: modelKey,
        displayName: modelLabel,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        calls: 0,
      };
      prevM.inputTokens += inTok;
      prevM.cacheReadTokens += cacheTok;
      prevM.outputTokens += outTok;
      prevM.costUsd += stepCost;
      prevM.calls += 1;
      byModel.set(modelKey, prevM);

      steps.push({
        i: i + 1,
        t: tsMs,
        m: modelLabel,
        mr: modelRaw,
        mk: modelKey,
        in: inTok,
        ca: cacheTok,
        out: outTok,
        th: thinkTok,
        c: stepCost,
        ttft: ttftSec,
        dur: totalDurationSec,
        tps,
        stps: streamTps,
      });
    }

    const lastStep = steps.length > 0 ? steps[steps.length - 1] : null;
    const lastCm = totalItems > 0 ? rawList[totalItems - 1]?.chatModel : null;
    const ctxMeta = lastCm?.chatStartMetadata?.contextWindowMetadata || null;
    const maxTokens = num(ctxMeta?.maxContextTokens);
    const estUsedTokens = num(ctxMeta?.estimatedTokensUsed);
    const actualPromptTokens = lastStep ? num(lastStep.in) + num(lastStep.ca) : 0;
    // Match Antigravity's built-in Context Window popover: prefer the model's exact
    // prompt token count (input + cacheRead) over the conservative pre-send estimate.
    const usedTokens = actualPromptTokens > 0 ? actualPromptTokens : estUsedTokens;
    const rawGroups = Array.isArray(ctxMeta?.tokenBreakdown?.groups)
      ? ctxMeta.tokenBreakdown.groups
      : [];

    const nonChatSum = rawGroups.reduce(
      (sum, g) => sum + (g.name === 'Chat Messages' ? 0 : num(g.numTokens)),
      0
    );
    const contextGroups = rawGroups
      .map((g) => {
        const name = g.name || 'Other';
        const tokens =
          name === 'Chat Messages' && actualPromptTokens > 0
            ? Math.max(0, usedTokens - nonChatSum)
            : num(g.numTokens);
        return {
          name,
          tokens,
          pct: usedTokens > 0 ? (tokens / usedTokens) * 100 : 0,
          windowPct: maxTokens > 0 ? (tokens / maxTokens) * 100 : 0,
          color: CTX_COLORS[name] || '#8E8E93',
        };
      })
      .sort((a, b) => b.tokens - a.tokens);

    const totalPrompt = inputTokens + cacheReadTokens;

    return {
      id: cascadeId,
      title: summary.title,
      isSubagent: summary.isSubagent,
      parentId: summary.parentId,
      status: summary.status,
      isRunning: String(summary.status || '').includes('RUNNING'),
      stepCount: summary.stepCount,
      callCount: steps.length,
      createdMs,
      lastModifiedMs: lastMs,
      activeModel: lastStep?.m || 'Unknown',
      activeModelRaw: lastStep?.mr || '',
      activeModelKey: lastStep?.mk || 'unknown',
      inputTokens,
      cacheReadTokens,
      outputTokens,
      thinkingTokens,
      responseTokens,
      totalTokens: inputTokens + cacheReadTokens + outputTokens,
      cacheHitPct: totalPrompt > 0 ? (cacheReadTokens / totalPrompt) * 100 : 0,
      costUsd,
      avgTps: speedSecSum > 0 ? speedTokSum / speedSecSum : null,
      avgTtftSec: ttftCount > 0 ? ttftSum / ttftCount : null,
      lastStep,
      context: {
        usedTokens,
        maxTokens,
        pct: maxTokens > 0 ? Math.min(100, (usedTokens / maxTokens) * 100) : 0,
        groups: contextGroups,
      },
      byModel: [...byModel.values()],
      stepBuckets: this.compactStepsForCache(steps),
      recentSteps: steps.slice(-20).reverse().map((s) => ({
        index: s.i,
        model: s.m,
        inputTokens: s.in,
        cacheReadTokens: s.ca,
        outputTokens: s.out,
        totalTokens: s.in + s.ca + s.out,
        costUsd: s.c,
        tps: s.tps,
        ttftSec: s.ttft,
      })),
    };
  }

  compactStepsForCache(steps) {
    const map = new Map();
    for (const s of steps) {
      const startMs = Math.floor(s.t / STEP_BUCKET_MS) * STEP_BUCKET_MS;
      const mapKey = `${startMs}:${s.m}`;
      const b = map.get(mapKey) || { h: startMs, m: s.m, in: 0, ca: 0, out: 0, c: 0, n: 0 };
      b.in += s.in;
      b.ca += s.ca;
      b.out += s.out;
      b.c += s.c;
      b.n += 1;
      map.set(mapKey, b);
    }
    return [...map.values()];
  }

  async fetchConversationIfNeeded(summary) {
    const key = `${summary.stepCount}:${summary.lastModifiedTime}`;
    const existing = this.cache.get(summary.id);
    if (existing && existing.key === key) {
      existing.parsed.title = summary.title;
      existing.parsed.status = summary.status;
      existing.parsed.isRunning = String(summary.status || '').includes('RUNNING');
      return { parsed: existing.parsed, fetched: false };
    }
    try {
      const gm = await this.rpc('GetCascadeTrajectoryGeneratorMetadata', { cascadeId: summary.id });
      const parsed = this.parseGeneratorMetadata(summary.id, summary, gm?.generatorMetadata || []);
      this.failedKeys.delete(summary.id);
      this.cache.set(summary.id, { key, parsed });
      this.cacheDirty = true;
      return { parsed, fetched: true };
    } catch {
      this.failedKeys.set(summary.id, { key, at: Date.now() });
      return { parsed: existing?.parsed || null, fetched: false };
    }
  }

  buildQuotaPools(quotaRes, conversations, nowMs) {
    const groups = Array.isArray(quotaRes?.response?.groups) ? quotaRes.response.groups : [];

    return groups.map((group) => {
      const displayName = group.displayName || 'Quota Pool';
      const description = group.description || '';
      const models = this.extractListedModels(description);
      const family = this.resolvePoolFamily(displayName, description);
      const shortPrefix = this.poolShortPrefix({ family, name: displayName });
      // Match per model, not per chat: one chat can switch between models in different pools.
      const bucketsAll = conversations
        .flatMap((c) => c.stepBuckets || [])
        .filter((hb) => {
          if (groups.length <= 1) return true;
          const f = this.resolveModelFamily(hb.m);
          return f === family || f === 'other';
        });
      const buckets = (group.buckets || []).map((b) => {
        const is5h = b.window === '5h' || /5h/i.test(b.bucketId || '');
        const windowMs = is5h ? WINDOW_5H_MS : WINDOW_WEEK_MS;
        const resetMs = parseIsoMs(b.resetTime);
        const remainingMs = resetMs > 0 ? Math.max(0, resetMs - nowMs) : 0;
        const elapsedFraction =
          resetMs > 0 ? Math.max(0, Math.min(1, 1 - remainingMs / windowMs)) : 0;

        let remainingFraction = 1;
        if (b.remainingFraction != null && Number.isFinite(Number(b.remainingFraction))) {
          remainingFraction = Math.max(0, Math.min(1, Number(b.remainingFraction)));
        } else if (resetMs > nowMs) {
          remainingFraction = 0;
        }

        const remainingPct = remainingFraction * 100;
        const usedPct = Math.max(0, 100 - remainingPct);
        const cycleStartMs = resetMs > 0 ? resetMs - windowMs : nowMs - windowMs;

        let cycleTokens = 0;
        let cycleCostUsd = 0;
        let cycleCalls = 0;
        for (const hb of bucketsAll) {
          if (hb.h + STEP_BUCKET_MS > cycleStartMs && hb.h <= nowMs + 60_000) {
            cycleTokens += hb.in + hb.ca + hb.out;
            cycleCostUsd += hb.c;
            cycleCalls += hb.n;
          }
        }

        const canEstimate = usedPct >= MIN_ESTIMATE_USED_PCT && cycleCostUsd > 0;
        const burnPctPerUsd = canEstimate ? usedPct / cycleCostUsd : null;
        const estFullCostUsd = canEstimate ? cycleCostUsd / (usedPct / 100) : null;
        const estRemainingUsd =
          estFullCostUsd != null ? Math.max(0, estFullCostUsd - cycleCostUsd) : null;

        const avgCostPerTok = cycleTokens > 0 && cycleCostUsd > 0 ? cycleCostUsd / cycleTokens : null;
        const estRemainingTokens =
          estRemainingUsd != null && avgCostPerTok != null
            ? Math.round(estRemainingUsd / avgCostPerTok)
            : null;
        const estFullTokens =
          estFullCostUsd != null && avgCostPerTok != null
            ? Math.round(estFullCostUsd / avgCostPerTok)
            : null;

        const expectedUsedPct = elapsedFraction * 100;
        const expectedRemainingPct = 100 - expectedUsedPct;
        const paceDeltaPct = usedPct - expectedUsedPct;

        return {
          id: b.bucketId || (is5h ? '5h' : 'weekly'),
          window: is5h ? '5h' : 'weekly',
          label: is5h ? '5-Hour Limit' : 'Weekly Limit',
          shortLabel: is5h ? '5h' : 'Wk',
          description: b.description || '',
          remainingFraction,
          remainingPct,
          usedPct,
          resetTime: b.resetTime || null,
          resetMs,
          remainingMs,
          expectedRemainingPct,
          paceDeltaPct,
          cycleTokens,
          cycleCostUsd,
          cycleCalls,
          burnPctPerUsd,
          estFullCostUsd,
          estRemainingUsd,
          estFullTokens,
          estRemainingTokens,
        };
      });

      buckets.sort((a, b) => (a.window === 'weekly' ? -1 : b.window === 'weekly' ? 1 : 0));
      const wkBucket = buckets.find((b) => b.window === 'weekly') || null;
      const b5Bucket = buckets.find((b) => b.window === '5h') || null;
      for (const b of buckets) {
        const prev = this.quotaHistory[b.id] || [];
        const next = recordQuotaSample(prev, nowMs, b.remainingPct, b.resetMs);
        if (next.length !== prev.length || next[next.length - 1]?.t !== prev[prev.length - 1]?.t) {
          this.quotaHistory[b.id] = next;
          this.quotaHistoryDirty = true;
        }
        b.recentBurnRatePerHr = computeRecentBurnRate(next, nowMs, b.resetMs);
        if (b.window === 'weekly') {
          const d24 = computeDailyUsedPct(next, nowMs, b.resetMs);
          const elapsedDays = Math.max(0, (WINDOW_WEEK_MS - b.remainingMs) / 86_400_000);
          b.usedLast24hPct = d24 != null ? (elapsedDays <= 1 ? Math.max(d24, b.usedPct) : d24) : null;
        }
      }

      const poolKey = family || displayName;
      let poolRatio = null;
      if (wkBucket && b5Bucket) {
        const measured = computePoolRatioFromSamples(
          this.quotaHistory[b5Bucket.id] || [],
          this.quotaHistory[wkBucket.id] || []
        );
        if (measured != null) {
          poolRatio = measured;
          if (Math.abs((this.quotaRatios[poolKey] || 0) - measured) > 0.02) {
            this.quotaRatios[poolKey] = measured;
            this.quotaHistoryDirty = true;
          }
        } else if (Number.isFinite(this.quotaRatios[poolKey]) && this.quotaRatios[poolKey] >= 1) {
          poolRatio = this.quotaRatios[poolKey];
        }

        // If Weekly's cost estimate is inflated by pre-refill chats, anchor Weekly token estimates to 5h × real ratio.
        if (poolRatio != null && b5Bucket.estFullCostUsd > 0 && b5Bucket.estFullTokens > 0) {
          const expectedWkUsd = b5Bucket.estFullCostUsd * poolRatio;
          if (wkBucket.estFullCostUsd == null || wkBucket.estFullCostUsd > expectedWkUsd * 1.5) {
            wkBucket.estFullCostUsd = expectedWkUsd;
            wkBucket.estRemainingUsd = expectedWkUsd * (wkBucket.remainingPct / 100);
            wkBucket.estFullTokens = Math.round(b5Bucket.estFullTokens * poolRatio);
            wkBucket.estRemainingTokens = Math.round(wkBucket.estFullTokens * (wkBucket.remainingPct / 100));
          }
        }
        b5Bucket.poolRatio = poolRatio;
      }

      for (const b of buckets) {
        b.burnline = computeBurnline(b, wkBucket);
      }
      return {
        name: displayName,
        description,
        family,
        shortPrefix,
        models,
        buckets,
      };
    });
  }

  buildAggregates(conversations, nowMs) {
    const dayMap = new Map();
    const weekMap = new Map();
    const monthMap = new Map();
    const modelMap = new Map();

    let totalTokens = 0;
    let totalInput = 0;
    let totalCache = 0;
    let totalOutput = 0;
    let totalCostUsd = 0;
    let totalCalls = 0;
    let todayTokens = 0;
    let todayCostUsd = 0;
    let earliestMs = Infinity;
    let latestMs = 0;
    const todayKey = toDayKey(nowMs);

    const addBucket = (map, key, hb) => {
      const b = map.get(key) || {
        key,
        tokens: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        calls: 0,
      };
      b.tokens += hb.in + hb.ca + hb.out;
      b.inputTokens += hb.in;
      b.cacheReadTokens += hb.ca;
      b.outputTokens += hb.out;
      b.costUsd += hb.c;
      b.calls += hb.n;
      map.set(key, b);
    };

    for (const c of conversations) {
      totalTokens += c.totalTokens;
      totalInput += c.inputTokens;
      totalCache += c.cacheReadTokens;
      totalOutput += c.outputTokens;
      totalCostUsd += c.costUsd;
      totalCalls += c.callCount;

      for (const m of c.byModel || []) {
        const pm = modelMap.get(m.model) || {
          model: m.model,
          displayName: m.displayName,
          inputTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          costUsd: 0,
          calls: 0,
        };
        pm.inputTokens += m.inputTokens;
        pm.cacheReadTokens += m.cacheReadTokens;
        pm.outputTokens += m.outputTokens;
        pm.totalTokens += m.inputTokens + m.cacheReadTokens + m.outputTokens;
        pm.costUsd += m.costUsd;
        pm.calls += m.calls;
        modelMap.set(m.model, pm);
      }

      for (const hb of c.stepBuckets || []) {
        if (!Number.isFinite(hb.h) || hb.h < MIN_VALID_TS_MS) continue;
        if (hb.h < earliestMs) earliestMs = hb.h;
        if (hb.h > latestMs) latestMs = hb.h;
        const dk = toDayKey(hb.h);
        addBucket(dayMap, dk, hb);
        addBucket(weekMap, toWeekStartKey(hb.h), hb);
        addBucket(monthMap, toMonthKey(hb.h), hb);
        if (dk === todayKey) {
          todayTokens += hb.in + hb.ca + hb.out;
          todayCostUsd += hb.c;
        }
      }
    }

    const sortAsc = (map) => [...map.values()].sort((a, b) => a.key.localeCompare(b.key));
    const totalPrompt = totalInput + totalCache;

    return {
      totals: {
        tokens: totalTokens,
        inputTokens: totalInput,
        cacheReadTokens: totalCache,
        outputTokens: totalOutput,
        costUsd: totalCostUsd,
        calls: totalCalls,
        conversations: conversations.filter((c) => !c.isSubagent).length,
        allChatsIncludingSubagents: conversations.length,
        cacheHitPct: totalPrompt > 0 ? (totalCache / totalPrompt) * 100 : 0,
        todayTokens,
        todayCostUsd,
        firstDay: Number.isFinite(earliestMs) ? toDayKey(earliestMs) : null,
        lastDay: latestMs > 0 ? toDayKey(latestMs) : null,
      },
      daily: sortAsc(dayMap).slice(-14),
      dailyAll: sortAsc(dayMap).slice(-1825),
      weekly: sortAsc(weekMap).slice(-12),
      monthly: sortAsc(monthMap).slice(-12),
      all: sortAsc(monthMap),
      byModel: [...modelMap.values()].sort((a, b) => b.costUsd - a.costUsd),
    };
  }

  async collect() {
    const nowMs = Date.now();
    const [quotaRes, trajRes, userRes] = await Promise.all([
      this.rpc('RetrieveUserQuotaSummary'),
      this.rpc('GetAllCascadeTrajectories'),
      this.rpc('GetUserStatus').catch(() => null),
    ]);

    const liveSummaries = trajRes?.trajectorySummaries || {};
    const index = this.readSummariesIndex(liveSummaries);
    const liveIds = new Set(Object.keys(liveSummaries));
    const toFetch = [];
    const validChats = [];
    let skipped = 0;

    for (const s of index) {
      const key = `${s.stepCount}:${s.lastModifiedTime}`;
      const cached = this.cache.get(s.id);
      const failed = this.failedKeys.get(s.id);
      if (cached && cached.key === key) {
        cached.parsed.title = s.title;
        cached.parsed.status = s.status;
        cached.parsed.isRunning = String(s.status || '').includes('RUNNING');
        validChats.push(cached.parsed);
      } else if (failed?.key === key && nowMs - failed.at < FETCH_RETRY_MS) {
        // Back off briefly after a failed fetch, then try again.
        if (cached?.parsed) validChats.push(cached.parsed);
        else skipped += 1;
      } else if (
        s.id === this.preferredChatId ||
        String(s.status || '').includes('RUNNING') ||
        (liveIds.has(s.id) && toFetch.length < BACKFILL_BATCH) ||
        toFetch.length < BACKFILL_BATCH
      ) {
        toFetch.push(s);
      } else if (cached?.parsed) {
        validChats.push(cached.parsed);
      }
    }

    if (toFetch.length > 0) {
      const results = await Promise.all(toFetch.map((s) => this.fetchConversationIfNeeded(s)));
      for (const r of results) {
        if (r.parsed) validChats.push(r.parsed);
        else skipped += 1;
      }
      this.saveCache();
    }

    validChats.sort((a, b) => b.lastModifiedMs - a.lastModifiedMs);

    // Prefer currently open URL chat -> running non-subagent -> most recent non-subagent
    const active =
      (this.preferredChatId && validChats.find((c) => c.id === this.preferredChatId)) ||
      validChats.find((c) => c.isRunning && !c.isSubagent) ||
      validChats.find((c) => !c.isSubagent) ||
      validChats[0] ||
      null;

    // Live selected model priority: UI dropdown (when CDP connected) -> defaultOverrideModelConfig -> active chat last step
    const rpcSelected = this.resolveSelectedModelFromUserStatus(userRes);
    const selectedModel =
      this.uiSelectedModel || rpcSelected?.label || active?.activeModel || 'No active model';
    const selectedModelSource = this.uiSelectedModel
      ? 'composer'
      : rpcSelected?.label
        ? 'override'
        : 'last_step';

    const quotaPools = this.buildQuotaPools(quotaRes, validChats, nowMs);
    this.saveQuotaHistory(nowMs);
    const activePoolMatch = this.matchPoolForModel(quotaPools, selectedModel);
    const aggregates = this.buildAggregates(validChats, nowMs);
    const planName = userRes?.userStatus?.planStatus?.planInfo?.planName || '';
    const compaction = active ? this.readCompactionState(active.id) : { compacted: false };
    const activeContext = active
      ? compaction.compacted
        ? {
            ...active.context,
            compacted: true,
            compactedAt: compaction.compactedAt,
            preCompactTokens: active.context.usedTokens,
            preCompactPct: active.context.pct,
          }
        : active.context
      : null;

    const activeCacheSavingsUsd = active
      ? (active.byModel || []).reduce((sum, m) => {
          const p = getPrice(m.displayName || m.model);
          return sum + (Math.max(0, m.cacheReadTokens || 0) * Math.max(0, p.input - p.cache)) / 1_000_000;
        }, 0)
      : 0;

    const snapshot = {
      ok: true,
      updatedAt: nowMs,
      planName,
      selectedModel,
      selectedModelSource,
      historySync: {
        cached: validChats.length,
        total: Math.max(validChats.length, index.length - skipped),
        skipped,
      },
      quotaPools,
      activePoolMatch,
      activeChat: active
        ? {
            id: active.id,
            title: active.title,
            isRunning: active.isRunning,
            activeModel: selectedModel,
            lastUsedModel: active.activeModel,
            activeModelRaw: active.activeModelRaw,
            stepCount: active.stepCount,
            callCount: active.callCount,
            inputTokens: active.inputTokens,
            cacheReadTokens: active.cacheReadTokens,
            outputTokens: active.outputTokens,
            thinkingTokens: active.thinkingTokens,
            responseTokens: active.responseTokens,
            totalTokens: active.totalTokens,
            cacheHitPct: active.cacheHitPct,
            cacheSavingsUsd: activeCacheSavingsUsd,
            costUsd: active.costUsd,
            avgTps: active.avgTps,
            avgTtftSec: active.avgTtftSec,
            lastStep: active.lastStep
              ? {
                  inputTokens: active.lastStep.in,
                  cacheReadTokens: active.lastStep.ca,
                  tps: active.lastStep.tps,
                  streamTps: active.lastStep.stps,
                  ttftSec: active.lastStep.ttft,
                  totalDurationSec: active.lastStep.dur,
                  outputTokens: active.lastStep.out,
                  thinkingTokens: active.lastStep.th,
                  costUsd: active.lastStep.c,
                }
              : null,
            recentSteps: (active.recentSteps || []).slice(0, 5),
            context: activeContext,
          }
        : null,
      aggregates,
      conversations: validChats.map((c) => ({
        id: c.id,
        title: c.title,
        isSubagent: c.isSubagent,
        isRunning: c.isRunning,
        activeModel: c.activeModel,
        lastModifiedMs: c.lastModifiedMs,
        stepCount: c.stepCount,
        callCount: c.callCount,
        inputTokens: c.inputTokens,
        cacheReadTokens: c.cacheReadTokens,
        outputTokens: c.outputTokens,
        totalTokens: c.totalTokens,
        cacheHitPct: c.cacheHitPct,
        costUsd: c.costUsd,
        avgTps: c.avgTps,
        avgTtftSec: c.avgTtftSec,
        contextPct: c.context.pct,
        contextUsed: c.context.usedTokens,
        contextMax: c.context.maxTokens,
        steps: c.recentSteps || [],
      })),
    };

    this.lastSnapshot = snapshot;
    return snapshot;
  }
}
