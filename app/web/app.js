/* The Daily Number — web frontend.
   Zero dependencies. Communicates only with the local server (/api/*).
   All formula math is computed consistently by DNMath (math.js) on the server. */
(() => {
  'use strict';

  const $ = (s, r = document) => r.querySelector(s);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));

  const svg = p => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${p}</svg>`;
  const I = {
    today: svg('<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>'),
    bills: svg('<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M3 10h18M8 3v4M16 3v4"/><path d="M9 16l2 2 4-4"/>'),
    debts: svg('<rect x="2" y="5" width="20" height="14" rx="3"/><path d="M2 10h20"/>'),
    mirror: svg('<path d="M8 6h13M8 12h13M8 18h13"/><circle cx="4" cy="6" r="1"/><circle cx="4" cy="12" r="1"/><circle cx="4" cy="18" r="1"/>'),
    bank: svg('<path d="M3 10l9-6 9 6"/><path d="M5 10v8M10 10v8M14 10v8M19 10v8M3 20h18"/>'),
    sun: svg('<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>'),
    moon: svg('<path d="M20 13.5A8.5 8.5 0 1 1 10.5 4a7 7 0 0 0 9.5 9.5z"/>')
  };

  let csrfToken = null;
  let STATE = null;
  let REGISTER = null;
  let currency = 'USD';
  let regFilter = 'all';
  let balanceRefreshPending = false;
  let toastTimer = null;
  let bannerTimer = null;

  function moneyCents(cents) {
    if (cents === null || cents === undefined) return '—';
    return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(cents / 100);
  }

  function moneyDollars(n) {
    if (n === null || n === undefined) return '—';
    return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(Number(n));
  }

  function fmtDate(s) {
    if (!s) return '—';
    const d = new Date(s + 'T12:00:00Z');
    return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
  }

  function fmtDateTime(iso) {
    if (!iso) return 'Not yet';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  }

  function fmtRelativeTime(iso) {
    if (!iso) return '';
    const ms = Date.now() - new Date(iso).getTime();
    if (!Number.isFinite(ms)) return fmtDateTime(iso);
    if (ms < 60_000) return 'just now';
    const mins = Math.floor(ms / 60_000);
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    return fmtDateTime(iso);
  }

  function getBalanceFreshnessInfo() {
    const cfg = (STATE && STATE.config) || {};
    const sync = (STATE && STATE.syncStatus) || {};
    const bf = (STATE && STATE.balanceFreshness) || sync.balanceFreshness || {};
    const items = (STATE && STATE.plaidItems) || [];
    const activeItems = items.filter(i => i.status !== 'disconnected');
    const source = bf.source === 'realtime' ? 'realtime' : bf.source === 'mixed' ? 'mixed' : 'cached';
    const updatedAt = bf.updatedAt || sync.underlyingDataFreshnessAt || sync.lastSuccessfulSyncAt || null;
    const isDemo = !cfg.plaidConfigured || (STATE && STATE.source === 'demo-seed');
    const rel = updatedAt ? fmtRelativeTime(updatedAt) : '';

    let pillText = '';
    let detailLabel = '';
    let badgeClass = 'cached';

    if (source === 'realtime') {
      pillText = `Real-time balance · ${rel || fmtDateTime(updatedAt)}`;
      detailLabel = `Real-time pull (${fmtDateTime(updatedAt)})`;
      badgeClass = 'realtime';
    } else if (source === 'mixed') {
      pillText = 'Mixed balances (some real-time, some cached)';
      detailLabel = `Mixed (oldest ${fmtDateTime(updatedAt)})`;
      badgeClass = 'cached';
    } else if (isDemo) {
      pillText = 'Cached balance (demo seed)';
      detailLabel = `Cached (demo seed${updatedAt ? ' · ' + fmtDateTime(updatedAt) : ''})`;
      badgeClass = 'cached';
    } else {
      pillText = `Cached balance (Transactions sync)${rel ? ' · ' + rel : ''}`;
      detailLabel = `Cached (Transactions sync · ${fmtDateTime(updatedAt)})`;
      badgeClass = 'cached';
    }

    const productAvailable = bf.productAvailable !== false;
    let canRefresh = false;
    let disabledReason = null;

    if (!cfg.plaidConfigured) {
      disabledReason = 'Unavailable in demo mode — showing cached demo balances.';
    } else if (!cfg.balanceRefreshEnabled) {
      disabledReason = 'Disabled (BALANCE_REFRESH_ENABLED=false) — showing cached balances from Transactions sync.';
    } else if (!productAvailable) {
      disabledReason = 'Plaid Balance product is not enabled on this Plaid account — degraded to cached-only balances.';
    } else if (activeItems.length === 0) {
      disabledReason = 'Connect a bank on the Bank tab before running a real-time balance refresh.';
    } else {
      canRefresh = true;
    }

    return {
      source,
      updatedAt,
      lastRealtimeRefreshAt: bf.lastRealtimeRefreshAt || null,
      productAvailable,
      pillText,
      detailLabel,
      badgeClass,
      canRefresh,
      disabledReason
    };
  }

  function renderRefreshButtonBlock(freshInfo) {
    if (balanceRefreshPending) {
      return `
        <div class="refresh-box">
          <button class="btn sm refresh-btn spinning" disabled aria-busy="true">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.6-5.9"/><path d="M20 4v5h-5"/></svg>
            <span>Refreshing live balances from bank… (3–30s)</span>
          </button>
          <p class="muted small" style="margin-top:6px">Waiting for Plaid to pull current balances directly from your bank. Typical wait is 3–11s, occasionally 30s+.</p>
        </div>`;
    }
    if (freshInfo.canRefresh) {
      return `
        <div class="refresh-box">
          <button class="btn sm refresh-btn" data-act="refresh-balance">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 12a8 8 0 1 1-2.6-5.9"/><path d="M20 4v5h-5"/></svg>
            <span>Refresh now (real-time)</span>
          </button>
          <p class="muted small" style="margin-top:6px">On-demand only (~3–30s wait). Calls Plaid Balance directly — each refresh may incur a per-call charge on your Plaid account.</p>
        </div>`;
    }
    return `
      <div class="refresh-box">
        <button class="btn sm refresh-btn" disabled title="${esc(freshInfo.disabledReason || 'Not enabled')}">Refresh now (real-time)</button>
        <p class="muted small" style="margin-top:6px">${esc(freshInfo.disabledReason || 'Real-time balance refresh is not enabled.')}</p>
      </div>`;
  }

  function agentBadge(lastEdit) {
    if (!lastEdit || lastEdit.actorType !== 'agent') return '';
    return `<span class="badge agent" title="Edited by agent ${esc(lastEdit.by)} at ${esc(lastEdit.at || '')}">Agent edit · ${esc(lastEdit.by)}</span>`;
  }

  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 4200);
  }

  function showBanner(msg) {
    const b = $('#banner');
    b.firstElementChild.textContent = msg;
    b.classList.add('show');
    clearTimeout(bannerTimer);
    bannerTimer = setTimeout(() => b.classList.remove('show'), 7500);
  }

  async function api(method, url, body) {
    const headers = {};
    if (method !== 'GET') {
      headers['content-type'] = 'application/json';
      if (csrfToken) headers['x-csrf-token'] = csrfToken;
    }
    const res = await fetch(url, {
      method,
      headers,
      body: method !== 'GET' ? JSON.stringify(body || {}) : undefined
    });
    if (res.status === 401 && url !== '/api/auth/login') {
      showLoginGate();
      throw new Error('Session expired — please sign in again.');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  function setTheme(theme) {
    document.documentElement.dataset.theme = theme;
    $('#theme-btn').innerHTML = theme === 'morning' ? I.moon : I.sun;
    $('meta[name="theme-color"]').content = theme === 'morning' ? '#fbf5ea' : '#17141f';
    localStorage.setItem('dn-theme', theme);
  }

  function openSheet(title, html) {
    $('#sheet-title').textContent = title;
    $('#sheet-body').innerHTML = html;
    $('#sheet-body').scrollTop = 0;
    $('#sheet').classList.add('show');
    $('#scrim').classList.add('show');
  }

  function closeSheet() {
    $('#sheet').classList.remove('show');
    $('#scrim').classList.remove('show');
  }

  /* ---------- tabs ---------- */
  const TABS = [
    ['today', 'Today'],
    ['bills', 'Bills'],
    ['debts', 'Debts'],
    ['mirror', 'Mirror'],
    ['bank', 'Bank']
  ];
  const pagesEl = $('#pages');
  const tabsEl = $('#tabs');
  const pillEl = $('#pill');
  let activeTab = 0;

  TABS.forEach(([k, label], i) => {
    const btn = document.createElement('button');
    btn.className = 'tab' + (i === 0 ? ' on' : '');
    btn.dataset.act = 'tab';
    btn.dataset.i = i;
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', i === 0 ? 'true' : 'false');
    btn.innerHTML = I[k] + `<span>${label}</span>`;
    tabsEl.appendChild(btn);
  });

  function placePill() {
    const w = (tabsEl.clientWidth - 16) / TABS.length;
    const p = pagesEl.scrollLeft / (pagesEl.clientWidth || 1);
    pillEl.style.width = `${w}px`;
    pillEl.style.transform = `translateX(${p * w}px)`;
    const idx = Math.max(0, Math.min(TABS.length - 1, Math.round(p)));
    if (idx !== activeTab) {
      activeTab = idx;
      tabsEl.querySelectorAll('.tab').forEach((t, j) => {
        t.classList.toggle('on', j === idx);
        t.setAttribute('aria-selected', j === idx ? 'true' : 'false');
      });
    }
  }

  let scrollRaf;
  pagesEl.addEventListener('scroll', () => {
    cancelAnimationFrame(scrollRaf);
    scrollRaf = requestAnimationFrame(placePill);
  }, { passive: true });
  addEventListener('resize', placePill);

  function goTab(i, instant = false) {
    pagesEl.scrollTo({ left: i * pagesEl.clientWidth, behavior: instant ? 'auto' : 'smooth' });
  }

  /* ---------- Renderers ---------- */
  function isStaleFreshness(iso) {
    if (!iso) return false;
    const ageMs = Date.now() - new Date(iso).getTime();
    return Number.isFinite(ageMs) && ageMs > 24 * 60 * 60 * 1000;
  }

  function renderToday() {
    const f = STATE.formula;
    const ops = f.operands;
    const sync = STATE.syncStatus || {};
    const freshInfo = getBalanceFreshnessInfo();
    const items = STATE.plaidItems || [];
    const needsReconnect = items.filter(i => i.status === 'login_required' || i.status === 'revoked' || i.status === 'error');
    const cashAccounts = (STATE.accounts || []).filter(a => DNMath.isCashEligible(a));

    let heroValueHtml = '';
    let heroSub = `${f.days} day${f.days === 1 ? '' : 's'} through ${fmtDate(f.windowEnd)} (next payday ${fmtDate(f.nextPayday)})`;
    let heroLine = 'Available cash minus unpaid bills and cushion, split across the days until payday.';

    if (f.status === 'missing_balance') {
      heroValueHtml = `<div class="big missing">Balance missing</div>`;
      heroLine = 'One or more selected cash accounts did not report an available balance. Refusing to guess.';
    } else if (f.isShortfall) {
      heroValueHtml = `
        <div class="big"><sup>$</sup><span>0</span></div>
        <div class="shortfall-pill">Shortfall: ${esc(moneyCents(f.shortfallCents))}</div>`;
      heroLine = 'Reserved obligations plus cushion exceed current spendable cash.';
    } else {
      const whole = Math.floor(f.dailyCents / 100);
      const rem = String(f.dailyCents % 100).padStart(2, '0');
      heroValueHtml = `<div class="big"><sup>$</sup><span>${whole.toLocaleString('en-US')}${rem !== '00' ? `<small style="font-size:.42em">.${rem}</small>` : ''}</span></div>`;
      heroLine = 'Safe to spend per day while keeping every upcoming bill and your cushion covered.';
    }

    const reconnectHtml = needsReconnect.map(it => `
      <div class="card danger">
        <b>Bank reconnection required: ${esc(it.institutionName)}</b>
        <p class="small" style="margin-top:4px">Status: <b>${esc(it.status)}</b>${it.errorCode ? ` (${esc(it.errorCode)})` : ''}. Showing last known figures until reconnected.</p>
        <div class="btnrow">
          <a class="btn primary sm" href="/connect.html?mode=update&itemId=${encodeURIComponent(it.itemId)}">Reconnect via Link update mode</a>
        </div>
      </div>`).join('');

    const cardDueWarnHtml = (f.warnings || [])
      .filter(w => w.code === 'card_due_date_missing')
      .map(w => `
      <div class="card danger">
        <b>Credit card due date missing: ${esc(w.accountName)}</b>
        <p class="small" style="margin-top:6px">${esc(w.message)}</p>
        <div class="btnrow">
          <button class="btn primary sm" data-act="edit-card" data-id="${esc(w.accountId)}">Set due date</button>
        </div>
      </div>`).join('');

    const cashWarnHtml = (f.cashLocationWarnings || []).map(w => `
      <div class="card warn">
        <b>Cash-location warning: ${esc(w.accountName)}</b>
        <p class="small" style="margin-top:6px">${esc(w.message)}</p>
      </div>`).join('');

    const staleCheckIso = freshInfo.source === 'realtime' ? freshInfo.updatedAt : sync.underlyingDataFreshnessAt;
    const staleHtml = isStaleFreshness(staleCheckIso) ? `
      <div class="card warn">
        <b>Bank data may be stale</b>
        <p class="small" style="margin-top:4px">Underlying bank data freshness is from ${esc(fmtDateTime(sync.underlyingDataFreshnessAt))}. Plaid refreshes banks roughly 1–4 times a day; hourly polling does not force an immediate bank refresh.</p>
      </div>` : '';

    const donateHtml = STATE.donateUrl
      ? `<p style="margin-top:6px"><a href="${esc(STATE.donateUrl)}" target="_blank" rel="noopener noreferrer">Support The Daily Number (optional donation)</a></p>`
      : '';

    $('#p-today').innerHTML = `
      <div class="hero">
        <div class="eyebrow">Safe to spend today</div>
        ${heroValueHtml}
        <div class="line">${esc(heroLine)}</div>
        <div class="sub">${esc(heroSub)}</div>
        <div class="freshness-pill ${esc(freshInfo.badgeClass)}" title="Balance updated: ${esc(fmtDateTime(freshInfo.updatedAt))}">${esc(freshInfo.pillText)}</div>
      </div>

      ${reconnectHtml}
      ${cardDueWarnHtml}
      ${cashWarnHtml}
      ${staleHtml}

      <h2>How this number is calculated</h2>
      <div class="card">
        <div class="formula-grid">
          <span class="lbl">Spendable cash (available balances)</span>
          <span class="val">${esc(moneyCents(ops.spendableCashCents))}</span>
          <span class="lbl">− Reserved unpaid bills (${f.reservedItems.length})</span>
          <span class="val">−${esc(moneyCents(ops.reservedCents))}</span>
          <span class="lbl">− Cushion ${agentBadge(STATE.books.cushionLastEdit)}</span>
          <span class="val">−${esc(moneyCents(ops.cushionCents))}</span>
          <div class="divider"></div>
          <span class="lbl"><b>Net available across ${f.days} day${f.days === 1 ? '' : 's'}</b></span>
          <span class="val">${esc(moneyCents(ops.netSafeCents))}</span>
        </div>
        <p class="muted small" style="margin-top:10px">Pending charges are not subtracted again (available balances already reflect them). Expected income never raises the number before it lands.</p>
        <div class="btnrow">
          <button class="btn sm" data-act="edit-cushion">Edit cushion</button>
          <button class="btn sm" data-act="edit-payday">Edit payday ${agentBadge(STATE.books.payday && STATE.books.payday.lastEdit)}</button>
        </div>
      </div>

      <h2>Cash accounts</h2>
      <div class="card list">
        ${cashAccounts.length ? cashAccounts.map(a => {
          const selected = DNMath.isSelectedCashAccount(a);
          const avail = a.balances ? a.balances.available : null;
          const cur = a.balances ? a.balances.current : null;
          const acctRealtime = a.balanceSource === 'realtime';
          const acctTag = acctRealtime
            ? `<span class="badge realtime">Real-time · ${esc(fmtRelativeTime(a.balancesUpdatedAt) || 'just now')}</span>`
            : `<span class="badge cached">Cached</span>`;
          return `<div class="row">
            <div class="tx">
              <b>${esc(a.displayName || a.name)}${a.mask ? ` …${esc(a.mask)}` : ''} ${acctTag} ${agentBadge(a.lastEdit)}</b>
              <span>${esc(a.institution || '')} · ${esc(a.subtype || 'cash')} · ${selected ? 'Included in spendable cash' : 'Excluded from cash'}</span>
              ${cur != null && avail != null && cur !== avail ? `<span>Current: ${esc(moneyDollars(cur))} (pending already reflected in available)</span>` : ''}
            </div>
            <div class="am">
              ${avail != null ? esc(moneyDollars(avail)) : '<span style="color:var(--peach)">Missing</span>'}
              <span>available</span>
              <button class="link small" data-act="toggle-cash" data-id="${esc(a.id)}" data-selected="${selected ? '1' : '0'}">${selected ? 'Exclude' : 'Include'}</button>
            </div>
          </div>`;
        }).join('') : '<p class="muted small" style="padding:10px 0">No cash accounts yet. Connect a bank on the Bank tab or load demo seed data.</p>'}
      </div>

      <h2>Sync &amp; balance freshness</h2>
      <div class="card">
        <div class="formula-grid">
          <span class="lbl">Displayed balances</span>
          <span class="val"><span class="badge ${esc(freshInfo.badgeClass)}" style="margin-left:0">${esc(freshInfo.source === 'realtime' ? 'Real-time pull' : freshInfo.source === 'mixed' ? 'Mixed' : 'Cached')}</span></span>
          <span class="lbl">Balances updated</span>
          <span class="val">${esc(fmtDateTime(freshInfo.updatedAt))}</span>
          <span class="lbl">Last successful sync</span>
          <span class="val">${esc(fmtDateTime(sync.lastSuccessfulSyncAt))}</span>
          <span class="lbl">Underlying bank data freshness</span>
          <span class="val">${esc(fmtDateTime(sync.underlyingDataFreshnessAt))}</span>
          ${freshInfo.source === 'cached' && freshInfo.lastRealtimeRefreshAt ? `
            <span class="lbl">Last real-time pull</span>
            <span class="val">${esc(fmtDateTime(freshInfo.lastRealtimeRefreshAt))}</span>` : ''}
        </div>
        <p class="muted small" style="margin-top:8px">Ordinary sync polls Plaid Transactions (cached balances; banks update roughly 1–4 times/day) and never calls paid balance endpoints automatically.</p>
        ${renderRefreshButtonBlock(freshInfo)}
      </div>

      <div class="footer-note">
        <p>Read-only against your money — The Daily Number never pays, transfers, or moves funds.</p>
        ${donateHtml}
      </div>`;
  }

  function renderBills() {
    const f = STATE.formula;
    const promises = STATE.books.promises || [];
    const byId = new Map(promises.map(p => [p.id, p]));
    const accounts = STATE.accounts || [];
    const acctName = id => {
      const a = accounts.find(x => x.id === id);
      return a ? (a.displayName || a.name) : null;
    };

    const renderBillRow = (item, badgeHtml, allowActions) => {
      const src = byId.get(item.id);
      const fromAcct = item.payFromAccountId ? acctName(item.payFromAccountId) : null;
      return `<div class="card">
        <div style="display:flex;justify-content:space-between;gap:10px;align-items:baseline">
          <b>${esc(item.name)} ${src ? agentBadge(src.lastEdit) : ''}</b>
          <b>${esc(moneyCents(item.amountCents))}</b>
        </div>
        <div class="small muted" style="margin-top:4px">
          Due ${esc(fmtDate(item.dueDate))} ${badgeHtml}
          ${fromAcct ? ` · From ${esc(fromAcct)}` : ''}
        </div>
        ${allowActions ? `<div class="btnrow">
          ${item.payUrl ? `<a class="btn primary sm" href="${esc(item.payUrl)}" target="_blank" rel="noopener noreferrer">Pay at biller</a>` : ''}
          ${(item.kind === 'promise' || item.kind === 'credit_card' || item.kind === 'debt') ? `<button class="btn sm" data-act="mark-paid" data-kind="${esc(item.kind)}" data-id="${esc(item.kind === 'credit_card' ? (item.accountId || String(item.id).replace(/^cc-pay-/, '')) : item.id)}" data-cycle="${esc(item.dueDate)}">Mark paid</button>` : ''}
          ${item.kind === 'promise' ? `<button class="btn quiet sm" data-act="edit-bill" data-id="${esc(item.id)}">Edit</button>` : ''}
        </div>` : ''}
      </div>`;
    };

    $('#p-bills').innerHTML = `
      <div class="pagehead">
        <h1>Bills &amp; Promises</h1>
        <p class="lede">Unpaid bills due through ${esc(fmtDate(f.windowEnd))} plus overdue bills are reserved before your daily number. A bill stops being reserved once it posts or is marked paid.</p>
      </div>
      <button class="btn primary" data-act="add-bill">+ Add bill</button>

      <h2>Reserved this pay period (${f.reservedItems.length} · ${esc(moneyCents(f.operands.reservedCents))})</h2>
      ${f.reservedItems.length
        ? f.reservedItems.map(r => renderBillRow(
            r,
            r.overdue ? `<span class="badge overdue">Overdue ${r.daysOverdue}d</span>` : `<span class="badge due">Reserved</span>`,
            true
          )).join('')
        : '<div class="card"><p class="muted small">No unpaid bills reserved before next payday.</p></div>'}

      <h2>Upcoming after payday (${f.upcomingItems.length})</h2>
      ${f.upcomingItems.length
        ? f.upcomingItems.map(u => renderBillRow(u, `<span class="badge">After payday</span>`, true)).join('')
        : '<div class="card"><p class="muted small">No bills scheduled after payday yet.</p></div>'}

      <h2>Paid (${f.paidItems.length})</h2>
      ${f.paidItems.length
        ? f.paidItems.map(p => renderBillRow(p, `<span class="badge paid">Paid${p.paidDate ? ' · ' + esc(fmtDate(p.paidDate)) : ''}</span>`, false)).join('')
        : '<div class="card"><p class="muted small">No paid bills in the current cycle yet.</p></div>'}`;
  }

  function renderDebts() {
    const f = STATE.formula;
    const cards = (STATE.accounts || []).filter(a => DNMath.isCreditCard(a));
    const otherDebts = (STATE.books.debts || []).filter(d => d.status === 'active');

    $('#p-debts').innerHTML = `
      <div class="pagehead">
        <h1>Debts &amp; Credit Cards</h1>
        <p class="lede">Total tracked debt: <b>${esc(moneyCents(f.totalDebtCents))}</b>. Credit limits never count as cash; next card payments are reserved as bills according to your setting.</p>
      </div>
      <button class="btn primary" data-act="add-debt">+ Add debt</button>

      <h2>Credit cards (${cards.length})</h2>
      ${cards.length ? cards.map(c => {
        const cur = c.balances ? c.balances.current : 0;
        const lim = c.balances ? c.balances.limit : null;
        const payCents = DNMath.creditCardPaymentCents(c);
        const missingDue = payCents > 0 && !c.nextDue && c.dueDay == null;
        const openCycle = (f.reservedItems || []).find(r => r.kind === 'credit_card' && (r.accountId === c.id || r.id === `cc-pay-${c.id}`))
          || (f.upcomingItems || []).find(u => u.kind === 'credit_card' && (u.accountId === c.id || u.id === `cc-pay-${c.id}`));
        return `<div class="card${missingDue ? ' danger' : ''}">
          <div style="display:flex;justify-content:space-between;gap:10px;align-items:baseline">
            <b>${esc(c.displayName || c.name)}${c.mask ? ` …${esc(c.mask)}` : ''} ${agentBadge(c.lastEdit)}</b>
            <b>${esc(moneyDollars(cur))}</b>
          </div>
          <p class="muted small" style="margin-top:4px">
            Payment mode: <b>${esc(c.paymentMode || 'statement')}</b> · Reserved payment: <b>${esc(moneyCents(payCents))}</b>
            ${c.nextDue ? ` · Due ${esc(fmtDate(c.nextDue))}` : (c.dueDay != null ? ` · Due day ${esc(c.dueDay)}` : '')}
            ${lim != null ? ` · Limit ${esc(moneyDollars(lim))} (not cash)` : ''}
          </p>
          ${missingDue ? `<p class="small" style="margin-top:6px"><span class="badge overdue">Due date missing</span> Reserved conservatively as due today until you set a due date or due day.</p>` : ''}
          <div class="btnrow">
            <button class="btn sm" data-act="edit-card" data-id="${esc(c.id)}">Payment settings</button>
            ${openCycle ? `<button class="btn sm" data-act="mark-paid" data-kind="credit_card" data-id="${esc(c.id)}" data-cycle="${esc(openCycle.dueDate)}">Mark paid (${esc(fmtDate(openCycle.dueDate))})</button>` : ''}
          </div>
        </div>`;
      }).join('') : '<div class="card"><p class="muted small">No connected credit cards.</p></div>'}

      <h2>Other debts (${otherDebts.length})</h2>
      ${otherDebts.length ? otherDebts.map(d => {
        const openCycle = (f.reservedItems || []).find(r => r.kind === 'debt' && r.id === d.id)
          || (f.upcomingItems || []).find(u => u.kind === 'debt' && u.id === d.id);
        return `
        <div class="card">
          <div style="display:flex;justify-content:space-between;gap:10px;align-items:baseline">
            <b>${esc(d.name)} ${agentBadge(d.lastEdit)}</b>
            <b>${esc(moneyDollars(d.balance))}</b>
          </div>
          <p class="muted small" style="margin-top:4px">
            Monthly payment: ${esc(moneyDollars(d.monthlyPayment || 0))}
            ${d.nextDue ? ` · Next due ${esc(fmtDate(d.nextDue))}` : (d.dueDay != null ? ` · Due day ${esc(d.dueDay)}` : '')}
          </p>
          <div class="btnrow">
            <button class="btn sm" data-act="edit-debt" data-id="${esc(d.id)}">Edit</button>
            ${openCycle ? `<button class="btn sm" data-act="mark-paid" data-kind="debt" data-id="${esc(d.id)}" data-cycle="${esc(openCycle.dueDate)}">Mark paid (${esc(fmtDate(openCycle.dueDate))})</button>` : ''}
            <button class="btn quiet sm" data-act="payoff-debt" data-id="${esc(d.id)}">Mark paid off</button>
          </div>
        </div>`;
      }).join('') : '<div class="card"><p class="muted small">No other tracked debts.</p></div>'}

      <h2>Expected income (never counted before it lands)</h2>
      <div class="card list">
        ${(STATE.books.income || []).filter(i => i.status !== 'retired').map(i => `
          <div class="row">
            <div class="tx"><b>${esc(i.name)} ${agentBadge(i.lastEdit)}</b><span>${esc(i.cadence || 'biweekly')}${i.nextDate ? ` · Expected ${esc(fmtDate(i.nextDate))}` : ''}</span></div>
            <div class="am pos">+${esc(moneyDollars(i.amount))}<span>expected only</span></div>
          </div>`).join('') || '<p class="muted small" style="padding:10px 0">No expected income entries recorded.</p>'}
      </div>`;
  }

  function renderMirror() {
    const accounts = STATE.accounts || [];
    const txs = (REGISTER && REGISTER.transactions) || [];
    const filtered = regFilter === 'all' ? txs : txs.filter(t => t.accountId === regFilter);

    let lastDate = '';
    const rows = filtered.slice(0, 200).map(t => {
      const head = t.date !== lastDate ? `<div class="dayhead">${esc(fmtDate(t.date))}</div>` : '';
      lastDate = t.date;
      return `${head}<button class="row" data-act="annotate-tx" data-id="${esc(t.id)}">
        <div class="tx">
          <b>${esc(t.name || 'Unnamed transaction')}${t.pending ? '<span class="badge pending">Pending</span>' : ''} ${agentBadge(t.lastEdit)}</b>
          <span>${esc(t.accountName || t.accountId)} · ${esc(t.category || 'Uncategorized')}${t.subcategory ? ' / ' + esc(t.subcategory) : ''}${t.note ? ' · ' + esc(t.note) : ''}</span>
        </div>
        <div class="am ${t.direction === 'in' ? 'pos' : ''}">${t.direction === 'in' ? '+' : '−'}${esc(moneyDollars(t.amount))}</div>
      </button>`;
    }).join('');

    $('#p-mirror').innerHTML = `
      <div class="pagehead">
        <h1>Mirror</h1>
        <p class="lede">Imported bank transactions (read-only). Tap any transaction to annotate its category or note — annotations are stored separately and never erased by sync.</p>
      </div>
      <div class="regtools">
        <button class="chipbtn ${regFilter === 'all' ? 'on' : ''}" data-act="reg-filter" data-v="all">All (${txs.length})</button>
        ${accounts.map(a => `<button class="chipbtn ${regFilter === a.id ? 'on' : ''}" data-act="reg-filter" data-v="${esc(a.id)}">${esc(a.displayName || a.name)}</button>`).join('')}
      </div>
      <div class="card list">${rows || '<p class="muted small" style="padding:10px 0">No transactions in this view.</p>'}</div>`;
  }

  function renderBankAndAudit() {
    const items = STATE.plaidItems || [];
    const audit = STATE.recentAudit || [];
    const plaidConfigured = STATE.config && STATE.config.plaidConfigured;
    const freshInfo = getBalanceFreshnessInfo();

    $('#p-bank').innerHTML = `
      <div class="pagehead">
        <h1>Bank Connections &amp; Audit</h1>
        <p class="lede">Mode: <b>${esc(STATE.config ? STATE.config.plaidEnv : 'demo')}</b> · Sync cadence: <b>${esc(STATE.config ? STATE.config.syncInterval : '—')}</b> · Real-time balance refresh: <b>${esc(freshInfo.canRefresh ? 'enabled (on-demand)' : 'cached-only')}</b>. Polling only — no webhooks.</p>
      </div>

      ${plaidConfigured ? `
        <div class="btnrow">
          <a class="btn primary" href="/connect.html">Connect a bank</a>
          <button class="btn" data-act="sync">Sync transactions</button>
        </div>
        <div class="card">
          <b>On-demand real-time balance refresh</b>
          ${renderRefreshButtonBlock(freshInfo)}
        </div>` : `
        <div class="card">
          <b>Demo mode active</b>
          <p class="muted small" style="margin-top:4px">No Plaid credentials are configured. Follow RUNBOOK.md when ready to test Plaid Sandbox or Production.</p>
        </div>`}

      <h2>Connected institutions (${items.length})</h2>
      ${items.length ? items.map(it => `
        <div class="card">
          <div style="display:flex;justify-content:space-between;gap:8px;align-items:baseline">
            <b>${esc(it.institutionName)}</b>
            <span class="badge ${it.status === 'connected' ? 'paid' : 'overdue'}">${esc(it.status)}</span>
          </div>
          <p class="muted small" style="margin-top:6px">
            Item: <code>${esc(it.itemId)}</code><br>
            Displayed balances: <b>${esc(it.balanceSource === 'realtime' ? 'Real-time pull' : 'Cached (Transactions sync)')}</b> (${esc(fmtDateTime(it.balanceUpdatedAt))})<br>
            Last successful sync: ${esc(fmtDateTime(it.lastSuccessfulSyncAt))}<br>
            Underlying bank freshness: ${esc(fmtDateTime(it.underlyingDataFreshnessAt))}
            ${it.balanceProductAvailable === false ? '<br><span style="color:var(--peach)">Plaid Balance product unavailable on this Item — cached-only.</span>' : ''}
            ${it.errorMessage ? `<br><span style="color:var(--rose)">${esc(it.errorMessage)}</span>` : ''}
          </p>
          <div class="btnrow">
            <a class="btn sm" href="/connect.html?mode=update&itemId=${encodeURIComponent(it.itemId)}">Reconnect (update mode)</a>
            <button class="btn danger sm" data-act="disconnect-item" data-id="${esc(it.itemId)}" data-name="${esc(it.institutionName)}">Disconnect via Plaid</button>
          </div>
        </div>`).join('') : '<div class="card"><p class="muted small">No Plaid Items connected in this data directory.</p></div>'}

      <h2>Recent audit log (${audit.length})</h2>
      <div class="card list">
        ${audit.length ? audit.map(a => `
          <div class="row">
            <div class="tx">
              <b>${esc(a.action)} ${a.actorType === 'agent' ? `<span class="badge agent">Agent · ${esc(a.actor)}</span>` : `<span class="badge">${esc(a.actorType)} · ${esc(a.actor)}</span>`}</b>
              <span>${esc(fmtDateTime(a.ts))} · ${esc(a.entityType)}${a.entityId ? ` (${esc(a.entityId)})` : ''}${a.note ? ' · ' + esc(a.note) : ''}</span>
            </div>
          </div>`).join('') : '<p class="muted small" style="padding:10px 0">No audit entries yet.</p>'}
      </div>`;
  }

  function renderAll() {
    $('#today').textContent = fmtDate(STATE.formula.today);
    const syncIso = STATE.syncStatus && STATE.syncStatus.lastSuccessfulSyncAt;
    $('#sync-stamp').textContent = syncIso ? `Synced ${fmtDateTime(syncIso)}` : (STATE.config.plaidConfigured ? 'Not synced yet' : 'Demo mode');
    renderToday();
    renderBills();
    renderDebts();
    renderMirror();
    renderBankAndAudit();
    placePill();
  }

  async function loadAll() {
    const [st, reg] = await Promise.all([
      api('GET', '/api/state'),
      api('GET', '/api/register?limit=500')
    ]);
    STATE = st;
    REGISTER = reg;
    currency = (st.config && st.config.currency) || 'USD';
    renderAll();
  }

  /* ---------- Edit sheets ---------- */
  function openCushionSheet() {
    openSheet('Edit Cushion', `
      <div class="field"><label for="e-cushion">Safety cushion (${esc(currency)})</label>
        <input id="e-cushion" type="number" min="0" step="0.01" value="${esc(STATE.books.cushion ?? 0)}">
      </div>
      <p class="muted small">Your cushion is held back before dividing cash across the days until payday.</p>
      <button class="btn primary" data-act="save-cushion">Save cushion</button>`);
  }

  function openPaydaySheet() {
    const p = STATE.books.payday || {};
    openSheet('Edit Payday', `
      <div class="field"><label for="e-paydate">Next payday</label>
        <input id="e-paydate" type="date" value="${esc(p.nextDate || '')}">
      </div>
      <div class="field"><label for="e-cadence">Cadence</label>
        <select id="e-cadence">
          ${['biweekly', 'weekly', 'semimonthly', 'monthly', 'none'].map(c => `<option value="${c}" ${p.cadence === c ? 'selected' : ''}>${c}</option>`).join('')}
        </select>
      </div>
      <button class="btn primary" data-act="save-payday">Save payday</button>`);
  }

  function openBillSheet(id) {
    const b = id ? (STATE.books.promises || []).find(x => x.id === id) : null;
    const cashAccts = (STATE.accounts || []).filter(a => DNMath.isCashEligible(a));
    openSheet(b ? 'Edit Bill' : 'Add Bill', `
      <input type="hidden" id="b-id" value="${esc(b ? b.id : '')}">
      <div class="field"><label for="b-name">Bill name</label><input id="b-name" value="${esc(b ? b.name : '')}" placeholder="Rent, Electric, Internet…"></div>
      <div class="two">
        <div class="field"><label for="b-amt">Amount</label><input id="b-amt" type="number" min="0" step="0.01" value="${esc(b ? b.amount : '')}"></div>
        <div class="field"><label for="b-due">Due date</label><input id="b-due" type="date" value="${esc(b && b.dueDate ? b.dueDate : '')}"></div>
      </div>
      <div class="two">
        <div class="field"><label for="b-cad">Cadence</label>
          <select id="b-cad">
            ${['dated', 'monthly'].map(c => `<option value="${c}" ${(b && b.cadence === c) ? 'selected' : ''}>${c}</option>`).join('')}
          </select>
        </div>
        <div class="field"><label for="b-acct">Pay-from account</label>
          <select id="b-acct">
            <option value="">Any cash account</option>
            ${cashAccts.map(a => `<option value="${esc(a.id)}" ${b && b.payFromAccountId === a.id ? 'selected' : ''}>${esc(a.displayName || a.name)}</option>`).join('')}
          </select>
        </div>
      </div>
      <div class="field"><label for="b-url">Official biller pay link (https://, optional)</label><input id="b-url" type="url" value="${esc(b && b.payUrl ? b.payUrl : '')}" placeholder="https://example.com/pay"></div>
      <button class="btn primary" data-act="save-bill">${b ? 'Save bill' : 'Add bill'}</button>
      ${b ? `<button class="btn quiet" data-act="retire-bill" data-id="${esc(b.id)}">Retire bill</button>` : ''}`);
  }

  function openDebtSheet(id) {
    const d = id ? (STATE.books.debts || []).find(x => x.id === id) : null;
    openSheet(d ? 'Edit Debt' : 'Add Debt', `
      <input type="hidden" id="d-id" value="${esc(d ? d.id : '')}">
      <div class="field"><label for="d-name">Name</label><input id="d-name" value="${esc(d ? d.name : '')}" placeholder="Auto loan, Personal loan…"></div>
      <div class="two">
        <div class="field"><label for="d-bal">Current balance</label><input id="d-bal" type="number" min="0" step="0.01" value="${esc(d ? d.balance : '')}"></div>
        <div class="field"><label for="d-pay">Scheduled payment</label><input id="d-pay" type="number" min="0" step="0.01" value="${esc(d ? d.monthlyPayment : '')}"></div>
      </div>
      <div class="field"><label for="d-due">Next due date</label><input id="d-due" type="date" value="${esc(d && d.nextDue ? d.nextDue : '')}"></div>
      <button class="btn primary" data-act="save-debt">${d ? 'Save debt' : 'Add debt'}</button>`);
  }

  function openCardSheet(accountId) {
    const c = (STATE.accounts || []).find(a => a.id === accountId);
    if (!c) return;
    const cashAccts = (STATE.accounts || []).filter(a => DNMath.isCashEligible(a));
    openSheet('Credit Card Payment Settings', `
      <input type="hidden" id="cc-id" value="${esc(c.id)}">
      <p class="small muted">${esc(c.displayName || c.name)} · Current balance: ${esc(moneyDollars(c.balances ? c.balances.current : 0))}</p>
      <div class="field"><label for="cc-mode">Reserve mode</label>
        <select id="cc-mode">
          ${['statement', 'minimum', 'custom'].map(m => `<option value="${m}" ${(c.paymentMode || 'statement') === m ? 'selected' : ''}>${m}</option>`).join('')}
        </select>
      </div>
      <div class="two">
        <div class="field"><label for="cc-stmt">Statement balance</label><input id="cc-stmt" type="number" min="0" step="0.01" value="${esc(c.statementBalance ?? '')}"></div>
        <div class="field"><label for="cc-min">Minimum payment</label><input id="cc-min" type="number" min="0" step="0.01" value="${esc(c.minimumPayment ?? '')}"></div>
      </div>
      <div class="two">
        <div class="field"><label for="cc-cust">Custom payment</label><input id="cc-cust" type="number" min="0" step="0.01" value="${esc(c.customPayment ?? '')}"></div>
        <div class="field"><label for="cc-due">Next due date</label><input id="cc-due" type="date" value="${esc(c.nextDue || '')}"></div>
      </div>
      <div class="two">
        <div class="field"><label for="cc-dueday">Monthly due day (1–31)</label><input id="cc-dueday" type="number" min="1" max="31" step="1" value="${esc(c.dueDay ?? '')}"></div>
        <div class="field"><label for="cc-acct">Pay-from cash account</label>
          <select id="cc-acct">
            <option value="">Any cash account</option>
            ${cashAccts.map(a => `<option value="${esc(a.id)}" ${c.payFromAccountId === a.id ? 'selected' : ''}>${esc(a.displayName || a.name)}</option>`).join('')}
          </select>
        </div>
      </div>
      <button class="btn primary" data-act="save-card">Save card settings</button>`);
  }

  function openAnnotateTxSheet(txId) {
    const tx = ((REGISTER && REGISTER.transactions) || []).find(t => t.id === txId);
    if (!tx) return;
    openSheet('Annotate Transaction', `
      <input type="hidden" id="tx-id" value="${esc(tx.id)}">
      <p class="small muted">${esc(tx.name)} · ${esc(fmtDate(tx.date))} · ${esc(moneyDollars(tx.amount))}</p>
      <p class="small muted">Saved separately in annotations.json — Plaid sync will never overwrite your note or category.</p>
      <div class="field"><label for="tx-cat">Category</label><input id="tx-cat" value="${esc(tx.category || '')}"></div>
      <div class="field"><label for="tx-sub">Subcategory</label><input id="tx-sub" value="${esc(tx.subcategory || '')}"></div>
      <div class="field"><label for="tx-note">Note</label><textarea id="tx-note" rows="3">${esc(tx.note || '')}</textarea></div>
      <button class="btn primary" data-act="save-tx">Save annotation</button>`);
  }

  /* ---------- Actions ---------- */
  const actions = {
    tab: el => goTab(Number(el.dataset.i)),
    theme: () => setTheme(document.documentElement.dataset.theme === 'morning' ? 'lamplight' : 'morning'),
    close: closeSheet,
    'reg-filter': el => { regFilter = el.dataset.v; renderMirror(); },
    logout: async () => {
      await api('POST', '/api/auth/logout', {}).catch(() => {});
      csrfToken = null;
      STATE = null;
      REGISTER = null;
      showLoginGate();
    },
    sync: async () => {
      const btn = $('#sync-btn');
      if (btn.classList.contains('spin')) return;
      if (!STATE || !STATE.config.plaidConfigured) {
        return showBanner('Running in demo mode (no Plaid credentials configured).');
      }
      btn.classList.add('spin');
      try {
        const res = await api('POST', '/api/plaid/sync', {});
        await loadAll();
        showBanner(res.ok ? `Sync complete (${res.syncedItems} institution(s)). Balances are cached from Transactions sync.` : 'Sync completed with warnings — check the Bank tab.');
      } catch (err) {
        showBanner(`Sync failed: ${err.message}`);
      } finally {
        btn.classList.remove('spin');
      }
    },
    'refresh-balance': async () => {
      if (balanceRefreshPending) return;
      if (!STATE) return;
      balanceRefreshPending = true;
      renderToday();
      renderBankAndAudit();
      try {
        const res = await api('POST', '/api/plaid/balance-refresh', { actor: 'owner', actorType: 'human' });
        balanceRefreshPending = false;
        await loadAll();
        if (res.ok) {
          showBanner(`Real-time balance · just now (${res.refreshedItems} institution(s) refreshed directly from bank).`);
        } else if (res.status === 'not_enabled') {
          showBanner(res.message || 'Real-time balance refresh is not enabled — showing cached balances.');
        } else {
          showBanner(res.message || 'Real-time balance refresh did not complete — keeping last known balances.');
        }
      } catch (err) {
        balanceRefreshPending = false;
        renderToday();
        renderBankAndAudit();
        showBanner(`Real-time refresh failed: ${err.message}`);
      }
    },
    'edit-cushion': openCushionSheet,
    'save-cushion': async () => {
      await api('POST', '/api/books/edit', { op: 'set_cushion', cushion: Number($('#e-cushion').value), actor: 'owner', actorType: 'human' });
      closeSheet(); await loadAll(); toast('Cushion updated.');
    },
    'edit-payday': openPaydaySheet,
    'save-payday': async () => {
      await api('POST', '/api/books/edit', { op: 'set_payday', nextDate: $('#e-paydate').value, cadence: $('#e-cadence').value, actor: 'owner', actorType: 'human' });
      closeSheet(); await loadAll(); toast('Payday updated.');
    },
    'toggle-cash': async el => {
      const next = el.dataset.selected !== '1';
      await api('POST', '/api/books/edit', { op: 'update_account_settings', accountId: el.dataset.id, includeInCash: next, actor: 'owner', actorType: 'human' });
      await loadAll(); toast(next ? 'Account included in spendable cash.' : 'Account excluded from spendable cash.');
    },
    'add-bill': () => openBillSheet(null),
    'edit-bill': el => openBillSheet(el.dataset.id),
    'save-bill': async () => {
      await api('POST', '/api/books/edit', {
        op: 'upsert_promise',
        id: $('#b-id').value || undefined,
        name: $('#b-name').value,
        amount: Number($('#b-amt').value),
        dueDate: $('#b-due').value || null,
        cadence: $('#b-cad').value,
        payFromAccountId: $('#b-acct').value || null,
        payUrl: $('#b-url').value || null,
        actor: 'owner',
        actorType: 'human'
      });
      closeSheet(); await loadAll(); toast('Bill saved.');
    },
    'mark-paid': async el => {
      const kind = el.dataset.kind || 'promise';
      await api('POST', '/api/books/edit', {
        op: 'mark_obligation_paid',
        kind,
        id: el.dataset.id,
        cycle: el.dataset.cycle,
        actor: 'owner',
        actorType: 'human'
      });
      await loadAll();
      toast('Obligation marked paid for this cycle.');
    },
    'retire-bill': async el => {
      await api('POST', '/api/books/edit', { op: 'retire_promise', id: el.dataset.id, actor: 'owner', actorType: 'human' });
      closeSheet(); await loadAll(); toast('Bill retired.');
    },
    'add-debt': () => openDebtSheet(null),
    'edit-debt': el => openDebtSheet(el.dataset.id),
    'save-debt': async () => {
      await api('POST', '/api/books/edit', {
        op: 'upsert_debt',
        id: $('#d-id').value || undefined,
        name: $('#d-name').value,
        balance: Number($('#d-bal').value),
        monthlyPayment: Number($('#d-pay').value || 0),
        nextDue: $('#d-due').value || null,
        actor: 'owner',
        actorType: 'human'
      });
      closeSheet(); await loadAll(); toast('Debt saved.');
    },
    'payoff-debt': async el => {
      await api('POST', '/api/books/edit', { op: 'payoff_debt', id: el.dataset.id, actor: 'owner', actorType: 'human' });
      await loadAll(); toast('Debt marked paid off.');
    },
    'edit-card': el => openCardSheet(el.dataset.id),
    'save-card': async () => {
      await api('POST', '/api/books/edit', {
        op: 'update_account_settings',
        accountId: $('#cc-id').value,
        paymentMode: $('#cc-mode').value,
        statementBalance: $('#cc-stmt').value !== '' ? Number($('#cc-stmt').value) : null,
        minimumPayment: $('#cc-min').value !== '' ? Number($('#cc-min').value) : null,
        customPayment: $('#cc-cust').value !== '' ? Number($('#cc-cust').value) : null,
        nextDue: $('#cc-due').value || null,
        dueDay: $('#cc-dueday').value !== '' ? Number($('#cc-dueday').value) : null,
        payFromAccountId: $('#cc-acct').value || null,
        actor: 'owner',
        actorType: 'human'
      });
      closeSheet(); await loadAll(); toast('Card payment settings saved.');
    },
    'annotate-tx': el => openAnnotateTxSheet(el.dataset.id),
    'save-tx': async () => {
      await api('POST', '/api/transactions/annotate', {
        txId: $('#tx-id').value,
        category: $('#tx-cat').value,
        subcategory: $('#tx-sub').value,
        txNote: $('#tx-note').value,
        actor: 'owner',
        actorType: 'human'
      });
      closeSheet(); await loadAll(); toast('Annotation saved.');
    },
    'disconnect-item': async el => {
      const id = el.dataset.id;
      const name = el.dataset.name;
      if (!confirm(`Disconnect "${name}"?\n\nThis removes the Item from Plaid FIRST, verifies removal, and only then deletes the local token and cursor.`)) {
        return;
      }
      try {
        await api('POST', `/api/plaid/items/${encodeURIComponent(id)}/disconnect`, { actor: 'owner', actorType: 'human' });
        await loadAll();
        toast(`Disconnected ${name} via Plaid.`);
      } catch (err) {
        showBanner(`Disconnect failed: ${err.message}`);
      }
    }
  };

  document.addEventListener('click', e => {
    const el = e.target.closest('[data-act]');
    if (!el) return;
    const fn = actions[el.dataset.act];
    if (fn) {
      Promise.resolve(fn(el)).catch(err => toast(err.message));
    }
  });
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeSheet(); });

  /* ---------- Login flow ---------- */
  function showLoginGate(statusInfo) {
    $('#shell').hidden = true;
    $('#login-gate').hidden = false;
    $('#login-err').hidden = true;
    if (statusInfo) {
      $('#login-mode').textContent = `Environment: ${statusInfo.plaidEnv} · Timezone: ${statusInfo.timezone}`;
    }
    setTimeout(() => $('#login-pass').focus(), 40);
  }

  function showShell() {
    $('#login-gate').hidden = true;
    $('#shell').hidden = false;
  }

  $('#login-form').addEventListener('submit', async e => {
    e.preventDefault();
    const errEl = $('#login-err');
    errEl.hidden = true;
    $('#login-btn').disabled = true;
    try {
      const res = await api('POST', '/api/auth/login', { password: $('#login-pass').value });
      csrfToken = res.csrfToken;
      $('#login-pass').value = '';
      showShell();
      await loadAll();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.hidden = false;
    } finally {
      $('#login-btn').disabled = false;
    }
  });

  (async function boot() {
    setTheme(localStorage.getItem('dn-theme') || 'lamplight');
    try {
      const st = await api('GET', '/api/auth/status');
      if (st.authenticated) {
        csrfToken = st.csrfToken;
        showShell();
        await loadAll();
      } else {
        showLoginGate(st);
      }
    } catch (err) {
      showLoginGate();
      const errEl = $('#login-err');
      errEl.textContent = `Could not reach the server: ${err.message}`;
      errEl.hidden = false;
    }
  })();
})();
