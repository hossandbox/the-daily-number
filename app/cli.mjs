#!/usr/bin/env node
/* The Daily Number — authenticated agent & owner bookkeeping CLI.
   Zero dependencies.

   All bookkeeping edits go through the authenticated HTTP API (never by
   editing data files directly), so serialized atomic writes, audit logging
   (actor, actorType, timestamp, before/after), and "Agent edit" UI labels are
   always enforced.

   Secrets hygiene:
   - Reads DN_PASSWORD from environment or .env file ONLY — never accepts a
     password on the command line (avoiding ps / shell history exposure).
   - Never prints passwords, Plaid secrets, or access tokens. */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDefaultEnv, validateConfig, publicConfigSummary, redactText } from './config.mjs';

const APP_DIR = path.dirname(fileURLToPath(import.meta.url));
const KIT_ROOT = path.resolve(APP_DIR, '..');

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok.startsWith('--')) {
      const key = tok.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positionals.push(tok);
    }
  }
  return { positionals, flags };
}

function fmtMoney(cents, currency = 'USD') {
  if (cents === null || cents === undefined) return 'N/A';
  return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(cents / 100);
}

async function createApiSession(config, baseUrl) {
  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: config.password })
  });
  const loginBody = await loginRes.json().catch(() => ({}));
  if (!loginRes.ok) {
    throw new Error(`Authentication failed (HTTP ${loginRes.status}): ${loginBody.error || 'unknown error'}`);
  }
  const setCookie = loginRes.headers.get('set-cookie') || '';
  const cookiePair = setCookie.split(';')[0];
  if (!cookiePair || !cookiePair.startsWith('dn_session=')) {
    throw new Error('Server did not return a session cookie.');
  }
  const csrfToken = loginBody.csrfToken;

  async function request(method, reqPath, body) {
    const headers = { cookie: cookiePair };
    if (method !== 'GET') {
      headers['content-type'] = 'application/json';
      headers['x-csrf-token'] = csrfToken;
    }
    const res = await fetch(`${baseUrl}${reqPath}`, {
      method,
      headers,
      body: method !== 'GET' ? JSON.stringify(body || {}) : undefined
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} on ${method} ${reqPath}: ${json.error || JSON.stringify(json)}`);
    }
    return json;
  }

  async function logout() {
    await request('POST', '/api/auth/logout', {}).catch(() => {});
  }

  return { request, logout };
}

function printUsage() {
  console.log(`The Daily Number CLI (authenticated bookkeeping & operations)

Usage: node app/cli.mjs <command> [options]

Global options:
  --actor <name>         Actor label for audit log (default: "agent")
  --actor-type <type>    "agent" (default) or "human"
  --note <text>          Optional audit note explaining the edit
  --url <http://...>     Server URL (default: http://<BIND_ADDRESS>:<PORT>)
  --json                 Output raw JSON

Commands:
  config check
  status
  snapshot [--date YYYY-MM-DD] [--timezone IANA]
  set-cushion <dollars>
  set-payday --next YYYY-MM-DD [--cadence weekly|biweekly|semimonthly|monthly|none]
  account select <accountId> --cash true|false
  account card-mode <accountId> --mode statement|minimum|custom [--statement N] [--minimum N] [--custom N] [--due YYYY-MM-DD] [--due-day D] [--pay-from <acctId>]
  account mark-paid <accountId> --cycle YYYY-MM-DD [--paid-date YYYY-MM-DD]
  bill list
  bill add --name <name> --amount <dollars> [--due YYYY-MM-DD] [--due-day D] [--cadence monthly|dated] [--account <acctId>] [--pay-url https://...] [--id <id>]
  bill mark-paid <billId> --cycle YYYY-MM-DD [--paid-date YYYY-MM-DD]
  bill retire <billId>
  debt list
  debt add --name <name> --balance <dollars> [--payment N] [--due YYYY-MM-DD] [--due-day D] [--id <id>]
  debt mark-paid <debtId> --cycle YYYY-MM-DD [--paid-date YYYY-MM-DD]
  debt payoff <debtId>
  income list
  income add --name <name> --amount <dollars> [--next YYYY-MM-DD] [--cadence biweekly] [--id <id>]
  income remove <incomeId>
  annotate-tx <txId> [--category <cat>] [--subcategory <sub>] [--tx-note <text>]
  audit [--limit 20]
  plaid status
  plaid handoff [--update <itemId>]
  plaid sync [--item <itemId>]
  plaid refresh-balance [--item <itemId>]   (on-demand real-time pull; requires BALANCE_REFRESH_ENABLED=true)
  plaid disconnect <itemId | --all>`);
}

async function main() {
  loadDefaultEnv(KIT_ROOT);
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const cmd = positionals[0];
  const sub = positionals[1];

  if (!cmd || cmd === 'help' || flags.help) {
    printUsage();
    process.exit(0);
  }

  // `config check` validates configuration locally without printing any secret
  if (cmd === 'config' && sub === 'check') {
    const res = validateConfig(process.env);
    if (!res.ok) {
      console.error('Configuration INVALID:');
      for (const e of res.errors) console.error(`  - ${e}`);
      process.exit(1);
    }
    const summary = publicConfigSummary(res.config);
    console.log(flags.json ? JSON.stringify({ ok: true, config: summary }, null, 2) : `Configuration OK:\n${JSON.stringify(summary, null, 2)}`);
    process.exit(0);
  }

  const validated = validateConfig(process.env);
  if (!validated.ok) {
    console.error('Configuration invalid:');
    for (const e of validated.errors) console.error(`  - ${e}`);
    process.exit(1);
  }
  const config = validated.config;
  const host = config.bindAddress === '0.0.0.0' ? '127.0.0.1' : config.bindAddress;
  const baseUrl = String(flags.url || `http://${host}:${config.port}`).replace(/\/$/, '');

  const actorType = flags['actor-type'] === 'human' ? 'human' : 'agent';
  const actor = String(flags.actor || (actorType === 'agent' ? 'agent' : 'owner'));
  const auditNote = flags.note ? String(flags.note) : undefined;
  const asJson = Boolean(flags.json);

  const api = await createApiSession(config, baseUrl);
  try {
    if (cmd === 'status') {
      const st = await api.request('GET', '/api/state');
      if (asJson) return console.log(JSON.stringify(st, null, 2));
      const f = st.formula;
      const cur = config.currency;
      console.log(`The Daily Number — Status (${f.today}, ${f.timezone})`);
      console.log(`  Daily number : ${f.status === 'missing_balance' ? 'INCOMPLETE (missing available balance)' : fmtMoney(f.dailyCents, cur) + '/day'}`);
      if (f.isShortfall) console.log(`  Shortfall    : ${fmtMoney(f.shortfallCents, cur)}`);
      console.log(`  Spendable    : ${fmtMoney(f.operands.spendableCashCents, cur)}`);
      console.log(`  Reserved     : ${fmtMoney(f.operands.reservedCents, cur)} (${f.reservedItems.length} bills through ${f.windowEnd})`);
      console.log(`  Cushion      : ${fmtMoney(f.operands.cushionCents, cur)}`);
      console.log(`  Days left    : ${f.days} (next payday ${f.nextPayday})`);
      console.log(`  Total debt   : ${fmtMoney(f.totalDebtCents, cur)}`);
      const bf = st.balanceFreshness || (st.syncStatus && st.syncStatus.balanceFreshness) || {};
      const balSrcLabel = bf.source === 'realtime'
        ? `Real-time pull (${bf.updatedAt || 'unknown'})`
        : bf.source === 'mixed'
          ? `Mixed (some real-time, some cached; oldest ${bf.updatedAt || 'unknown'})`
          : `Cached (Transactions sync · ${bf.updatedAt || st.syncStatus.underlyingDataFreshnessAt || 'unknown'})`;
      const brModeLabel = !st.config.plaidConfigured
        ? 'unavailable (demo mode)'
        : !st.config.balanceRefreshEnabled
          ? 'disabled (cached-only)'
          : bf.productAvailable === false
            ? 'unavailable on Plaid account (degraded to cached-only)'
            : 'enabled (on-demand only)';
      console.log(`  Balance tier : ${balSrcLabel}`);
      console.log(`  Refresh mode : ${brModeLabel}`);
      console.log(`  Last sync    : ${st.syncStatus.lastSuccessfulSyncAt || 'never'}`);
      console.log(`  Data fresh   : ${st.syncStatus.underlyingDataFreshnessAt || 'unknown'}`);
      if (f.cashLocationWarnings.length) {
        console.log('  Cash-location warnings:');
        for (const w of f.cashLocationWarnings) console.log(`    ! ${w.message}`);
      }
      const otherWarnings = (f.warnings || []).filter(w => w.code !== 'cash_location_shortfall');
      if (otherWarnings.length) {
        console.log('  Warnings:');
        for (const w of otherWarnings) console.log(`    ! [${String(w.severity || 'warning').toUpperCase()} ${w.code}] ${w.message}`);
      }
      return;
    }

    if (cmd === 'snapshot') {
      const qs = new URLSearchParams();
      if (flags.date) qs.set('date', String(flags.date));
      if (flags.timezone) qs.set('timezone', String(flags.timezone));
      const snap = await api.request('GET', `/api/snapshot${qs.toString() ? '?' + qs.toString() : ''}`);
      if (asJson) return console.log(JSON.stringify(snap, null, 2));
      const f = snap.formula;
      const cur = snap.currency || config.currency;
      console.log(`=== Frozen-Snapshot Formula Checkpoint ===`);
      console.log(`Date / Timezone  : ${f.today} (${f.timezone})`);
      console.log(`Next Payday      : ${f.nextPayday} (window through ${f.windowEnd}, ${f.days} days inclusive)`);
      console.log(`Status           : ${f.status}`);
      console.log(`Spendable Cash   : ${fmtMoney(f.operands.spendableCashCents, cur)}`);
      for (const a of f.selectedCashAccounts) {
        console.log(`  + ${a.name} (…${a.mask || '----'}): available ${fmtMoney(a.availableCents, cur)} (current ${fmtMoney(a.currentCents, cur)})`);
      }
      console.log(`Reserved Bills   : ${fmtMoney(f.operands.reservedCents, cur)}`);
      for (const r of f.reservedItems) {
        console.log(`  - ${r.name} (due ${r.dueDate}${r.overdue ? ', OVERDUE' : ''}): ${fmtMoney(r.amountCents, cur)}`);
      }
      console.log(`Cushion          : ${fmtMoney(f.operands.cushionCents, cur)}`);
      console.log(`Net Safe         : ${fmtMoney(f.operands.netSafeCents, cur)}`);
      console.log(`Daily Number     : ${f.dailyCents === null ? 'NULL (missing balance)' : fmtMoney(f.dailyCents, cur) + '/day'}`);
      if (f.isShortfall) console.log(`Shortfall        : ${fmtMoney(f.shortfallCents, cur)}`);
      console.log(`Pending Subtracted Again: ${f.operands.pendingSubtractedFromCash}`);
      console.log(`Expected Income Counted : ${f.operands.expectedIncomeCounted}`);
      const bf = snap.balanceFreshness || (snap.syncStatus && snap.syncStatus.balanceFreshness) || {};
      console.log(`Balance Freshness       : ${bf.source || 'cached'} (${bf.updatedAt || snap.syncStatus.underlyingDataFreshnessAt || 'unknown'})`);
      console.log(`Last Successful Sync    : ${snap.syncStatus.lastSuccessfulSyncAt || 'never'}`);
      console.log(`Underlying Freshness    : ${snap.syncStatus.underlyingDataFreshnessAt || 'unknown'}`);
      if (f.warnings.length) {
        console.log(`Warnings (${f.warnings.length}):`);
        for (const w of f.warnings) console.log(`  ! [${w.code}] ${w.message}`);
      }
      return;
    }

    if (cmd === 'set-cushion') {
      const val = Number(sub);
      if (!Number.isFinite(val) || val < 0) throw new Error('Usage: set-cushion <non-negative dollars>');
      const res = await api.request('POST', '/api/books/edit', {
        op: 'set_cushion', cushion: val, actor, actorType, note: auditNote
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (cmd === 'set-payday') {
      if (!flags.next) throw new Error('Usage: set-payday --next YYYY-MM-DD [--cadence biweekly]');
      const res = await api.request('POST', '/api/books/edit', {
        op: 'set_payday',
        nextDate: flags.next,
        cadence: flags.cadence || 'biweekly',
        actor,
        actorType,
        note: auditNote
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (cmd === 'account') {
      if (sub === 'select') {
        const accountId = positionals[2];
        if (!accountId || flags.cash === undefined) throw new Error('Usage: account select <accountId> --cash true|false');
        const includeInCash = String(flags.cash).toLowerCase() === 'true';
        const res = await api.request('POST', '/api/books/edit', {
          op: 'update_account_settings', accountId, includeInCash, actor, actorType, note: auditNote
        });
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      if (sub === 'card-mode') {
        const accountId = positionals[2];
        if (!accountId || !flags.mode) throw new Error('Usage: account card-mode <accountId> --mode statement|minimum|custom');
        const payload = {
          op: 'update_account_settings',
          accountId,
          paymentMode: flags.mode,
          actor,
          actorType,
          note: auditNote
        };
        if (flags.statement !== undefined) payload.statementBalance = Number(flags.statement);
        if (flags.minimum !== undefined) payload.minimumPayment = Number(flags.minimum);
        if (flags.custom !== undefined) payload.customPayment = Number(flags.custom);
        if (flags.due !== undefined) payload.nextDue = flags.due;
        if (flags['due-day'] !== undefined) payload.dueDay = Number(flags['due-day']);
        if (flags['pay-from'] !== undefined) payload.payFromAccountId = flags['pay-from'];
        const res = await api.request('POST', '/api/books/edit', payload);
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      if (sub === 'mark-paid') {
        const accountId = positionals[2];
        if (!accountId || !flags.cycle) throw new Error('Usage: account mark-paid <accountId> --cycle YYYY-MM-DD [--paid-date YYYY-MM-DD]');
        const res = await api.request('POST', '/api/books/edit', {
          op: 'mark_obligation_paid',
          kind: 'credit_card',
          id: accountId,
          cycle: flags.cycle,
          paidDate: flags['paid-date'],
          actor,
          actorType,
          note: auditNote
        });
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      throw new Error('Unknown account subcommand. Use: select | card-mode | mark-paid');
    }

    if (cmd === 'bill') {
      if (sub === 'list') {
        const books = await api.request('GET', '/api/books');
        console.log(JSON.stringify(books.promises || [], null, 2));
        return;
      }
      if (sub === 'add' || sub === 'update') {
        const payload = {
          op: 'upsert_promise',
          id: flags.id || (sub === 'update' ? positionals[2] : undefined),
          name: flags.name,
          amount: flags.amount !== undefined ? Number(flags.amount) : undefined,
          dueDate: flags.due,
          dueDay: flags['due-day'] !== undefined ? Number(flags['due-day']) : undefined,
          cadence: flags.cadence,
          payFromAccountId: flags.account,
          payUrl: flags['pay-url'],
          itemNote: flags['item-note'],
          actor,
          actorType,
          note: auditNote
        };
        const res = await api.request('POST', '/api/books/edit', payload);
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      if (sub === 'mark-paid') {
        const id = positionals[2];
        if (!id || !flags.cycle) throw new Error('Usage: bill mark-paid <billId> --cycle YYYY-MM-DD [--paid-date YYYY-MM-DD]');
        const res = await api.request('POST', '/api/books/edit', {
          op: 'mark_obligation_paid',
          kind: 'promise',
          id,
          cycle: flags.cycle,
          paidDate: flags['paid-date'],
          actor,
          actorType,
          note: auditNote
        });
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      if (sub === 'retire') {
        const id = positionals[2];
        if (!id) throw new Error('Usage: bill retire <billId>');
        const res = await api.request('POST', '/api/books/edit', {
          op: 'retire_promise', id, actor, actorType, note: auditNote
        });
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      throw new Error('Unknown bill subcommand. Use: list | add | update | mark-paid | retire');
    }

    if (cmd === 'debt') {
      if (sub === 'list') {
        const books = await api.request('GET', '/api/books');
        console.log(JSON.stringify(books.debts || [], null, 2));
        return;
      }
      if (sub === 'add' || sub === 'update') {
        const payload = {
          op: 'upsert_debt',
          id: flags.id || (sub === 'update' ? positionals[2] : undefined),
          name: flags.name,
          balance: flags.balance !== undefined ? Number(flags.balance) : undefined,
          monthlyPayment: flags.payment !== undefined ? Number(flags.payment) : undefined,
          nextDue: flags.due,
          dueDay: flags['due-day'] !== undefined ? Number(flags['due-day']) : undefined,
          payFromAccountId: flags.account,
          payUrl: flags['pay-url'],
          itemNote: flags['item-note'],
          actor,
          actorType,
          note: auditNote
        };
        const res = await api.request('POST', '/api/books/edit', payload);
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      if (sub === 'mark-paid') {
        const id = positionals[2];
        if (!id || !flags.cycle) throw new Error('Usage: debt mark-paid <debtId> --cycle YYYY-MM-DD [--paid-date YYYY-MM-DD]');
        const res = await api.request('POST', '/api/books/edit', {
          op: 'mark_obligation_paid',
          kind: 'debt',
          id,
          cycle: flags.cycle,
          paidDate: flags['paid-date'],
          actor,
          actorType,
          note: auditNote
        });
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      if (sub === 'payoff') {
        const id = positionals[2];
        if (!id) throw new Error('Usage: debt payoff <debtId>');
        const res = await api.request('POST', '/api/books/edit', {
          op: 'payoff_debt', id, actor, actorType, note: auditNote
        });
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      throw new Error('Unknown debt subcommand. Use: list | add | update | mark-paid | payoff');
    }

    if (cmd === 'income') {
      if (sub === 'list') {
        const books = await api.request('GET', '/api/books');
        console.log(JSON.stringify(books.income || [], null, 2));
        return;
      }
      if (sub === 'add') {
        const res = await api.request('POST', '/api/books/edit', {
          op: 'upsert_income',
          id: flags.id,
          name: flags.name,
          amount: flags.amount !== undefined ? Number(flags.amount) : undefined,
          nextDate: flags.next,
          cadence: flags.cadence || 'biweekly',
          actor,
          actorType,
          note: auditNote
        });
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      if (sub === 'remove') {
        const id = positionals[2];
        if (!id) throw new Error('Usage: income remove <incomeId>');
        const res = await api.request('POST', '/api/books/edit', {
          op: 'remove_income', id, actor, actorType, note: auditNote
        });
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      throw new Error('Unknown income subcommand. Use: list | add | remove');
    }

    if (cmd === 'annotate-tx') {
      const txId = sub;
      if (!txId) throw new Error('Usage: annotate-tx <txId> [--category ...] [--subcategory ...] [--tx-note ...]');
      const res = await api.request('POST', '/api/transactions/annotate', {
        txId,
        category: flags.category,
        subcategory: flags.subcategory,
        txNote: flags['tx-note'] !== undefined ? flags['tx-note'] : flags.note,
        actor,
        actorType,
        note: auditNote
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (cmd === 'audit') {
      const limit = Number(flags.limit || 20);
      const res = await api.request('GET', `/api/audit?limit=${limit}`);
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (cmd === 'plaid') {
      if (sub === 'status') {
        const res = await api.request('GET', '/api/plaid/items');
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      if (sub === 'handoff') {
        const mode = flags.update ? 'update' : 'connect';
        const res = await api.request('POST', '/api/plaid/handoff', {
          mode,
          itemId: flags.update ? String(flags.update) : undefined
        });
        const fullUrl = `${baseUrl}${res.path}`;
        if (asJson) {
          console.log(JSON.stringify({ ...res, localUrl: fullUrl }, null, 2));
        } else {
          console.log('Status: waiting for bank authorization');
          console.log(`Handoff ID : ${res.id}`);
          console.log(`Mode       : ${res.mode}`);
          console.log(`Open URL   : ${fullUrl}`);
          console.log(`Expires at : ${res.expiresAt}`);
          console.log('Open that URL on YOUR OWN device (via HTTPS proxy or SSH local port forward) and complete Plaid Link.');
        }
        return;
      }
      if (sub === 'sync') {
        const res = await api.request('POST', '/api/plaid/sync', {
          itemId: flags.item ? String(flags.item) : undefined
        });
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      if (sub === 'refresh-balance') {
        const res = await api.request('POST', '/api/plaid/balance-refresh', {
          itemId: flags.item ? String(flags.item) : undefined,
          actor,
          actorType
        });
        if (asJson) {
          console.log(JSON.stringify(res, null, 2));
        } else if (res.status === 'not_enabled') {
          console.log(`Not enabled: ${res.message}`);
        } else if (res.ok) {
          const cur = config.currency;
          const daily = res.formula
            ? (res.formula.status === 'missing_balance' ? 'INCOMPLETE (missing balance)' : fmtMoney(res.formula.dailyCents, cur) + '/day')
            : 'N/A';
          console.log(`Real-time balance refresh complete (${res.refreshedItems} institution(s))`);
          console.log(`  Balance source : real-time pull`);
          console.log(`  Refreshed at   : ${res.refreshedAt}`);
          console.log(`  Daily number   : ${daily}`);
        } else {
          console.log(JSON.stringify(res, null, 2));
          if (res.status !== 'no_items') process.exitCode = 1;
        }
        return;
      }
      if (sub === 'disconnect') {
        if (flags.all) {
          const listed = await api.request('GET', '/api/plaid/items');
          const results = [];
          for (const item of listed.items || []) {
            const r = await api.request('POST', `/api/plaid/items/${encodeURIComponent(item.itemId)}/disconnect`, {
              actor,
              actorType
            });
            results.push(r);
          }
          console.log(JSON.stringify({ ok: true, disconnected: results }, null, 2));
          return;
        }
        const itemId = positionals[2];
        if (!itemId) throw new Error('Usage: plaid disconnect <itemId | --all>');
        const res = await api.request('POST', `/api/plaid/items/${encodeURIComponent(itemId)}/disconnect`, {
          actor,
          actorType
        });
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      throw new Error('Unknown plaid subcommand. Use: status | handoff | sync | refresh-balance | disconnect');
    }

    throw new Error(`Unknown command: ${cmd}`);
  } finally {
    await api.logout();
  }
}

main().catch(err => {
  console.error(redactText(err && err.message ? err.message : String(err)));
  process.exit(1);
});
