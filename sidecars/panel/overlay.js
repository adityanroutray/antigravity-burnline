/**
 * Antigravity Meter — isolated Shadow DOM overlay injected into Antigravity Desktop.
 * - Reads live open chat ID (/c/<uuid>) and composer model dropdown label directly!
 * - Renders Top-Right Titlebar Capsule + Slim 1-line Strip Above Chat Box.
 * - Respects prefs: theme, qStyle, currency, inrRate, showTitlebar, showComposer, showSpeed, warnPct, critPct.
 */

export const OVERLAY_SCRIPT = String.raw`(() => {
  if (window.__agMeterInstalled) return true;
  window.__agMeterInstalled = true;

  const STATE = {
    data: null,
    prefs: {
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
      warnPct: 30,
      critPct: 10,
    },
    popOpen: false,
    pinnedKey: null,
    pinnedScope: null,
    pinnedTip: null,
    hideTimer: null,
  };

  const RING_R = 7;
  const RING_C = 2 * Math.PI * RING_R;

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
  const fmtTok = (n) => {
    const v = Number(n) || 0;
    if (v >= 1_000_000_000) return (v / 1_000_000_000).toFixed(2) + 'B';
    if (v >= 1_000_000) return (v / 1_000_000).toFixed(v >= 10_000_000 ? 1 : 2) + 'M';
    if (v >= 1_000) return (v / 1_000).toFixed(v >= 100_000 ? 0 : 1) + 'k';
    return String(Math.round(v));
  };
  const fmtMoney = (usd) => {
    const v = Number(usd) || 0;
    if (STATE.prefs.currency === 'INR') {
      const inr = v * (Number(STATE.prefs.inrRate) || 85.5);
      if (inr === 0) return '₹0';
      if (inr < 1) return '<₹1';
      return '₹' + (inr >= 100 ? Math.round(inr).toLocaleString('en-IN') : inr.toFixed(1));
    }
    if (v === 0) return '$0.00';
    if (v < 0.01) return '<$0.01';
    return '$' + v.toFixed(2);
  };
  const fmtCd = (ms) => {
    const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    if (!s) return 'now';
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (d > 0) return d + 'd ' + h + 'h';
    if (h > 0) return h + 'h ' + m + 'm';
    return m + 'm';
  };
  const fmtResetAt = (iso) => {
    if (!iso) return '—';
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' });
  };

  function detectDark() {
    if (STATE.prefs.theme === 'dark') return true;
    if (STATE.prefs.theme === 'light') return false;
    try {
      const bg = getComputedStyle(document.body).backgroundColor;
      const m = bg && bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (m) return (0.299 * +m[1] + 0.587 * +m[2] + 0.114 * +m[3]) / 255 < 0.5;
    } catch {}
    return matchMedia('(prefers-color-scheme: dark)').matches;
  }

  function remColor(pct, dark) {
    if (pct <= (STATE.prefs.critPct ?? 10)) return dark ? '#FF453A' : '#D70015';
    if (pct <= (STATE.prefs.warnPct ?? 30)) return dark ? '#FF9F0A' : '#E08600';
    return dark ? '#30D158' : '#28A745';
  }
  function ctxColor(pct, dark) {
    if (pct >= 85) return dark ? '#FF453A' : '#D70015';
    if (pct >= 65) return dark ? '#FF9F0A' : '#E08600';
    return dark ? '#0A84FF' : '#0071E3';
  }

  function readHostContext() {
    const m = location.pathname.match(/\/c\/([a-f0-9-]{8,})/i);
    const chatId = m ? m[1] : '';
    let selectedModel = '';
    try {
      const scope =
        document.querySelector('.agy-composer-footer') ||
        document.querySelector('.surface-composer') ||
        (() => {
          const ed = document.querySelector('[contenteditable="true"], textarea');
          return ed ? ed.closest('form, .surface-composer') || ed.parentElement?.parentElement : null;
        })();
      const btns = scope ? [...scope.querySelectorAll('button')] : [];
      let best = null;
      let bestBottom = -1;
      for (const b of btns) {
        const txt = (b.innerText || '').trim().replace(/\s+/g, ' ');
        if (txt.length > 0 && txt.length <= 48 && /\b(gemini|claude|gpt|helium|hydrogen|neon|carbon|argon|opus|sonnet|haiku|flash)\b/i.test(txt)) {
          const r = b.getBoundingClientRect();
          if (r.width > 40 && r.height > 14 && r.bottom > bestBottom) {
            bestBottom = r.bottom;
            best = txt;
          }
        }
      }
      if (best) selectedModel = best;
    } catch {}
    return { chatId, selectedModel };
  }
  window.__agMeterReadHostContext = readHostContext;

  // Floating popover
  const popHost = document.createElement('div');
  popHost.id = 'ag-meter-popover-host';
  popHost.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483000;';
  const popShadow = popHost.attachShadow({ mode: 'open' });
  popShadow.innerHTML = '<style>' +
    '.pop{position:fixed;width:262px;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",system-ui,sans-serif;font-size:11.5px;line-height:1.38;border-radius:12px;padding:10px 12px;pointer-events:none;opacity:0;transform:scale(.96) translateY(3px);transition:opacity 140ms cubic-bezier(.23,1,.32,1),transform 140ms cubic-bezier(.23,1,.32,1);backdrop-filter:blur(22px) saturate(1.4);-webkit-backdrop-filter:blur(22px) saturate(1.4);font-variant-numeric:tabular-nums;}' +
    '.pop.open{opacity:1;transform:scale(1) translateY(0);}' +
    '.pop.pinned{pointer-events:auto;}' +
    '.pop.instant{transition-duration:0ms;}' +
    '.pop.dark{background:rgba(36,36,40,.94);color:#F5F5F7;border:1px solid rgba(255,255,255,.14);box-shadow:0 16px 36px rgba(0,0,0,.5);}' +
    '.pop.light{background:rgba(255,255,255,.94);color:#1D1D1F;border:1px solid rgba(0,0,0,.12);box-shadow:0 12px 30px rgba(0,0,0,.14);}' +
    '.t{font-size:12px;font-weight:600;display:flex;justify-content:space-between;gap:8px;}' +
    '.s{font-size:10px;opacity:.65;margin:2px 0 7px;}' +
    '.r{display:flex;justify-content:space-between;gap:8px;padding:2px 0;}' +
    '.k{opacity:.68;display:inline-flex;align-items:center;gap:5px;}' +
    '.v{font-weight:600;}' +
    '.d{height:1px;background:currentColor;opacity:.1;margin:6px 0;}' +
    '.n{font-size:9.5px;opacity:.55;margin-top:6px;line-height:1.3;}' +
    '.sw{width:6px;height:6px;border-radius:99px;display:inline-block;}' +
    '</style><div class="pop dark" id="p"></div>';
  document.body.appendChild(popHost);
  const popEl = popShadow.getElementById('p');

  function showPop(anchor, html, pinned = false) {
    clearTimeout(STATE.hideTimer);
    const dark = detectDark();
    popEl.className = 'pop ' + (dark ? 'dark' : 'light') + (STATE.popOpen ? ' instant' : '') + (pinned ? ' pinned' : '');
    popEl.innerHTML = html;
    const r = anchor.getBoundingClientRect();
    const w = 262;
    const h = popEl.offsetHeight || 150;
    let left = Math.max(8, Math.min(window.innerWidth - w - 8, r.left + r.width / 2 - w / 2));
    let top = r.bottom + 8;
    let oy = 'top';
    if (top + h > window.innerHeight - 8) {
      top = Math.max(8, r.top - h - 8);
      oy = 'bottom';
    }
    popEl.style.transformOrigin = Math.max(12, Math.min(w - 12, r.left + r.width / 2 - left)) + 'px ' + oy;
    popEl.style.left = left + 'px';
    popEl.style.top = top + 'px';
    popEl.classList.add('open');
    STATE.popOpen = true;
  }

  function hidePop(force = false) {
    if (!force && STATE.pinnedKey) return;
    clearTimeout(STATE.hideTimer);
    if (force) {
      STATE.pinnedKey = null;
      STATE.pinnedScope = null;
      STATE.pinnedTip = null;
      popEl.classList.remove('open', 'pinned');
      STATE.popOpen = false;
      syncActiveItems();
      return;
    }
    STATE.hideTimer = setTimeout(() => {
      if (STATE.pinnedKey) return;
      popEl.classList.remove('open', 'pinned');
      STATE.popOpen = false;
    }, 90);
  }

  function syncActiveItems() {
    [tbShadow, cpShadow].forEach((root) => {
      root.querySelectorAll('[data-tip-id]').forEach((el) => {
        el.classList.toggle('active', el.dataset.tipId === STATE.pinnedKey);
      });
    });
  }

  function getBurnline(b, _weeklyBucket, dark) {
    const colors = {
      blue: dark ? '#0A84FF' : '#0071E3',
      green: dark ? '#30D158' : '#28A745',
      amber: dark ? '#FF9F0A' : '#E08600',
      red: dark ? '#FF453A' : '#D70015',
      muted: dark ? 'rgba(255,255,255,0.45)' : 'rgba(0,0,0,0.45)',
    };
    const bl = b?.burnline;
    if (bl) {
      return { ...bl, color: colors[bl.tone] || colors.green };
    }
    return {
      status: 'on_track',
      tone: 'green',
      targetPct: Number(b?.expectedRemainingPct) || 0,
      color: colors.green,
      label: 'On track',
      safePace: '—',
    };
  }

  function ringSvg(pct, color, trackColor, paceLeft, paceCol, haloColor) {
    const off = (RING_C * (1 - Math.max(0, Math.min(100, pct)) / 100)).toFixed(2);
    let notch = '';
    if (paceLeft != null) {
      const p = Math.max(0, Math.min(100, Number(paceLeft) || 0));
      const rad = (p / 100) * Math.PI * 2;
      const x1 = (9 + (RING_R - 1.8) * Math.cos(rad)).toFixed(2);
      const y1 = (9 + (RING_R - 1.8) * Math.sin(rad)).toFixed(2);
      const x2 = (9 + (RING_R + 1.8) * Math.cos(rad)).toFixed(2);
      const y2 = (9 + (RING_R + 1.8) * Math.sin(rad)).toFixed(2);
      notch = '<line x1="' + x1 + '" y1="' + y1 + '" x2="' + x2 + '" y2="' + y2 + '" stroke="' + (haloColor || '#1C1C1E') + '" stroke-width="2.1" stroke-linecap="round"/>' +
        '<line x1="' + x1 + '" y1="' + y1 + '" x2="' + x2 + '" y2="' + y2 + '" stroke="' + (paceCol || color) + '" stroke-width="1.05" stroke-linecap="round"/>';
    }
    return '<svg width="16" height="16" viewBox="0 0 18 18" style="transform:rotate(-90deg);flex-shrink:0">' +
      '<circle cx="9" cy="9" r="' + RING_R + '" fill="none" stroke="' + trackColor + '" stroke-width="2.2"/>' +
      '<circle cx="9" cy="9" r="' + RING_R + '" fill="none" stroke="' + color + '" stroke-width="2.2" stroke-linecap="round" stroke-dasharray="' + RING_C.toFixed(2) + '" stroke-dashoffset="' + off + '" style="transition:stroke-dashoffset 420ms cubic-bezier(.23,1,.32,1)"/>' +
      notch + '</svg>';
  }

  function miniBar(pct, color, trackColor, paceLeft, paceCol, haloColor) {
    const sc = Math.max(0, Math.min(1, pct / 100)).toFixed(3);
    const tick = paceLeft != null
      ? '<span title="Burnline" style="position:absolute;top:-2px;left:' + Math.max(0, Math.min(100, paceLeft)).toFixed(1) + '%;width:2px;height:9px;border-radius:1.5px;background:' + (paceCol || 'currentColor') + ';opacity:.95;transform:translateX(-50%);box-shadow:0 0 0 1px ' + (haloColor || '#1E1E21') + '"></span>'
      : '';
    return '<span class="mbar" style="position:relative;display:inline-block;width:36px;height:5px;border-radius:99px;background:' + trackColor + ';flex-shrink:0">' +
      '<span style="display:block;height:100%;border-radius:99px;background:' + color + ';transform-origin:left;transform:scaleX(' + sc + ');transition:transform 420ms cubic-bezier(.23,1,.32,1)"></span>' +
      tick + '</span>';
  }

  function getActivePoolInfo() {
    const pools = STATE.data?.quotaPools || [];
    if (!pools.length) return { pool: null, matched: false, prefix: '' };
    const pm = STATE.data?.activePoolMatch;
    if (pm && typeof pm.poolIndex === 'number' && pools[pm.poolIndex]) {
      return {
        pool: pools[pm.poolIndex],
        matched: Boolean(pm.matched),
        prefix: pm.matched ? '' : (pm.prefix || pools[pm.poolIndex].shortPrefix || ''),
      };
    }
    const m = (STATE.data?.selectedModel || STATE.data?.activeChat?.activeModel || '').toLowerCase();
    const pool = pools.find((p) => (/claude|gpt|opus|sonnet|haiku/.test(m) ? /claude|gpt/i.test(p.name) : /gemini/i.test(p.name))) || pools[0];
    return { pool, matched: true, prefix: '' };
  }

  function bucketPopHtml(poolInfo, b, dark) {
    const poolName = poolInfo?.pool?.name || 'Quota Pool';
    const wkBucket = poolInfo?.pool?.buckets?.find((x) => x.window === 'weekly') || null;
    const col = remColor(b.remainingPct, dark);
    const mismatchNote = poolInfo && !poolInfo.matched
      ? '<div class="n" style="margin:0 0 6px;opacity:.85;color:' + (dark ? '#FF9F0A' : '#B25E00') + ';">No separate pool reported for ' + esc(STATE.data?.selectedModel || 'this model') + ' — showing ' + esc(poolName) + '.</div>'
      : '';
    const bl = getBurnline(b, wkBucket, dark);
    const toneCol = (t) => (t === 'blue' ? (dark ? '#0A84FF' : '#0071E3') : t === 'green' ? (dark ? '#30D158' : '#28A745') : t === 'amber' ? (dark ? '#FF9F0A' : '#E08600') : t === 'red' ? (dark ? '#FF453A' : '#D70015') : (dark ? 'rgba(255,255,255,0.45)' : 'rgba(0,0,0,0.45)'));
    const liveRows = bl.liveBurnLabel
      ? '<div class="r"><span class="k">Liveburn</span><span class="v" style="color:' + toneCol(bl.liveBurnTone) + '">' + esc(bl.liveBurnLabel) + '</span></div>'
      : '';
    const est = b.estRemainingTokens != null
      ? '<div class="r"><span class="k">Tokens Left</span><span class="v">~' + fmtTok(b.estRemainingTokens) + '</span></div>'
      : '<div class="r"><span class="k">Tokens Left</span><span class="v" style="opacity:.5">Needs &ge;2% used</span></div>';
    return '<div class="t"><span>' + esc(b.label) + '</span><span style="color:' + col + '">' + b.remainingPct.toFixed(1) + '% left</span></div>' +
      '<div class="s">Resets in ' + fmtCd(b.remainingMs) + ' (' + esc(fmtResetAt(b.resetTime)) + ')</div>' +
      mismatchNote +
      '<div class="d"></div>' +
      '<div class="r"><span class="k" style="opacity:1;font-weight:600;">Burnline</span><span class="v" style="color:' + bl.color + '">' + esc(bl.label) + '</span></div>' +
      liveRows +
      '<div class="r"><span class="k">Safe speed</span><span class="v">' + esc(bl.safePace) + '</span></div>' +
      '<div class="d"></div>' +
      '<div class="r"><span class="k">Session usage</span><span class="v">' + b.usedPct.toFixed(1) + '% · ' + fmtTok(b.cycleTokens) + '</span></div>' +
      '<div class="r"><span class="k">Session cost</span><span class="v">' + fmtMoney(b.cycleCostUsd) + '</span></div>' +
      est;
  }

  function ctxPopHtml(ctx, dark) {
    if (ctx.compacted) {
      return '<div class="t"><span>Context Window</span><span style="color:' + (dark ? '#30D158' : '#28A745') + '">Compacted</span></div>' +
        '<div class="s">Was ' + fmtTok(ctx.preCompactTokens ?? ctx.usedTokens) + ' / ' + fmtTok(ctx.maxTokens) + ' (' + (ctx.preCompactPct ?? ctx.pct).toFixed(1) + '%)</div>' +
        '<div class="n" style="margin-top:0">Exact new token count updates when your next message runs.</div>';
    }
    const col = ctxColor(ctx.pct, dark);
    const rows = (ctx.groups || []).map((g) =>
      '<div class="r"><span class="k"><span class="sw" style="background:' + g.color + '"></span>' + esc(g.name) + '</span>' +
      '<span class="v">' + fmtTok(g.tokens) + ' <span style="opacity:.55;font-weight:400">' + g.pct.toFixed(0) + '%</span></span></div>'
    ).join('');
    return '<div class="t"><span>Context Window</span><span style="color:' + col + '">' + ctx.pct.toFixed(1) + '% used</span></div>' +
      '<div class="s">' + fmtTok(ctx.usedTokens) + ' / ' + fmtTok(ctx.maxTokens) + ' tokens</div>' +
      rows + '<div class="d"></div>' +
      '<div class="r"><span class="k">Free headroom</span><span class="v">' + fmtTok(Math.max(0, ctx.maxTokens - ctx.usedTokens)) + '</span></div>';
  }

  const tbHost = document.createElement('div');
  tbHost.id = 'ag-meter-titlebar-host';
  tbHost.style.cssText = 'display:inline-flex;align-items:center;margin-right:8px;-webkit-app-region:no-drag;flex-shrink:1;min-width:0;max-width:100%;overflow:hidden;z-index:20;';
  const tbShadow = tbHost.attachShadow({ mode: 'open' });

  const cpHost = document.createElement('div');
  cpHost.id = 'ag-meter-composer-host';
  cpHost.style.cssText = 'display:flex;align-items:center;width:100%;margin-bottom:6px;pointer-events:auto;z-index:10;container-type:inline-size;min-width:0;';
  const cpShadow = cpHost.attachShadow({ mode: 'open' });

  let tbObservedEl = null;
  function syncTbSize() {
    if (!STATE.prefs.showTitlebar) return;
    const tb = document.querySelector('[class*="@container/titlebar"]');
    if (!tb) return;
    const w = tb.getBoundingClientRect().width;
    let sz = 'full';
    if (w < 250) sz = 'hide';
    else if (w < 430) sz = 'xs';
    else if (w < 600) sz = 'sm';
    STATE.tbSz = sz;
    tbHost.style.display = sz === 'hide' ? 'none' : 'inline-flex';
    const wrap = tbShadow.querySelector('.wrap');
    if (wrap) {
      wrap.classList.remove('sz-full', 'sz-sm', 'sz-xs');
      wrap.classList.add('sz-' + (sz === 'hide' ? 'xs' : sz));
    }
  }
  const tbRo = new ResizeObserver(() => {
    if (!window.__agMeterInstalled) { tbRo.disconnect(); return; }
    syncTbSize();
  });

  function findTitlebarAnchor() {
    const tb = document.querySelector('[class*="@container/titlebar"]');
    if (!tb) return null;
    let best = null;
    for (const g of tb.querySelectorAll('div')) {
      if (g.parentElement === tb) best = g;
    }
    return best || tb;
  }

  function findComposerCard() {
    const editors = document.querySelectorAll('[contenteditable="true"], textarea');
    let best = null;
    let bestBottom = -1;
    for (const ed of editors) {
      const r = ed.getBoundingClientRect();
      if (r.width < 180 || r.height < 18) continue;
      if (r.bottom > bestBottom) { bestBottom = r.bottom; best = ed; }
    }
    if (!best) return null;
    let cur = best;
    for (let i = 0; i < 6 && cur && cur.parentElement && cur.parentElement !== document.body; i += 1) {
      const cs = getComputedStyle(cur);
      const rad = parseFloat(cs.borderRadius) || 0;
      const bw = parseFloat(cs.borderTopWidth) || 0;
      const r = cur.getBoundingClientRect();
      if (rad >= 10 && r.width >= 260 && r.height >= 50 && (bw > 0 || cs.boxShadow !== 'none')) return cur;
      cur = cur.parentElement;
    }
    return best.parentElement;
  }

  function baseCss(dark) {
    const bg = dark ? 'rgba(30,30,34,.78)' : 'rgba(255,255,255,.82)';
    const border = dark ? 'rgba(255,255,255,.11)' : 'rgba(0,0,0,.1)';
    const text = dark ? '#F5F5F7' : '#1D1D1F';
    const sub = dark ? 'rgba(245,245,247,.6)' : 'rgba(29,29,31,.58)';
    return '.wrap{font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",system-ui,sans-serif;font-size:11px;line-height:1;color:' + text + ';display:inline-flex;align-items:center;gap:8px;padding:3px 9px;border-radius:999px;background:' + bg + ';border:1px solid ' + border + ';backdrop-filter:blur(16px);-webkit-backdrop-filter:blur(16px);font-variant-numeric:tabular-nums;white-space:nowrap;user-select:none;box-sizing:border-box;max-width:100%;overflow:hidden;}' +
      '.strip{width:100%;justify-content:space-between;border-radius:10px;padding:4px 10px;box-sizing:border-box;}' +
      '.grp{display:inline-flex;align-items:center;gap:8px;min-width:0;}' +
      '.item{display:inline-flex;align-items:center;gap:5px;cursor:pointer;padding:1.5px 4px;border-radius:6px;transition:background-color 140ms ease,transform 100ms ease;min-width:0;}' +
      '.item:hover,.item.active{background:' + (dark ? 'rgba(255,255,255,.11)' : 'rgba(0,0,0,.08)') + ';}' +
      '.item:active{transform:scale(.96);}' +
      '.qmeta{display:flex;flex-direction:column;gap:2px;line-height:1;}' +
      '.rst{font-size:8.5px;font-weight:500;color:' + sub + ';opacity:.82;line-height:1;}' +
      '.lbl{color:' + sub + ';font-size:10px;font-weight:500;}' +
      '.lbl-s{display:none;}' +
      '.val{font-weight:600;font-size:10.5px;line-height:1;}' +
      '.sep{width:1px;height:14px;background:' + border + ';flex-shrink:0;}' +
      '.dot{width:6px;height:6px;border-radius:99px;background:' + (dark ? '#30D158' : '#28A745') + ';flex-shrink:0;}' +
      '.dot.run{animation:p 1.7s ease-in-out infinite;}' +
      '@keyframes p{0%,100%{opacity:1}50%{opacity:.4}}' +
      '.wrap.sz-sm{gap:5px;padding:3px 7px;}' +
      '.wrap.sz-sm .item{gap:4px;padding:1.5px 3px;}' +
      '.wrap.sz-sm .lbl-l,.wrap.sz-sm .rst{display:none;}' +
      '.wrap.sz-sm .lbl-s{display:inline;}' +
      '.wrap.sz-sm .mbar{width:22px!important;}' +
      '.wrap.sz-xs{gap:4px;padding:2.5px 6px;}' +
      '.wrap.sz-xs .item{gap:3px;padding:1px 2.5px;}' +
      '.wrap.sz-xs .lbl-l,.wrap.sz-xs .lbl-s,.wrap.sz-xs .rst,.wrap.sz-xs .qmeta{display:none;}' +
      '.wrap.sz-xs .mbar{width:18px!important;}' +
      '@container (max-width:740px){' +
        '.strip{gap:6px;padding:4px 8px;}' +
        '.strip .grp{gap:5px;}' +
        '.strip .item{gap:4px;padding:1.5px 3px;}' +
        '.strip .lbl-l,.strip .rst{display:none;}' +
        '.strip .lbl-s{display:inline;}' +
        '.strip .mbar{width:26px!important;}' +
      '}' +
      '@container (max-width:530px){' +
        '.strip{flex-direction:column;align-items:stretch;gap:4px;padding:5px 8px;}' +
        '.strip .grp{justify-content:space-between;width:100%;}' +
        '.strip .item{flex:0 1 auto;}' +
      '}' +
      '@container (max-width:350px){' +
        '.strip{padding:5px 7px;gap:4px;}' +
        '.strip .grp{gap:3px;}' +
        '.strip .item{gap:3px;padding:1px 2px;}' +
        '.strip .stat-lbl{display:none;}' +
        '.strip .lbl-s{font-size:9px;}' +
        '.strip .val{font-size:10px;}' +
        '.strip .mbar{width:16px!important;}' +
      '}';
  }

  function renderMounts() {
    if (STATE.prefs.showTitlebar) {
      const tbAnchor = findTitlebarAnchor();
      if (tbAnchor && tbHost.parentElement !== tbAnchor) tbAnchor.insertBefore(tbHost, tbAnchor.firstChild);
      const tbBar = document.querySelector('[class*="@container/titlebar"]');
      if (tbBar && tbBar !== tbObservedEl) {
        if (tbObservedEl) tbRo.unobserve(tbObservedEl);
        tbObservedEl = tbBar;
        tbRo.observe(tbBar);
      }
      syncTbSize();
    } else {
      tbHost.style.display = 'none';
    }
    if (STATE.prefs.showComposer) {
      const card = findComposerCard();
      if (card && card.parentElement && cpHost.nextElementSibling !== card) card.parentElement.insertBefore(cpHost, card);
      cpHost.style.display = card ? 'flex' : 'none';
    } else {
      cpHost.style.display = 'none';
    }
  }

  function render() {
    renderMounts();
    if (!STATE.data?.ok) return;

    const dark = detectDark();
    const track = dark ? 'rgba(255,255,255,.15)' : 'rgba(0,0,0,.12)';
    const poolInfo = getActivePoolInfo();
    const pool = poolInfo.pool;
    const b5 = pool?.buckets?.find((b) => b.window === '5h');
    const bw = pool?.buckets?.find((b) => b.window === 'weekly');
    const chat = STATE.data.activeChat;
    const ctx = chat?.context;
    const style = STATE.prefs.qStyle === 'bars' ? 'bars' : 'rings';
    const tbStyle = STATE.prefs.titlebarStyle === 'bars' ? 'bars' : STATE.prefs.titlebarStyle === 'rings' ? 'rings' : style;
    const cpStyle = STATE.prefs.composerStyle === 'bars' ? 'bars' : STATE.prefs.composerStyle === 'rings' ? 'rings' : style;
    const prefix = poolInfo.prefix ? poolInfo.prefix + '·' : '';

    const renderQuotaItem = (b, key, mode, fullLabels = false) => {
      if (!b) return '';
      const col = remColor(b.remainingPct, dark);
      const showPace = mode === 'bars'
        ? STATE.prefs.paceOnBars !== false
        : STATE.prefs.paceOnRings !== false;
      const bl = getBurnline(b, bw, dark);
      const pLeft = showPace ? bl.targetPct : null;
      const pCol = bl.color;
      const halo = dark ? '#1E1E21' : '#FFFFFF';
      const vis = mode === 'bars'
        ? miniBar(b.remainingPct, col, track, pLeft, pCol, halo)
        : ringSvg(b.remainingPct, col, track, pLeft, pCol, halo);
      const lblLong = fullLabels ? (b.shortLabel === '5h' ? '5-Hour' : 'Weekly') : b.shortLabel;
      const lblShort = b.shortLabel === '5h' ? '5h' : 'Wk';
      const valStyle = b.remainingPct <= (STATE.prefs.warnPct ?? 30) ? ' style="color:' + col + '"' : '';
      return '<span class="item" data-tip="' + key + '">' + vis + '<span class="qmeta"><span class="lbl"><span class="lbl-l">' + prefix + lblLong + '</span><span class="lbl-s">' + prefix + lblShort + '</span></span><span class="rst">' + fmtCd(b.remainingMs) + '</span></span><span class="val"' + valStyle + '>' + Math.round(b.remainingPct) + '%</span></span>';
    };

    const ctxAlertStyle = ctx && ctx.pct >= 65 ? ' style="color:' + ctxColor(ctx.pct, dark) + '"' : '';
    const ctxLbl = '<span class="lbl"><span class="lbl-l">Context</span><span class="lbl-s">Ctx</span></span>';
    const ctxItemTb = ctx && ctx.maxTokens
      ? ctx.compacted
        ? '<span class="item" data-tip="ctx">' + ringSvg(0, dark ? '#30D158' : '#28A745', track) + ctxLbl + '<span class="val" style="color:' + (dark ? '#30D158' : '#28A745') + '">✓</span></span>'
        : '<span class="item" data-tip="ctx">' + ringSvg(ctx.pct, ctxColor(ctx.pct, dark), track) + ctxLbl + '<span class="val"' + ctxAlertStyle + '>' + Math.round(ctx.pct) + '%</span></span>'
      : '';
    const ctxItemCp = ctx && ctx.maxTokens
      ? ctx.compacted
        ? '<span class="item" data-tip="ctx">' + ringSvg(0, dark ? '#30D158' : '#28A745', track) + ctxLbl + '<span class="val" style="color:' + (dark ? '#30D158' : '#28A745') + '">✓</span></span>'
        : '<span class="item" data-tip="ctx">' + ringSvg(ctx.pct, ctxColor(ctx.pct, dark), track) + ctxLbl + '<span class="val"' + ctxAlertStyle + '>' + Math.round(ctx.pct) + '%</span></span>'
      : '';

    const tipHtmlFor = (k) => {
      if (k === '5h' && b5) return bucketPopHtml(poolInfo, b5, dark);
      if (k === 'wk' && bw) return bucketPopHtml(poolInfo, bw, dark);
      if (k === 'ctx' && ctx) return ctxPopHtml(ctx, dark);
      return '';
    };

    const bindTips = (root, scope) => {
      root.querySelectorAll('[data-tip]').forEach((el) => {
        const k = el.dataset.tip;
        const tipId = scope + ':' + k;
        el.dataset.tipId = tipId;
        el.classList.toggle('active', STATE.pinnedKey === tipId);
        el.onclick = (e) => {
          e.stopPropagation();
          if (STATE.pinnedKey === tipId) {
            hidePop(true);
            return;
          }
          const html = tipHtmlFor(k);
          if (!html) return;
          STATE.pinnedKey = tipId;
          STATE.pinnedScope = scope;
          STATE.pinnedTip = k;
          syncActiveItems();
          showPop(el, html, true);
        };
        el.onpointerenter = () => {
          if (STATE.pinnedKey) return;
          const html = tipHtmlFor(k);
          if (html) showPop(el, html, false);
        };
        el.onpointerleave = () => {
          if (STATE.pinnedKey) return;
          hidePop(false);
        };
      });
    };

    if (STATE.prefs.showTitlebar) {
      const szCls = 'sz-' + (STATE.tbSz === 'hide' ? 'xs' : (STATE.tbSz || 'full'));
      tbShadow.innerHTML = '<style>' + baseCss(dark) + '</style><div class="wrap ' + szCls + '">' +
        renderQuotaItem(bw, 'wk', tbStyle, true) + (bw && b5 ? '<span class="sep"></span>' : '') + renderQuotaItem(b5, '5h', tbStyle, true) + (ctxItemTb ? '<span class="sep"></span>' + ctxItemTb : '') + '</div>';
      bindTips(tbShadow, 'tb');
    }

    if (STATE.prefs.showComposer) {
      const last = chat?.lastStep;
      const runDot = '<span class="dot' + (chat?.isRunning ? ' run' : '') + '"></span>';
      const ttft = last?.ttftSec != null ? last.ttftSec : chat?.avgTtftSec;
      const lastTok = last ? (last.inputTokens || 0) + (last.cacheReadTokens || 0) + (last.outputTokens || 0) : 0;
      const parts = [];
      if (STATE.prefs.showThinkTime !== false) {
        parts.push('<span class="item" style="cursor:default" title="Think Time (time to first token)"><span class="lbl stat-lbl"><span class="lbl-l">Think Time</span><span class="lbl-s">Think</span></span><span class="val">' + (ttft != null ? ttft.toFixed(2) + 's' : '—') + '</span></span>');
      }
      if (STATE.prefs.showLastReply !== false) {
        parts.push('<span class="item" style="cursor:default" title="Last Reply total tokens"><span class="lbl stat-lbl"><span class="lbl-l">Last Reply</span><span class="lbl-s">Last</span></span><span class="val">' + (lastTok > 0 ? fmtTok(lastTok) : '—') + '</span></span>');
      }
      if (STATE.prefs.showChatCost !== false) {
        parts.push('<span class="item" style="cursor:default" title="Estimated Chat Cost"><span class="lbl stat-lbl"><span class="lbl-l">Chat Cost</span><span class="lbl-s">Cost</span></span><span class="val">' + (chat ? fmtMoney(chat.costUsd) : '—') + '</span></span>');
      }
      const leftStats = runDot + parts.join('<span class="sep"></span>');
      cpShadow.innerHTML = '<style>' + baseCss(dark) + '</style><div class="wrap strip">' +
        '<div class="grp">' + leftStats + '</div>' +
        '<div class="grp">' + renderQuotaItem(bw, 'wk', cpStyle, true) + (bw && b5 ? '<span class="sep"></span>' : '') + renderQuotaItem(b5, '5h', cpStyle, true) + (ctxItemCp ? '<span class="sep"></span>' + ctxItemCp : '') + '</div></div>';
      bindTips(cpShadow, 'cp');
    }

    if (STATE.pinnedKey && STATE.pinnedTip) {
      const root = STATE.pinnedScope === 'tb' ? tbShadow : cpShadow;
      const anchor = root.querySelector('[data-tip="' + STATE.pinnedTip + '"]');
      const html = tipHtmlFor(STATE.pinnedTip);
      if (anchor && html) showPop(anchor, html, true);
      else hidePop(true);
    }
  }

  const onDocPointerDown = (e) => {
    if (!STATE.pinnedKey) return;
    const path = e.composedPath ? e.composedPath() : [];
    if (path.includes(popEl) || path.includes(tbHost) || path.includes(cpHost)) return;
    hidePop(true);
  };
  const onDocKeyDown = (e) => {
    if (e.key === 'Escape' && STATE.pinnedKey) hidePop(true);
  };
  document.addEventListener('pointerdown', onDocPointerDown, true);
  document.addEventListener('keydown', onDocKeyDown, true);

  window.__agMeterUpdate = (data, prefs) => {
    STATE.data = data;
    if (prefs) STATE.prefs = { ...STATE.prefs, ...prefs };
    render();
  };

  window.__agMeterUnmount = () => {
    clearTimeout(STATE.hideTimer);
    tbRo.disconnect();
    document.removeEventListener('pointerdown', onDocPointerDown, true);
    document.removeEventListener('keydown', onDocKeyDown, true);
    tbHost.remove(); cpHost.remove(); popHost.remove();
    delete window.__agMeterInstalled;
    delete window.__agMeterUpdate;
    delete window.__agMeterUnmount;
    delete window.__agMeterReadHostContext;
  };

  const mo = new MutationObserver(() => {
    if (!window.__agMeterInstalled) { mo.disconnect(); return; }
    if ((STATE.prefs.showTitlebar && !tbHost.isConnected) || (STATE.prefs.showComposer && !cpHost.isConnected)) {
      renderMounts();
    }
  });
  mo.observe(document.body, { childList: true, subtree: true });
  return true;
})();`;
