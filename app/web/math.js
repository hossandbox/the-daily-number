/* The Daily Number — deterministic financial formula.
   Shared by the web app (window.DNMath), the Node server, the CLI, and the
   test suite (module.exports). Zero dependencies, no DOM, no I/O.

   Formula contract (integer cents throughout):
     - Spendable cash = sum of AVAILABLE balances across user-selected cash
       accounts (checking by default; savings only if explicitly selected).
       Credit limits and card balances NEVER count as cash.
     - Pending charges are NOT subtracted again — available balance already
       reflects them.
     - Reserved obligations = every unpaid bill due from today through the day
       before next payday, plus every overdue unpaid bill. A bill stops being
       reserved the moment it posts (or is marked paid). Expected income never
       raises the number before it lands.
     - Credit cards: balance shows as a debt; next payment (statement balance,
       minimum, or custom per user setting) is reserved as a bill. Card
       purchases do not reduce spendable cash until a payment leaves a cash
       account.
     - Daily number = floor((spendable cash - reserved - cushion) / days)
       where days = inclusive count from today through day-before-payday.
       If negative, daily number displays $0 and shortfall is reported.
     - Cash location: if pooled funds are positive/non-negative but a specific
       account cannot cover its own assigned upcoming bills, emit a warning.
     - Missing balance: if any selected cash account is missing its available
       balance, refuse to guess (status: 'missing_balance', dailyCents: null). */
(function (root) {
  'use strict';

  const DAY_MS = 86400000;

  function toNum(dateStr) {
    const parts = String(dateStr).split('-').map(Number);
    if (parts.length !== 3 || parts.some(Number.isNaN)) {
      throw new Error(`Invalid YYYY-MM-DD date: ${dateStr}`);
    }
    return Date.UTC(parts[0], parts[1] - 1, parts[2]) / DAY_MS;
  }

  function toStr(dayNum) {
    const d = new Date(dayNum * DAY_MS);
    const pad = (x, w) => String(x).padStart(w, '0');
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1, 2)}-${pad(d.getUTCDate(), 2)}`;
  }

  function addDays(dateStr, delta) {
    return toStr(toNum(dateStr) + delta);
  }

  function daysInMonth(year, monthIndex0) {
    return new Date(Date.UTC(year, monthIndex0 + 1, 0)).getUTCDate();
  }

  function clampDayOfMonth(year, monthIndex0, day) {
    const d = Math.min(Math.max(1, day), daysInMonth(year, monthIndex0));
    const pad = (x, w) => String(x).padStart(w, '0');
    return `${year}-${pad(monthIndex0 + 1, 2)}-${pad(d, 2)}`;
  }

  function todayInTimezone(timezone, nowDate) {
    const tz = timezone || 'UTC';
    const dt = nowDate ? new Date(nowDate) : new Date();
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    });
    const parts = fmt.formatToParts(dt);
    const map = {};
    for (const p of parts) map[p.type] = p.value;
    return `${map.year}-${map.month}-${map.day}`;
  }

  function toCents(amount) {
    if (amount === null || amount === undefined || amount === '') return null;
    const n = Number(amount);
    if (!Number.isFinite(n)) return null;
    return Math.round(n * 100);
  }

  function fromCents(cents) {
    if (cents === null || cents === undefined) return null;
    return Math.round(cents) / 100;
  }

  function isCashEligible(account) {
    if (!account) return false;
    const type = String(account.type || '').toLowerCase();
    const subtype = String(account.subtype || '').toLowerCase();
    if (type === 'credit' || type === 'loan' || type === 'investment' || type === 'brokerage') {
      return false;
    }
    if (subtype === 'credit card' || subtype === 'line of credit' || subtype === 'mortgage' || subtype === 'auto' || subtype === 'student') {
      return false;
    }
    if (type === 'depository') return true;
    return ['checking', 'savings', 'money market', 'cash management', 'wallet'].includes(subtype);
  }

  function isCreditCard(account) {
    if (!account) return false;
    const type = String(account.type || '').toLowerCase();
    const subtype = String(account.subtype || '').toLowerCase();
    return type === 'credit' || subtype === 'credit card';
  }

  function isSelectedCashAccount(account) {
    if (!isCashEligible(account)) return false;
    if (typeof account.includeInCash === 'boolean') return account.includeInCash;
    const subtype = String(account.subtype || '').toLowerCase();
    return subtype === 'checking';
  }

  function resolveNextPayday(payday, today) {
    const cfg = payday || {};
    const cadence = String(cfg.cadence || 'none').toLowerCase();
    const rawNext = cfg.nextDate || cfg.anchorDate || null;

    if (!rawNext) {
      return { nextPayday: addDays(today, 1), stale: true, cadence };
    }
    if (rawNext > today) {
      return { nextPayday: rawNext, stale: false, cadence };
    }

    if (cadence === 'weekly') {
      let d = rawNext;
      while (d <= today) d = addDays(d, 7);
      return { nextPayday: d, stale: false, cadence };
    }
    if (cadence === 'biweekly') {
      let d = rawNext;
      while (d <= today) d = addDays(d, 14);
      return { nextPayday: d, stale: false, cadence };
    }
    if (cadence === 'monthly') {
      const [ay, am, ad] = rawNext.split('-').map(Number);
      let y = ay;
      let m0 = am - 1;
      let d = clampDayOfMonth(y, m0, ad);
      let guard = 0;
      while (d <= today && guard < 240) {
        m0 += 1;
        if (m0 >= 12) { m0 = 0; y += 1; }
        d = clampDayOfMonth(y, m0, ad);
        guard++;
      }
      return { nextPayday: d, stale: false, cadence };
    }
    if (cadence === 'semimonthly') {
      const days = Array.isArray(cfg.daysOfMonth) && cfg.daysOfMonth.length === 2
        ? cfg.daysOfMonth.map(Number).sort((a, b) => a - b)
        : [1, 15];
      const [ty, tm] = today.split('-').map(Number);
      for (let off = 0; off <= 2; off++) {
        const idx = (tm - 1) + off;
        const y = ty + Math.floor(idx / 12);
        const m0 = ((idx % 12) + 12) % 12;
        for (const dom of days) {
          const cand = clampDayOfMonth(y, m0, dom);
          if (cand > today) return { nextPayday: cand, stale: false, cadence };
        }
      }
    }

    return { nextPayday: addDays(today, 1), stale: true, cadence };
  }

  const STOPWORDS = new Set([
    'THE', 'AND', 'FOR', 'BILL', 'PAYMENT', 'MONTHLY', 'AUTOPAY', 'ONLINE',
    'SERVICE', 'SERVICES', 'ACCOUNT', 'PLAN', 'LOAN', 'CARD', 'CREDIT', 'BANK'
  ]);

  function buildMatchers(item) {
    if (Array.isArray(item.matchPatterns) && item.matchPatterns.length > 0) {
      return item.matchPatterns.map(p => new RegExp(String(p).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
    }
    const name = String(item.name || '').toUpperCase();
    const words = name.split(/[^A-Z0-9]+/).filter(w => w.length >= 4 && !STOPWORDS.has(w));
    return words.map(w => new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
  }

  function extractDatePrefix(raw) {
    if (!raw) return null;
    const s = String(raw).trim();
    return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
  }

  function cycleDueDates(item, today, windowEnd) {
    const explicitDue = item.dueDate || item.nextDue || null;
    const cadence = String(item.cadence || 'dated').toLowerCase();
    const dueDay = item.dueDay != null ? Number(item.dueDay) : (explicitDue ? Number(explicitDue.slice(8, 10)) : null);

    if (cadence !== 'monthly' || !dueDay) {
      return explicitDue ? [explicitDue] : [];
    }

    const endLimit = addDays(windowEnd, 35);
    const explicitStart = extractDatePrefix(item.startDate);
    const createdDate = extractDatePrefix(item.createdAt);
    const markCycles = Array.isArray(item.paidMarks)
      ? item.paidMarks.map(m => extractDatePrefix(m && m.cycle)).filter(Boolean).sort()
      : [];
    const lastMarkCycle = markCycles.length ? markCycles[markCycles.length - 1] : null;

    // Anchor start: startDate -> createdAt (or earlier explicitDue) -> explicitDue -> last paidMark
    // -> when no anchor exists, fall back to the previous month if this month's due date has not
    //    passed yet (otherwise today's month), so at least one prior cycle stays under review
    //    without synthesizing a second phantom prior cycle when this month's cycle already passed.
    const floorDate = explicitStart
      || (createdDate && explicitDue ? (explicitDue < createdDate ? explicitDue : createdDate) : (createdDate || explicitDue))
      || lastMarkCycle
      || null;
    const startRef = floorDate || today;

    const [sy, sm] = startRef.split('-').map(Number);
    const [ey, em] = endLimit.split('-').map(Number);
    const endYm = ey * 12 + (em - 1);
    let baseStartYm = sy * 12 + (sm - 1);
    if (!floorDate) {
      const thisMonthDue = clampDayOfMonth(sy, sm - 1, dueDay);
      if (thisMonthDue > today) {
        baseStartYm -= 1;
      }
    }
    const startYm = Math.max(baseStartYm, endYm - 120);

    const set = new Set();
    if (explicitDue && (!explicitStart || explicitDue >= explicitStart)) {
      set.add(explicitDue);
    }

    for (let ym = startYm; ym <= endYm; ym++) {
      const y = Math.floor(ym / 12);
      const m0 = ((ym % 12) + 12) % 12;
      const candidate = clampDayOfMonth(y, m0, dueDay);
      // Never synthesize a cycle earlier than the item's explicit dueDate or floorDate
      if (explicitDue && candidate < explicitDue) continue;
      if (floorDate && candidate < floorDate) continue;
      if (candidate > endLimit) continue;
      set.add(candidate);
    }
    const sorted = Array.from(set).sort();
    const filtered = sorted.filter(d => d <= endLimit && (!floorDate || d >= floorDate));

    // A credit card's payment amount is a balance snapshot, not a per-month installment.
    // Produce at most ONE past/today cycle (the latest cycle <= today) plus future cycles,
    // so missed past months never multiply the card balance. Promises and debts keep
    // multi-cycle overdue generation.
    if (item.kind === 'credit_card') {
      const pastOrToday = filtered.filter(d => d <= today);
      const future = filtered.filter(d => d > today);
      return (pastOrToday.length ? [pastOrToday[pastOrToday.length - 1]] : []).concat(future);
    }
    return filtered;
  }

  function findPostedPaymentMatch(item, cycleDate, nextCycleDate, postedCashOutflows, today, consumedTxIds) {
    // 1. Explicit paidMark for this cycle
    if (Array.isArray(item.paidMarks)) {
      const mark = item.paidMarks.find(m => m && m.cycle === cycleDate);
      if (mark) {
        return { matched: true, via: 'mark', paidDate: mark.date || cycleDate, amountCents: item.amountCents, txId: null };
      }
    }

    // 2. Explicit transaction ID link (if posted)
    if (item.matchedTxId) {
      const tx = postedCashOutflows.find(t => t.id === item.matchedTxId && !consumedTxIds.has(t.id));
      if (tx) {
        return { matched: true, via: 'posted_tx', paidDate: tx.date, amountCents: toCents(tx.amount), txId: tx.id };
      }
    }

    // 3. Conservative posted outflow match in window [cycle - 12d, today] and < nextCycle - 12d
    const matchers = buildMatchers(item);
    if (!matchers.length || item.amountCents == null || item.amountCents <= 0) return null;

    const fromDate = addDays(cycleDate, -12);
    const closesDate = nextCycleDate ? addDays(nextCycleDate, -12) : null;
    const tolerance = item.variable ? 0.30 : 0.02;

    const candidates = [];
    for (const tx of postedCashOutflows) {
      if (consumedTxIds.has(tx.id)) continue;
      if (tx.date < fromDate || tx.date > today) continue;
      if (closesDate && tx.date >= closesDate) continue;
      if (item.payFromAccountId && tx.accountId && tx.accountId !== item.payFromAccountId) {
        // Still allow matching from another cash account if user paid from a different checking account
      }
      const text = `${tx.name || ''} ${tx.merchantName || ''}`;
      if (!matchers.some(re => re.test(text))) continue;
      const txCents = toCents(Math.abs(tx.amount));
      if (txCents == null) continue;
      const diffRatio = Math.abs(txCents - item.amountCents) / item.amountCents;
      if (diffRatio <= tolerance) {
        candidates.push({ tx, txCents, diffRatio });
      }
    }

    if (!candidates.length) return null;
    candidates.sort((a, b) => a.diffRatio - b.diffRatio || (a.tx.date < b.tx.date ? -1 : 1));
    const best = candidates[0];
    return {
      matched: true,
      via: 'posted_tx',
      paidDate: best.tx.date,
      amountCents: best.txCents,
      txId: best.tx.id
    };
  }

  function creditCardPaymentCents(account) {
    const mode = String(account.paymentMode || 'statement').toLowerCase();
    if (mode === 'minimum') {
      return toCents(account.minimumPayment != null ? account.minimumPayment : 0) || 0;
    }
    if (mode === 'custom') {
      return toCents(account.customPayment != null ? account.customPayment : 0) || 0;
    }
    // default: 'statement'
    if (account.statementBalance != null) {
      return Math.max(0, toCents(account.statementBalance) || 0);
    }
    const cur = account.balances ? account.balances.current : account.current;
    return Math.max(0, toCents(cur != null ? cur : 0) || 0);
  }

  /**
   * Compute The Daily Number from normalized state.
   *
   * @param {Object} input
   *   - accounts: Array of accounts (merged bank facts + account settings)
   *   - promises: Array of bills/promises
   *   - debts: Array of non-card debts (or debts linked to accounts)
   *   - transactions: Array of register transactions ({ id, accountId, date, amount, direction, pending, name, merchantName })
   *   - income: Array of expected income entries (NEVER added to spendable cash)
   *   - cushion: Number (dollars) or cushionCents (integer)
   *   - payday: { nextDate: 'YYYY-MM-DD', cadence?: 'biweekly'|'weekly'|'semimonthly'|'monthly'|'none', daysOfMonth?: [1,15] }
   * @param {Object} options
   *   - today: 'YYYY-MM-DD' (required for deterministic tests; defaults to todayInTimezone)
   *   - timezone: IANA timezone string (default 'UTC')
   */
  function computeDailyNumber(input, options) {
    const opts = options || {};
    const timezone = opts.timezone || 'UTC';
    const today = opts.today || todayInTimezone(timezone);

    const accounts = Array.isArray(input.accounts) ? input.accounts : [];
    const promises = Array.isArray(input.promises) ? input.promises : [];
    const debts = Array.isArray(input.debts) ? input.debts : [];
    const transactions = Array.isArray(input.transactions) ? input.transactions : [];
    const income = Array.isArray(input.income) ? input.income : [];

    const paydayInfo = resolveNextPayday(input.payday, today);
    const nextPayday = paydayInfo.nextPayday;
    const windowEnd = addDays(nextPayday, -1);
    const days = Math.max(1, toNum(nextPayday) - toNum(today));

    const warnings = [];
    if (paydayInfo.stale) {
      warnings.push({
        code: 'payday_needs_update',
        severity: 'warning',
        message: 'Next payday date is missing or in the past; using a 1-day window until updated.'
      });
    }

    // 1. Classify accounts & compute spendable cash (AVAILABLE balances of selected cash accounts ONLY)
    const accountById = new Map();
    const cashAccountIds = new Set();
    const creditCardIds = new Set();
    const selectedCashAccounts = [];
    const excludedCashAccounts = [];
    const missingBalanceAccounts = [];
    let knownCashCents = 0;

    for (const acct of accounts) {
      accountById.set(acct.id, acct);
      if (isCreditCard(acct)) {
        creditCardIds.add(acct.id);
        continue;
      }
      if (!isCashEligible(acct)) continue;

      cashAccountIds.add(acct.id);
      const rawAvail = acct.balances !== undefined ? acct.balances.available : acct.available;
      const rawCur = acct.balances !== undefined ? acct.balances.current : acct.current;
      const availableCents = toCents(rawAvail);
      const currentCents = toCents(rawCur);

      const summary = {
        id: acct.id,
        name: acct.name || acct.id,
        institution: acct.institution || '',
        mask: acct.mask || '',
        subtype: acct.subtype || 'checking',
        availableCents,
        currentCents,
        selected: isSelectedCashAccount(acct)
      };

      if (summary.selected) {
        selectedCashAccounts.push(summary);
        if (availableCents === null) {
          missingBalanceAccounts.push({
            id: acct.id,
            name: summary.name,
            reason: 'missing_available_balance'
          });
        } else {
          knownCashCents += availableCents;
        }
      } else {
        excludedCashAccounts.push(summary);
      }
    }

    if (missingBalanceAccounts.length > 0) {
      warnings.push({
        code: 'missing_balance',
        severity: 'error',
        message: `Available balance is missing for: ${missingBalanceAccounts.map(a => a.name).join(', ')}. Refusing to guess spendable cash.`,
        accounts: missingBalanceAccounts
      });
    }

    const spendableCashCents = missingBalanceAccounts.length > 0 ? null : knownCashCents;

    // 2. Posted outflows from non-credit-card accounts (only posted outflows settle reserved bills;
    //    pending charges are already reflected in available balance and never subtracted again;
    //    credit card purchases never reduce cash until a payment leaves a cash account).
    const postedCashOutflows = transactions.filter(tx => {
      if (!tx || tx.pending) return false;
      if (tx.direction !== 'out') return false;
      if (tx.accountId && creditCardIds.has(tx.accountId)) return false;
      return true;
    });

    const pendingCashOutflows = transactions.filter(tx => {
      if (!tx || !tx.pending) return false;
      if (tx.direction !== 'out') return false;
      if (tx.accountId && creditCardIds.has(tx.accountId)) return false;
      return true;
    });

    // 3. Gather candidate obligations: active promises, credit card next payments, and active non-card debts
    const obligationSources = [];

    for (const p of promises) {
      if (!p || p.status === 'retired' || p.status === 'inactive') continue;
      const amountCents = p.amountCents != null ? Math.round(p.amountCents) : toCents(p.amount);
      if (amountCents === null || amountCents <= 0) continue;
      obligationSources.push({
        id: p.id,
        kind: 'promise',
        name: p.name,
        amountCents,
        dueDate: p.dueDate || null,
        dueDay: p.dueDay != null ? p.dueDay : null,
        cadence: p.cadence || 'dated',
        startDate: p.startDate || null,
        createdAt: p.createdAt || null,
        status: p.status || 'active',
        paidMarks: p.paidMarks || [],
        matchedTxId: p.matchedTxId || null,
        matchPatterns: p.matchPatterns || null,
        variable: !!p.variable,
        payFromAccountId: p.payFromAccountId || null,
        payUrl: p.payUrl || null
      });
    }

    // Credit card payments
    const linkedCardDebtAccountIds = new Set();
    for (const acct of accounts) {
      if (!isCreditCard(acct)) continue;
      linkedCardDebtAccountIds.add(acct.id);
      const dueDate = acct.nextDue || null;
      const dueDay = acct.dueDay != null ? acct.dueDay : null;
      const amountCents = creditCardPaymentCents(acct);
      if (amountCents > 0) {
        const missingDueDate = !dueDate && !dueDay;
        if (missingDueDate) {
          warnings.push({
            code: 'card_due_date_missing',
            severity: 'error',
            accountId: acct.id,
            accountName: acct.name || acct.id,
            amountCents,
            message: `${acct.name || acct.id} has a $${(amountCents / 100).toFixed(2)} payment due with no due date or due day configured. Reserving conservatively as due today (${today}) until a due date is set.`
          });
        }
        obligationSources.push({
          id: `cc-pay-${acct.id}`,
          kind: 'credit_card',
          accountId: acct.id,
          name: `${acct.name || 'Credit Card'} payment (${acct.paymentMode || 'statement'}${missingDueDate ? ', due date missing' : ''})`,
          amountCents,
          dueDate: missingDueDate ? today : dueDate,
          dueDay: missingDueDate ? null : dueDay,
          cadence: missingDueDate ? 'dated' : (dueDay ? 'monthly' : (acct.cadence || 'dated')),
          startDate: acct.startDate || null,
          createdAt: acct.createdAt || null,
          status: acct.paymentStatus || 'active',
          paidMarks: acct.paidMarks || [],
          matchedTxId: acct.matchedTxId || null,
          matchPatterns: acct.matchPatterns || [acct.institution, acct.name].filter(Boolean),
          variable: false,
          payFromAccountId: acct.payFromAccountId || null,
          payUrl: acct.payUrl || null,
          missingDueDate
        });
      }
    }

    // Non-card debts with scheduled payments
    for (const d of debts) {
      if (!d || d.status !== 'active') continue;
      if (d.accountId && linkedCardDebtAccountIds.has(d.accountId)) continue;
      const amountCents = d.monthlyPaymentCents != null
        ? Math.round(d.monthlyPaymentCents)
        : toCents(d.monthlyPayment);
      if (amountCents === null || amountCents <= 0) continue;
      if (!d.nextDue && d.dueDay == null) continue;
      obligationSources.push({
        id: d.id,
        kind: 'debt',
        name: d.name,
        amountCents,
        dueDate: d.nextDue || null,
        dueDay: d.dueDay != null ? d.dueDay : null,
        cadence: d.cadence || (d.dueDay ? 'monthly' : 'dated'),
        startDate: d.startDate || null,
        createdAt: d.createdAt || null,
        status: d.status,
        paidMarks: d.paidMarks || [],
        matchedTxId: d.matchedTxId || null,
        matchPatterns: d.matchPatterns || null,
        variable: !!d.variable,
        payFromAccountId: d.payFromAccountId || null,
        payUrl: d.payUrl || null
      });
    }

    // 4. Evaluate each obligation cycle: paid vs reserved (overdue or due <= windowEnd) vs upcoming (> windowEnd)
    const consumedTxIds = new Set();
    const reservedItems = [];
    const paidItems = [];
    const upcomingItems = [];

    for (const ob of obligationSources) {
      if (ob.status === 'paid') {
        paidItems.push({
          id: ob.id,
          kind: ob.kind,
          name: ob.name,
          dueDate: ob.dueDate,
          amountCents: ob.amountCents,
          via: 'status_paid'
        });
        continue;
      }

      const cycles = cycleDueDates(ob, today, windowEnd);
      if (!cycles.length) continue;

      let cardReserved = false;
      for (let i = 0; i < cycles.length; i++) {
        const cycle = cycles[i];
        const nextCycle = cycles[i + 1] || null;
        const match = findPostedPaymentMatch(ob, cycle, nextCycle, postedCashOutflows, today, consumedTxIds);

        if (match && match.matched) {
          if (match.txId) consumedTxIds.add(match.txId);
          paidItems.push({
            id: ob.id,
            kind: ob.kind,
            ...(ob.accountId ? { accountId: ob.accountId } : {}),
            name: ob.name,
            dueDate: cycle,
            amountCents: ob.amountCents,
            paidDate: match.paidDate,
            paidAmountCents: match.amountCents,
            via: match.via,
            txId: match.txId
          });
          continue;
        }

        // A credit card's payment amount is a balance snapshot owed once, not once per cycle.
        // Reserve at most one unmatched cycle up to windowEnd; send every later cycle to upcomingItems.
        if (cycle <= windowEnd && !(ob.kind === 'credit_card' && cardReserved)) {
          if (ob.kind === 'credit_card') cardReserved = true;
          reservedItems.push({
            id: ob.id,
            kind: ob.kind,
            ...(ob.accountId ? { accountId: ob.accountId } : {}),
            name: ob.name,
            dueDate: cycle,
            amountCents: ob.amountCents,
            overdue: cycle < today,
            daysOverdue: cycle < today ? toNum(today) - toNum(cycle) : 0,
            payFromAccountId: ob.payFromAccountId,
            payUrl: ob.payUrl
          });
        } else {
          upcomingItems.push({
            id: ob.id,
            kind: ob.kind,
            ...(ob.accountId ? { accountId: ob.accountId } : {}),
            name: ob.name,
            dueDate: cycle,
            amountCents: ob.amountCents,
            payFromAccountId: ob.payFromAccountId,
            payUrl: ob.payUrl
          });
        }
      }
    }

    reservedItems.sort((a, b) => (a.dueDate < b.dueDate ? -1 : a.dueDate > b.dueDate ? 1 : a.id.localeCompare(b.id)));
    upcomingItems.sort((a, b) => (a.dueDate < b.dueDate ? -1 : a.dueDate > b.dueDate ? 1 : a.id.localeCompare(b.id)));

    const reservedCents = reservedItems.reduce((sum, item) => sum + item.amountCents, 0);

    // 5. Cushion
    const rawCushionCents = input.cushionCents != null ? Math.round(input.cushionCents) : (toCents(input.cushion) || 0);
    const cushionCents = Math.max(0, rawCushionCents);

    // 6. Compute daily number & shortfall
    let status = 'ok';
    let netSafeCents = null;
    let dailyCents = null;
    let shortfallCents = null;
    let isShortfall = false;

    if (spendableCashCents === null) {
      status = 'missing_balance';
    } else {
      netSafeCents = spendableCashCents - reservedCents - cushionCents;
      if (netSafeCents < 0) {
        status = 'shortfall';
        dailyCents = 0;
        shortfallCents = Math.abs(netSafeCents);
        isShortfall = true;
      } else {
        status = 'ok';
        dailyCents = Math.floor(netSafeCents / days);
        shortfallCents = 0;
        isShortfall = false;
      }
    }

    // 7. Cash-location warning: pooled funds are non-negative/positive,
    //    but an individual cash account cannot cover its own assigned reserved bills.
    const cashLocationWarnings = [];
    if (spendableCashCents !== null && netSafeCents >= 0) {
      for (const acct of selectedCashAccounts) {
        if (acct.availableCents === null) continue;
        const assigned = reservedItems.filter(r => r.payFromAccountId === acct.id);
        if (!assigned.length) continue;
        const assignedCents = assigned.reduce((s, r) => s + r.amountCents, 0);
        if (acct.availableCents < assignedCents) {
          const deficitCents = assignedCents - acct.availableCents;
          const warn = {
            code: 'cash_location_shortfall',
            severity: 'warning',
            accountId: acct.id,
            accountName: acct.name,
            availableCents: acct.availableCents,
            reservedCents: assignedCents,
            deficitCents,
            bills: assigned.map(b => ({ id: b.id, name: b.name, dueDate: b.dueDate, amountCents: b.amountCents })),
            message: `${acct.name} has $${(acct.availableCents / 100).toFixed(2)} available, which is $${(deficitCents / 100).toFixed(2)} short of its $${(assignedCents / 100).toFixed(2)} in assigned bills due before payday. This app never moves money automatically.`
          };
          cashLocationWarnings.push(warn);
          warnings.push(warn);
        }
      }
    }

    // 8. Debt summary (credit cards + active non-card debts)
    const debtItems = [];
    for (const acct of accounts) {
      if (!isCreditCard(acct)) continue;
      const cur = acct.balances !== undefined ? acct.balances.current : acct.current;
      const balCents = Math.max(0, toCents(cur) || 0);
      debtItems.push({
        id: acct.id,
        kind: 'credit_card',
        name: acct.name || acct.id,
        institution: acct.institution || '',
        mask: acct.mask || '',
        balanceCents: balCents,
        limitCents: acct.balances && acct.balances.limit != null ? toCents(acct.balances.limit) : null,
        paymentMode: acct.paymentMode || 'statement',
        nextPaymentCents: creditCardPaymentCents(acct),
        nextDue: acct.nextDue || null
      });
    }
    for (const d of debts) {
      if (!d || d.status !== 'active') continue;
      if (d.accountId && linkedCardDebtAccountIds.has(d.accountId)) continue;
      debtItems.push({
        id: d.id,
        kind: 'debt',
        name: d.name,
        balanceCents: Math.max(0, toCents(d.balance) || 0),
        originalCents: d.original != null ? toCents(d.original) : null,
        nextPaymentCents: Math.max(0, toCents(d.monthlyPayment) || 0),
        nextDue: d.nextDue || null
      });
    }
    const totalDebtCents = debtItems.reduce((s, d) => s + d.balanceCents, 0);

    // 9. Expected income (informational ONLY; never counted in spendableCashCents)
    const expectedIncome = income
      .filter(inc => inc && inc.status !== 'retired')
      .map(inc => ({
        id: inc.id,
        name: inc.name,
        expectedDate: inc.nextDate || null,
        amountCents: toCents(inc.amount) || 0,
        cadence: inc.cadence || 'biweekly',
        countedInCash: false
      }));

    return {
      formulaVersion: '2.0',
      status,
      today,
      timezone,
      nextPayday,
      windowEnd,
      days,
      operands: {
        spendableCashCents,
        knownCashCents,
        reservedCents,
        cushionCents,
        netSafeCents,
        days,
        pendingCashOutflowsCents: pendingCashOutflows.reduce((s, t) => s + (toCents(Math.abs(t.amount)) || 0), 0),
        pendingSubtractedFromCash: false,
        expectedIncomeCounted: false
      },
      dailyCents,
      shortfallCents,
      isShortfall,
      selectedCashAccounts,
      excludedCashAccounts,
      missingBalanceAccounts,
      reservedItems,
      paidItems,
      upcomingItems,
      cashLocationWarnings,
      warnings,
      debtItems,
      totalDebtCents,
      expectedIncome
    };
  }

  const api = {
    toNum,
    toStr,
    addDays,
    daysInMonth,
    clampDayOfMonth,
    todayInTimezone,
    toCents,
    fromCents,
    isCashEligible,
    isCreditCard,
    isSelectedCashAccount,
    resolveNextPayday,
    creditCardPaymentCents,
    computeDailyNumber
  };

  root.DNMath = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
