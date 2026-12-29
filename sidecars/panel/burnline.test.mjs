import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CdpOverlay } from './cdp.mjs';
import { MeterCollector, computeBurnline, recordQuotaSample, computeRecentBurnRate, computeDailyUsedPct, computePoolRatioFromSamples } from './collector.mjs';

const M = 60_000;
const H = 3600_000;
const D = 86400_000;

test('Weekly on-track, spare, plenty left, fast, too fast (no recent burn)', () => {
  const mk = (rem, exp, remMs = 3.5 * D) =>
    computeBurnline({ window: 'weekly', remainingPct: rem, expectedRemainingPct: exp, remainingMs: remMs, resetMs: Date.now() + remMs });

  const onTrack = mk(45, 50);
  assert.equal(onTrack.tone, 'green');
  assert.equal(onTrack.label, 'On track');

  // Rounding bug guard: -0.4% gap must say "On track", never "0% left"
  const tinySpare = mk(50.4, 50);
  assert.equal(tinySpare.tone, 'green');
  assert.equal(tinySpare.label, 'On track');

  const spare = mk(56, 50);
  assert.equal(spare.tone, 'blue');
  assert.equal(spare.label, '6% left');

  const plenty = mk(65, 50);
  assert.equal(plenty.tone, 'blue');
  assert.equal(plenty.label, 'Plenty left (15%)');

  const fast = mk(35, 50);
  assert.equal(fast.tone, 'amber');
  assert.equal(fast.label, 'Fast (15% ahead)');

  const tooFast = mk(25, 50);
  assert.equal(tooFast.tone, 'red');
  assert.equal(tooFast.label, 'Too fast (25% ahead)');
});

test('Weekly Liveburn compares real 24h usage directly against safe %/day (never 2h × 24)', () => {
  // Normal 2h coding session: 7% used in 24h while safe is 15.5%/day -> Normal (NOT Bleeding!).
  const normal = computeBurnline({
    window: 'weekly',
    remainingPct: 93,
    expectedRemainingPct: 86,
    remainingMs: 6 * D,
    resetMs: Date.now() + 6 * D,
    usedLast24hPct: 7,
  });
  assert.equal(normal.tone, 'blue');
  assert.equal(normal.label, '7% left');
  assert.equal(normal.liveBurnLabel, 'Normal');
  assert.equal(normal.liveBurnTone, 'green');

  // Heavy day: 35% used in 24h while safe is 24.3%/day (85% / 3.5d) -> 1.44x -> Burning!
  const burning = computeBurnline({
    window: 'weekly',
    remainingPct: 85,
    expectedRemainingPct: 50,
    remainingMs: 3.5 * D,
    resetMs: Date.now() + 3.5 * D,
    usedLast24hPct: 35,
  });
  assert.equal(burning.liveBurnLabel, 'Burning');
  assert.equal(burning.liveBurnTone, 'amber');

  // Massive day: 45% used in 24h while safe is 24.3%/day -> 1.85x -> Bleeding!
  const bleeding = computeBurnline({
    window: 'weekly',
    remainingPct: 85,
    expectedRemainingPct: 50,
    remainingMs: 3.5 * D,
    resetMs: Date.now() + 3.5 * D,
    usedLast24hPct: 45,
  });
  assert.equal(bleeding.tone, 'blue');
  assert.equal(bleeding.liveBurnLabel, 'Bleeding');
  assert.equal(bleeding.liveBurnTone, 'red');
});

test('Day-4 Weekly resting (0 recent 24h burn) stays Blue Plenty left with Idle Liveburn', () => {
  const bl = computeBurnline({
    window: 'weekly',
    remainingPct: 85,
    expectedRemainingPct: 50,
    remainingMs: 3.5 * D,
    resetMs: Date.now() + 3.5 * D,
    usedLast24hPct: 0,
  });
  assert.equal(bl.status, 'plenty');
  assert.equal(bl.tone, 'blue');
  assert.equal(bl.liveBurnLabel, 'Idle');
});

test('5-Hour active sprint keeps Burnline 1-5 pure while Live burn & Runway flag Red early dry-in', () => {
  // 1h into 5h window: 35% used, 65% left, 4h remaining (exp=80% -> 15% ahead -> Amber Fast).
  // Safe = 65/4 = 16.25%/hr, actual = 35%/hr -> 2.15x -> Dry in 65/35 = 1h 51m (2h 9m early)
  const bl = computeBurnline({
    window: '5h',
    remainingPct: 65,
    expectedRemainingPct: 80,
    remainingMs: 4 * H,
    resetMs: Date.now() + 4 * H,
  });
  assert.equal(bl.tone, 'amber');
  assert.equal(bl.label, 'Fast (15% ahead)');
  assert.equal(bl.liveBurnTone, 'red');
  assert.equal(bl.liveBurnLabel, 'Bleeding');
  assert.equal(bl.runwayLabel, 'Dry in 1h 51m (2h 9m early)');
  assert.equal(bl.runwayTone, 'red');
});

test('5-Hour first-message noise guard avoids false spike in first 15 minutes', () => {
  const bl = computeBurnline({
    window: '5h',
    remainingPct: 98.7,
    expectedRemainingPct: 99.3,
    remainingMs: 5 * H - 2 * M,
    resetMs: Date.now() + 5 * H - 2 * M,
  });
  assert.equal(bl.tone, 'green');
  assert.equal(bl.liveBurnLabel, 'Measuring…');
  assert.equal(bl.runwayLabel, '—');
});

test('5-Hour sudden blowout (>=10% used in <15m) flags Live burn Red immediately', () => {
  const bl = computeBurnline({
    window: '5h',
    remainingPct: 85,
    expectedRemainingPct: 96.7,
    remainingMs: 5 * H - 10 * M,
    resetMs: Date.now() + 5 * H - 10 * M,
  });
  assert.equal(bl.tone, 'amber');
  assert.equal(bl.liveBurnTone, 'red');
  assert.equal(bl.liveBurnLabel, 'Bleeding');
  assert.match(bl.runwayLabel, /^Dry in /);
});

test('5-Hour slowing down rewards Live burn & Runway while keeping schedule status honest', () => {
  // 2h elapsed, 60% used (40% left), 3h left, exp=40% -> wait let's put exp=60% (3h left -> 60% expected!).
  // Safe = 40/3 = 13.3%/hr. Recent burn slowed to 2%/hr (0.2x) -> Lasts past reset, but still 20% behind schedule!
  const bl = computeBurnline({
    window: '5h',
    remainingPct: 40,
    expectedRemainingPct: 60,
    remainingMs: 3 * H,
    resetMs: Date.now() + 3 * H,
    recentBurnRatePerHr: 2,
  });
  assert.equal(bl.tone, 'amber');
  assert.equal(bl.label, 'Fast (20% ahead)');
  assert.equal(bl.liveBurnLabel, 'Normal');
  assert.equal(bl.runwayLabel, 'Lasts past reset');
  assert.equal(bl.runwayTone, 'green');
});

test('1.00x even pace does not flicker early dry-in warning', () => {
  const bl = computeBurnline({
    window: '5h',
    remainingPct: 60,
    expectedRemainingPct: 60,
    remainingMs: 3 * H,
    resetMs: Date.now() + 3 * H,
    recentBurnRatePerHr: 20,
  });
  assert.equal(bl.tone, 'green');
  assert.equal(bl.runwayLabel, 'Lasts past reset');
});

test('5-Hour exposes 5h sessions left (~X.X left)', () => {
  const wk = { window: 'weekly', remainingPct: 90, remainingMs: 5 * D, estFullCostUsd: 60 };
  const b5 = { window: '5h', remainingPct: 80, expectedRemainingPct: 80, remainingMs: 4 * H, resetMs: Date.now() + 4 * H, estFullCostUsd: 20, recentBurnRatePerHr: 20 };
  const bl = computeBurnline(b5, wk);
  assert.equal(bl.weeklyFitLabel, '~2.7 left');
  assert.equal(bl.weeklyFitTone, 'green');

  const wkLow = { window: 'weekly', remainingPct: 20, remainingMs: 5 * D, estFullCostUsd: 60 };
  const blLow = computeBurnline(b5, wkLow);
  assert.equal(blLow.status, 'capped');
  assert.equal(blLow.weeklyFitLabel, '~0.6 left');
  assert.equal(blLow.weeklyFitTone, 'red');
});

test('5-Hour uses exact poolRatio (Δ5h ÷ Δwk) over polluted pre-refill cost estimates', () => {
  const b5Samples = [
    { t: 1798527787856, rem: 96.54681, resetMs: 1798544675000 },
    { t: 1798536868617, rem: 85.954976, resetMs: 1798544675000 },
  ];
  const wkSamples = [
    { t: 1798527787856, rem: 99.136704, resetMs: 1799062534000 },
    { t: 1798536868617, rem: 96.488744, resetMs: 1799062534000 },
  ];
  const ratio = computePoolRatioFromSamples(b5Samples, wkSamples);
  assert.ok(ratio != null && Math.abs(ratio - 4) < 0.01);

  // Even though Weekly's estFullCostUsd ($467) was polluted by yesterday's refill chats,
  // passing poolRatio = 4 gives the true ~3.9 left (not ~32!).
  const wk = { window: 'weekly', remainingPct: 96.49, remainingMs: 6 * D, estFullCostUsd: 467 };
  const b5 = { window: '5h', remainingPct: 85.95, expectedRemainingPct: 80, remainingMs: 4 * H, resetMs: Date.now() + 4 * H, estFullCostUsd: 14, poolRatio: ratio };
  const bl = computeBurnline(b5, wk);
  assert.equal(bl.weeklyFitLabel, '~3.9 left');
  assert.equal(bl.weeklyFitTone, 'green');

  // Returns null when sample deltas are too small
  assert.equal(computePoolRatioFromSamples(
    [{ t: 1000, rem: 99.8, resetMs: 5000 }, { t: 2000, rem: 99.5, resetMs: 5000 }],
    [{ t: 1000, rem: 99.9, resetMs: 9000 }, { t: 2000, rem: 99.8, resetMs: 9000 }],
  ), null);
});

test('5-Hour blocked when Weekly is at 0%', () => {
  const wk = { window: 'weekly', remainingPct: 0, remainingMs: 2 * D, estFullCostUsd: 60 };
  const b5 = { window: '5h', remainingPct: 90, expectedRemainingPct: 95, remainingMs: 4 * H, resetMs: Date.now() + 4 * H, estFullCostUsd: 20 };
  const bl = computeBurnline(b5, wk);
  assert.equal(bl.status, 'blocked');
  assert.equal(bl.tone, 'red');
  assert.equal(bl.targetPct, 0);
  assert.equal(bl.label, 'Weekly empty');
  assert.equal(bl.safePace, 'Wait for Weekly');
  assert.equal(bl.weeklyFitLabel, '0 left');
});

test('5-Hour does NOT falsely cap when Weekly % looks smaller but holds more capacity (3x ratio)', () => {
  const wk = { window: 'weekly', remainingPct: 20, remainingMs: 2 * D, estFullCostUsd: 60 };
  const b5 = { window: '5h', remainingPct: 50, expectedRemainingPct: 50, remainingMs: 2.5 * H, resetMs: Date.now() + 2.5 * H, estFullCostUsd: 20, recentBurnRatePerHr: 20 };
  const bl = computeBurnline(b5, wk);
  assert.notEqual(bl.status, 'capped');
  assert.equal(bl.targetPct, 50);
  assert.equal(bl.label, 'On track');
  assert.equal(bl.safePace, '~20% / hr');
});

test('5-Hour DOES cap accurately in 5h-equivalent scale when Weekly genuinely holds less capacity', () => {
  const wk = { window: 'weekly', remainingPct: 10, remainingMs: 2 * D, estFullCostUsd: 60 };
  const b5 = { window: '5h', remainingPct: 50, expectedRemainingPct: 60, remainingMs: 3 * H, resetMs: Date.now() + 3 * H, estFullCostUsd: 20 };
  const bl = computeBurnline(b5, wk);
  assert.equal(bl.status, 'capped');
  assert.equal(bl.tone, 'red');
  assert.equal(Math.round(bl.targetPct), 30);
  assert.equal(bl.label, 'Weekly low (10%)');
  assert.equal(bl.safePace, '~10% / hr (Weekly)');
});

test('5-Hour skips raw %-to-% cap when pool ratio is not yet known (<2% used)', () => {
  const wk = { window: 'weekly', remainingPct: 20, remainingMs: 2 * D, estFullCostUsd: null };
  const b5 = { window: '5h', remainingPct: 50, expectedRemainingPct: 50, remainingMs: 2.5 * H, resetMs: Date.now() + 2.5 * H, estFullCostUsd: null, recentBurnRatePerHr: 20 };
  const bl = computeBurnline(b5, wk);
  assert.notEqual(bl.status, 'capped');
  assert.equal(bl.targetPct, 50);
  assert.equal(bl.label, 'On track');
  assert.equal(bl.weeklyFitLabel, null);
});

test('5-Hour clamps targetPct using 5h-equivalent Weekly cap even when not yet below remainingPct', () => {
  const wk = { window: 'weekly', remainingPct: 15, remainingMs: 2 * D, estFullCostUsd: 60 };
  const b5 = { window: '5h', remainingPct: 30, expectedRemainingPct: 70, remainingMs: 3.5 * H, resetMs: Date.now() + 3.5 * H, estFullCostUsd: 20, recentBurnRatePerHr: 5 };
  const bl = computeBurnline(b5, wk);
  assert.equal(Math.round(bl.targetPct), 45);
  assert.equal(bl.tone, 'amber');
  assert.equal(bl.label, 'Fast (15% ahead)');
});

test('Safe pace does not blow up when < 1 hour remains', () => {
  const b5 = { window: '5h', remainingPct: 50, expectedRemainingPct: 2, remainingMs: 5 * M, resetMs: Date.now() + 5 * M };
  const bl5 = computeBurnline(b5, null);
  assert.equal(bl5.safePace, '~50% left in 5m');

  const wk = { window: 'weekly', remainingPct: 4, expectedRemainingPct: 0.5, remainingMs: 30 * M, resetMs: Date.now() + 30 * M };
  const blW = computeBurnline(wk, null);
  assert.equal(blW.safePace, '~4% left in 30m');

  const wkHrs = { window: 'weekly', remainingPct: 12, expectedRemainingPct: 7, remainingMs: 12 * H, resetMs: Date.now() + 12 * H };
  assert.equal(computeBurnline(wkHrs, null).safePace, '~1.0% / hr');

  const wkDays = { window: 'weekly', remainingPct: 50, expectedRemainingPct: 50, remainingMs: 5 * D, resetMs: Date.now() + 5 * D };
  assert.equal(computeBurnline(wkDays, null).safePace, '~10.0% / day');
});

test('Idle 5-Hour with no reset timer shows Ready state', () => {
  const b5 = { window: '5h', remainingPct: 100, expectedRemainingPct: 100, remainingMs: 0, resetMs: 0 };
  const bl = computeBurnline(b5, null);
  assert.equal(bl.status, 'ready');
  assert.equal(bl.tone, 'green');
  assert.equal(bl.targetPct, 100);
  assert.equal(bl.safePace, 'Starts on first msg');
});

test('Zero remaining shows Wait for reset', () => {
  const wk = { window: 'weekly', remainingPct: 0, expectedRemainingPct: 40, remainingMs: 2 * D, resetMs: Date.now() + 2 * D };
  const bl = computeBurnline(wk, null);
  assert.equal(bl.tone, 'red');
  assert.equal(bl.safePace, 'Wait for reset');
});

test('recordQuotaSample and computeRecentBurnRate track rolling speed, idle, and cycle resets', () => {
  const t0 = 1_700_000_000_000;
  const reset1 = t0 + 5 * H;
  let samples = [];

  // First sample: not enough span yet (<15m)
  samples = recordQuotaSample(samples, t0, 100, reset1);
  assert.equal(computeRecentBurnRate(samples, t0 + 5 * M, reset1), null);

  // 30m later, still 100% -> idle (0%/hr)
  samples = recordQuotaSample(samples, t0 + 30 * M, 100, reset1);
  assert.equal(computeRecentBurnRate(samples, t0 + 30 * M, reset1), 0);

  // 60m later, dropped 10% over 1h -> 10%/hr
  samples = recordQuotaSample(samples, t0 + 60 * M, 90, reset1);
  assert.equal(computeRecentBurnRate(samples, t0 + 60 * M, reset1), 10);

  // 7h later, samples stay (26h retention for Weekly daily usage)
  samples = recordQuotaSample(samples, t0 + 7 * H, 80, reset1);
  assert.equal(computeDailyUsedPct(samples, t0 + 7 * H, reset1), 20);
  // 27h later, samples older than 26h are pruned
  samples = recordQuotaSample(samples, t0 + 27 * H, 75, reset1);
  assert.ok(samples.every((s) => t0 + 27 * H - s.t <= 26 * H));

  // New resetTime (>10m jump) resets old cycle samples cleanly
  const reset2 = reset1 + 5 * H;
  samples = recordQuotaSample(samples, t0 + 27 * H + 10 * M, 100, reset2);
  assert.equal(samples.length, 1);
  assert.equal(computeRecentBurnRate(samples, t0 + 27 * H + 10 * M, reset2), null);

  // Mid-cycle manual refill (>2% upward jump with same resetTime) also clears old samples
  samples = recordQuotaSample(samples, t0 + 27 * H + 30 * M, 60, reset2);
  samples = recordQuotaSample(samples, t0 + 27 * H + 45 * M, 100, reset2);
  assert.equal(samples.length, 1);
  assert.equal(samples[0].rem, 100);
});

test('5-Hour final 15 minutes does not falsely flag Burning when remaining lasts past reset', () => {
  const b5 = {
    window: '5h',
    remainingPct: 5,
    expectedRemainingPct: 1.7,
    remainingMs: 5 * M,
    resetMs: Date.now() + 5 * M,
    recentBurnRatePerHr: 30,
  };
  const bl = computeBurnline(b5, null);
  assert.equal(bl.liveBurnLabel, 'Normal');
  assert.equal(bl.liveBurnTone, 'green');
  assert.equal(bl.safePace, '~5% left in 5m');

  // If burning faster than remaining can last (120%/hr with 5% and 5m left -> dry in 2.5m), flag Bleeding
  const blFast = computeBurnline({ ...b5, recentBurnRatePerHr: 120 }, null);
  assert.equal(blFast.liveBurnLabel, 'Bleeding');
  assert.equal(blFast.liveBurnTone, 'red');

  // When reset timer has hit 0, stay Idle instead of Bleeding
  const blDone = computeBurnline({ ...b5, remainingMs: 0, recentBurnRatePerHr: 120 }, null);
  assert.equal(blDone.liveBurnLabel, 'Idle');
  assert.equal(blDone.safePace, 'Resetting soon');
});

const tempDir = () => mkdtempSync(join(tmpdir(), 'burnline-test-'));
const makeCollector = (rpc = async () => ({})) => {
  const c = new MeterCollector({ dataDir: tempDir() });
  c.summariesDbPath = join(c.dataDir, 'missing.db');
  c.rpc = rpc;
  return c;
};
const makeCall = (tsMs, model, inputTokens) => ({
  chatModel: {
    modelDisplayName: model,
    usage: { inputTokens, outputTokens: 0 },
    chatStartMetadata: { createdAt: new Date(tsMs).toISOString() },
  },
});
const parseChat = (c, calls, lastMs) =>
  c.parseGeneratorMetadata('a', { lastModifiedMs: lastMs, createdTime: '' }, calls);

test('Weekly last-24h usage still covers 24h under heavy use', () => {
  const start = Date.UTC(2026, 0, 1);
  const reset = start + 7 * 24 * H;
  const end = start + 48 * H;
  let samples = [];
  for (let t = start; t <= end; t += 3000) {
    samples = recordQuotaSample(samples, t, 100 - (t - start) / H, reset);
  }
  const used = computeDailyUsedPct(samples, end, reset);
  assert.ok(Math.abs(used - 24) < 0.5, `expected ~24, got ${used}`);
});

test('Quota history loads even when the chat cache is missing', () => {
  const dataDir = tempDir();
  writeFileSync(join(dataDir, 'quota-history.json'), JSON.stringify({ v: 1, buckets: { wk: [{ t: 1, rem: 90, resetMs: 1 }] }, ratios: { gemini: 6 } }));
  const c = new MeterCollector({ dataDir });
  assert.equal(c.quotaHistory.wk.length, 1);
  assert.equal(c.quotaRatios.gemini, 6);
});

test('Tokens are split between pools per model, and exclude calls before the 5-Hour window', () => {
  const now = Date.UTC(2026, 0, 10, 12, 0);
  const windowStart = now - 2 * H + 50 * 60_000;
  const c = makeCollector();
  const chat = parseChat(c, [
    makeCall(windowStart - 40 * 60_000, 'Gemini 3 Pro', 500),
    makeCall(now - 60_000, 'Claude Opus', 90),
    makeCall(now, 'Gemini 3 Pro', 10),
  ], now);
  const group = (displayName) => ({
    displayName,
    buckets: [{ window: '5h', bucketId: displayName, remainingFraction: 0.5, resetTime: new Date(windowStart + 5 * H).toISOString() }],
  });
  const pools = c.buildQuotaPools({ response: { groups: [group('Gemini Models'), group('Claude and GPT')] } }, [chat], now);
  assert.deepEqual(pools.map((p) => p.buckets[0].cycleTokens), [10, 90]);
});

test('Usage just after local midnight counts as today in half-hour timezones', () => {
  const prevTz = process.env.TZ;
  process.env.TZ = 'Asia/Kolkata';
  try {
    const at = new Date(2026, 0, 10, 0, 10).getTime();
    const c = makeCollector();
    const agg = c.buildAggregates([parseChat(c, [makeCall(at, 'Gemini 3 Pro', 100)], at)], at + H);
    assert.equal(agg.totals.todayTokens, 100);
  } finally {
    if (prevTz === undefined) delete process.env.TZ;
    else process.env.TZ = prevTz;
  }
});

test('A failed chat fetch is retried, and Refresh keeps totals while backfilling', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 10) });
  const now = Date.now();
  const trajectorySummaries = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [
    `c${i}`, { summary: 'x', stepCount: 1, lastModifiedTime: new Date(now - i * 60_000).toISOString() },
  ]));
  let failNext = true;
  const c = makeCollector(async (method) => {
    if (method === 'GetAllCascadeTrajectories') return { trajectorySummaries };
    if (method !== 'GetCascadeTrajectoryGeneratorMetadata') return {};
    if (failNext) { failNext = false; throw new Error('timeout'); }
    return { generatorMetadata: [makeCall(now, 'Gemini 3 Pro', 1)] };
  });
  for (let i = 0; i < 4; i += 1) await c.collect();
  assert.equal(c.lastSnapshot.conversations.length, 29);
  t.mock.timers.tick(61_000);
  await c.collect();
  assert.equal(c.lastSnapshot.conversations.length, 30);
  c.resetCache();
  await c.collect();
  assert.equal(c.lastSnapshot.aggregates.totals.tokens, 30);
});

test('Overlay ignores a stale debug port and late closes from replaced sockets', async (t) => {
  const stale = new CdpOverlay();
  const srv = createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  stale.readPort = () => port;
  assert.equal(await stale.ensureConnected(), false);
  assert.equal(stale.portReachable, false);

  const sockets = [];
  const realWebSocket = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = realWebSocket; });
  globalThis.WebSocket = class extends EventTarget {
    constructor() {
      super();
      this.readyState = 0;
      sockets.push(this);
      queueMicrotask(() => { this.readyState = 1; this.dispatchEvent(new Event('open')); });
    }
    close() { this.readyState = 3; }
  };
  const overlay = new CdpOverlay();
  let id = 'A';
  overlay.readPort = () => 1;
  overlay.findMainTarget = async () => ({ id, webSocketDebuggerUrl: 'ws://x' });
  await Promise.all([overlay.ensureConnected(), overlay.ensureConnected()]);
  assert.equal(sockets.length, 1);
  id = 'B';
  await overlay.ensureConnected();
  sockets[0].dispatchEvent(new Event('close'));
  assert.equal(overlay.ws, sockets[1]);
});
