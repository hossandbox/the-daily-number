#!/usr/bin/env node
/* The Daily Number — Fix-Round Regression Suite (Opus Findings #1–#5).
   Runs sequentially in the foreground with zero external dependencies.
   Fabricated demo data only. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { validateConfig } from '../app/config.mjs';
import { createPlaidClient } from '../app/plaid.mjs';
import { createDailyNumberServer } from '../app/server.mjs';
import {
  exchangePublicTokenAndConnect,
  disconnectPlaidItem
} from '../app/sync.mjs';
import {
  readAllState,
  readAudit,
  atomicWriteJson,
  dataPaths,
  mergeBankFactsAndAnnotations
} from '../app/storage.mjs';

const require = createRequire(import.meta.url);
const DNMath = require('../app/web/math.js');

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const KIT_ROOT = path.resolve(TEST_DIR, '..');
const CLI_PATH = path.join(KIT_ROOT, 'app', 'cli.mjs');

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL  ${name}`);
    console.error(`      ${err && err.stack ? err.stack : err}`);
  }
}

function listenServer(server, host = '127.0.0.1', port = 0) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const addr = server.address();
      resolve({ host: addr.address, port: addr.port, url: `http://${addr.address}:${addr.port}` });
    });
  });
}

function closeServer(server) {
  return new Promise(resolve => server.close(() => resolve()));
}

function runCli(args, env, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d.toString(); });
    child.stderr.on('data', d => { stderr += d.toString(); });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`CLI timed out after ${timeoutMs}ms: ${args.join(' ')}`));
    }, timeoutMs);
    child.once('error', err => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('exit', code => {
      clearTimeout(timer);
      resolve({ status: code, stdout, stderr });
    });
  });
}

async function loginToServer(baseUrl, password) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password })
  });
  assert.equal(res.status, 200, 'Expected 200 login');
  const setCookie = res.headers.get('set-cookie') || '';
  const cookie = setCookie.split(';')[0];
  const { csrfToken } = await res.json();
  return { cookie, csrfToken };
}

async function main() {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dn-fix-round-'));
  const testPassword = 'fix-round-test-password-777';

  try {
    console.log('=== Fix 1: Disconnected Item Teardown & Spendable Cash Exclusion ===');

    await runTest('fix1: disconnecting a $700 bank removes its accounts/transactions and excludes $700 from spendableCashCents', async () => {
      const dataDir = path.join(tmpRoot, 'fix1-disconnect');
      const cfg = validateConfig({
        DN_PASSWORD: testPassword,
        DATA_DIR: dataDir,
        PLAID_ENV: 'sandbox',
        PLAID_CLIENT_ID: 'fix1-client-id',
        PLAID_SECRET: 'fix1-secret-val',
        TIMEZONE: 'America/New_York',
        SYNC_INTERVAL: '0'
      }).config;

      const called = [];
      const mockFetch = async (url) => {
        const endpoint = new URL(url).pathname;
        called.push(endpoint);
        const reply = (status, obj) => ({
          ok: status >= 200 && status < 300,
          status,
          text: async () => JSON.stringify(obj)
        });
        if (endpoint === '/item/public_token/exchange') {
          return reply(200, { access_token: 'access-sandbox-fix1-1', item_id: 'item-fix1-1' });
        }
        if (endpoint === '/accounts/get') {
          return reply(200, {
            accounts: [{
              account_id: 'acct-fix1-chk',
              name: 'Example Checking',
              mask: '1111',
              type: 'depository',
              subtype: 'checking',
              balances: { available: 700, current: 700, limit: null }
            }]
          });
        }
        if (endpoint === '/item/get') {
          return reply(200, {
            status: { transactions: { last_successful_update: '2026-12-19T08:00:00Z' } }
          });
        }
        if (endpoint === '/transactions/sync') {
          return reply(200, {
            accounts: [{
              account_id: 'acct-fix1-chk',
              name: 'Example Checking',
              mask: '1111',
              type: 'depository',
              subtype: 'checking',
              balances: { available: 700, current: 700, limit: null }
            }],
            added: [{
              transaction_id: 'tx-fix1-1',
              account_id: 'acct-fix1-chk',
              date: '2026-12-18',
              name: 'Corner Bakery',
              amount: 12,
              pending: false
            }],
            modified: [],
            removed: [],
            next_cursor: 'cur-fix1-1',
            has_more: false
          });
        }
        if (endpoint === '/item/remove') {
          return reply(200, { request_id: 'req-fix1-rm' });
        }
        throw new Error(`Unexpected endpoint: ${endpoint}`);
      };

      const mockClient = createPlaidClient(cfg, mockFetch);

      // Connect $700 checking bank
      await exchangePublicTokenAndConnect({
        config: cfg,
        plaidClient: mockClient,
        publicToken: 'public-sandbox-fix1',
        institution: { institution_id: 'ins_fix1', name: 'First Example Bank' },
        accountsMeta: [{ mask: '1111', subtype: 'checking' }]
      });

      let st = await readAllState(dataDir);
      let merged = mergeBankFactsAndAnnotations(st.books, st.bankFacts, st.annotations, st.plaidState);
      let formula = DNMath.computeDailyNumber(merged, { today: '2026-12-19', timezone: 'America/New_York' });
      assert.equal(Object.keys(st.plaidState.items).length, 1);
      assert.equal(formula.operands.spendableCashCents, 70000);

      // Disconnect the bank
      const disc = await disconnectPlaidItem({
        config: cfg,
        plaidClient: mockClient,
        itemId: 'item-fix1-1'
      });
      assert.equal(disc.ok, true);
      assert.equal(disc.plaidApiVerified, true);
      assert.ok(called.includes('/item/remove'), '/item/remove must be called first');

      st = await readAllState(dataDir);
      assert.equal(Object.keys(st.plaidState.items).length, 0, 'Should have 0 connected Items after disconnect');
      assert.equal(
        st.bankFacts.accounts.filter(a => a.itemId === 'item-fix1-1').length,
        0,
        'Disconnected Item accounts must be removed from bankFacts.accounts'
      );
      assert.equal(
        st.bankFacts.transactions.filter(t => t.itemId === 'item-fix1-1').length,
        0,
        'Disconnected Item transactions must be removed from bankFacts.transactions'
      );
      assert.equal(
        st.bankFacts.syncStatus.underlyingDataFreshnessAt,
        null,
        'syncStatus.underlyingDataFreshnessAt must be recomputed when last Item disconnects'
      );

      merged = mergeBankFactsAndAnnotations(st.books, st.bankFacts, st.annotations, st.plaidState);
      formula = DNMath.computeDailyNumber(merged, { today: '2026-12-19', timezone: 'America/New_York' });
      assert.equal(merged.accounts.length, 0, 'Merged state must have 0 accounts after last Item disconnects');
      assert.equal(formula.operands.spendableCashCents, 0, 'Disconnected $700 balance must NEVER count as spendable cash');
    });

    await runTest('fix1: mergeBankFactsAndAnnotations excludes accounts from disconnected or missing Plaid Items while keeping active Items', async () => {
      const books = { cushion: 0, payday: { nextDate: '2026-12-29', cadence: 'biweekly' }, promises: [], debts: [], income: [] };
      const bankFacts = {
        schemaVersion: 2,
        source: 'plaid:sandbox',
        accounts: [
          { id: 'acct-disc', itemId: 'item-disc', name: 'Old Checking', type: 'depository', subtype: 'checking', balances: { available: 700, current: 700 } },
          { id: 'acct-active', itemId: 'item-active', name: 'Live Checking', type: 'depository', subtype: 'checking', balances: { available: 300, current: 300 } }
        ],
        transactions: [
          { id: 'tx-disc', itemId: 'item-disc', accountId: 'acct-disc', date: '2026-12-18', name: 'Old Tx', amount: 10, direction: 'out', pending: false },
          { id: 'tx-active', itemId: 'item-active', accountId: 'acct-active', date: '2026-12-18', name: 'Live Tx', amount: 20, direction: 'out', pending: false }
        ],
        syncStatus: {
          items: {
            'item-disc': { status: 'disconnected', institutionName: 'Old Bank' },
            'item-active': { status: 'connected', institutionName: 'Live Bank' }
          }
        }
      };
      const merged = mergeBankFactsAndAnnotations(books, bankFacts, { accounts: {}, transactions: {} });
      assert.deepEqual(merged.accounts.map(a => a.id), ['acct-active']);
      assert.deepEqual(merged.transactions.map(t => t.id), ['tx-active']);

      const formula = DNMath.computeDailyNumber(merged, { today: '2026-12-19', timezone: 'America/New_York' });
      assert.equal(formula.operands.spendableCashCents, 30000);
    });

    console.log('\n=== Fix 2: Overdue Monthly Bills Across Month Rollover & startDate on Create ===');

    await runTest('fix2: unpaid $500 monthly bill (dueDay 25) stays reserved across Dec->Jan rollover (never jumps to $83.33)', async () => {
      const baseInput = {
        accounts: [{
          id: 'acct-chk-1',
          name: 'First Example Bank Checking',
          institution: 'First Example Bank',
          mask: '1001',
          type: 'depository',
          subtype: 'checking',
          balances: { available: 1000, current: 1000 }
        }],
        promises: [{
          id: 'bill-rent-25',
          name: 'Example Monthly Rent',
          amount: 500,
          dueDay: 25,
          cadence: 'monthly',
          startDate: '2026-12-01',
          status: 'active',
          paidMarks: []
        }],
        debts: [],
        transactions: [],
        income: [],
        cushion: 0,
        payday: { nextDate: '2027-01-15', cadence: 'biweekly' }
      };

      // Dec 31: reserved = $500 (2026-12-25 overdue)
      const dec31 = DNMath.computeDailyNumber(baseInput, { today: '2026-12-31', timezone: 'America/New_York' });
      assert.equal(dec31.operands.reservedCents, 50000);
      assert.equal(dec31.reservedItems[0].dueDate, '2026-12-25');
      assert.equal(dec31.reservedItems[0].overdue, true);

      // Jan 3: MUST STILL reserve $500 for 2026-12-25 (daily = $41.66, NOT $83.33!)
      const jan3 = DNMath.computeDailyNumber(baseInput, { today: '2027-01-03', timezone: 'America/New_York' });
      assert.equal(jan3.operands.reservedCents, 50000, 'Prior-month unpaid bill must stay reserved on Jan 3');
      assert.equal(jan3.operands.netSafeCents, 50000);
      assert.equal(jan3.dailyCents, 4166, 'Daily number must be $41.66 (4166 cents), NOT $83.33 (8333 cents)');
      assert.equal(jan3.reservedItems.length, 1);
      assert.equal(jan3.reservedItems[0].dueDate, '2026-12-25');
      assert.equal(jan3.reservedItems[0].overdue, true);
      assert.equal(jan3.reservedItems[0].daysOverdue, 9);

      // Fallback to createdAt when startDate is omitted
      const createdAtInput = structuredClone(baseInput);
      delete createdAtInput.promises[0].startDate;
      createdAtInput.promises[0].createdAt = '2026-12-01T14:00:00.000Z';
      const jan3Created = DNMath.computeDailyNumber(createdAtInput, { today: '2027-01-03', timezone: 'America/New_York' });
      assert.equal(jan3Created.operands.reservedCents, 50000, 'Should fall back to createdAt when startDate is absent');
      assert.equal(jan3Created.reservedItems[0].dueDate, '2026-12-25');
    });

    await runTest('fix2: upsert_promise and upsert_debt set startDate on create so new monthly bills do not create phantom history', async () => {
      const dataDir = path.join(tmpRoot, 'fix2-startdate');
      const cfg = validateConfig({
        DN_PASSWORD: testPassword,
        DATA_DIR: dataDir,
        TIMEZONE: 'America/New_York',
        SYNC_INTERVAL: '0'
      }).config;

      const appServer = createDailyNumberServer(cfg, { disableBackgroundSync: true });
      const appAddr = await listenServer(appServer);
      try {
        const { cookie, csrfToken } = await loginToServer(appAddr.url, testPassword);

        // Create monthly promise with only dueDay (no explicit startDate)
        const pRes = await fetch(`${appAddr.url}/api/books/edit`, {
          method: 'POST',
          headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
          body: JSON.stringify({
            op: 'upsert_promise',
            id: 'bill-new-monthly',
            name: 'Example Streaming',
            amount: 25,
            dueDay: 1,
            cadence: 'monthly',
            actor: 'owner',
            actorType: 'human'
          })
        });
        assert.equal(pRes.status, 200);

        // Create monthly debt with only dueDay (no explicit startDate)
        const dRes = await fetch(`${appAddr.url}/api/books/edit`, {
          method: 'POST',
          headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
          body: JSON.stringify({
            op: 'upsert_debt',
            id: 'debt-new-monthly',
            name: 'Example Personal Loan',
            balance: 1200,
            monthlyPayment: 100,
            dueDay: 1,
            actor: 'owner',
            actorType: 'human'
          })
        });
        assert.equal(dRes.status, 200);

        const st = await readAllState(dataDir);
        const createdBill = st.books.promises.find(p => p.id === 'bill-new-monthly');
        const createdDebt = st.books.debts.find(d => d.id === 'debt-new-monthly');

        assert.match(String(createdBill.startDate || ''), /^\d{4}-\d{2}-\d{2}$/, 'upsert_promise must set startDate on create');
        assert.match(String(createdDebt.startDate || ''), /^\d{4}-\d{2}-\d{2}$/, 'upsert_debt must set startDate on create');

        // Evaluating on a mid-month date equal to startDate must NOT generate a phantom 1st-of-month overdue cycle
        const phantomCheck = DNMath.computeDailyNumber({
          accounts: [{ id: 'a1', name: 'Chk', type: 'depository', subtype: 'checking', balances: { available: 1000, current: 1000 } }],
          promises: [{ ...createdBill, startDate: '2026-12-19' }],
          debts: [{ ...createdDebt, startDate: '2026-12-19' }],
          transactions: [],
          income: [],
          cushion: 0,
          payday: { nextDate: '2026-12-29', cadence: 'biweekly' }
        }, { today: '2026-12-19', timezone: 'America/New_York' });
        assert.equal(phantomCheck.operands.reservedCents, 0, 'New dueDay:1 bill/debt created on Dec 19 must NOT create phantom Dec 1 overdue history');
      } finally {
        await closeServer(appServer);
      }
    });

    console.log('\n=== Fix 3: mark_obligation_paid for Promises, Credit Cards, and Debts ===');

    await runTest('fix3: Opus card case ($900 balance, dueDay 8, missed $400 payment) + debt + promise mark-paid via CLI/API and audit log', async () => {
      const dataDir = path.join(tmpRoot, 'fix3-mark-paid');
      const cfg = validateConfig({
        DN_PASSWORD: testPassword,
        DATA_DIR: dataDir,
        TIMEZONE: 'America/New_York',
        SYNC_INTERVAL: '0'
      }).config;

      const p = dataPaths(dataDir);
      await atomicWriteJson(p.bankFacts, {
        schemaVersion: 2,
        source: 'demo-seed',
        accounts: [
          {
            id: 'acct-chk-1',
            name: 'First Example Bank Checking',
            institution: 'First Example Bank',
            mask: '1001',
            type: 'depository',
            subtype: 'checking',
            balances: { available: 1000, current: 1000 }
          },
          {
            id: 'acct-cc-1',
            name: 'Example Rewards Card',
            institution: 'Example Card Bank',
            mask: '3001',
            type: 'credit',
            subtype: 'credit card',
            balances: { available: 4100, current: 900, limit: 5000 }
          }
        ],
        transactions: [
          {
            id: 'tx-card-pmt-missed',
            accountId: 'acct-chk-1',
            date: '2027-01-07',
            name: 'EXAMPLE CARD BANK PAYMENT',
            merchantName: 'Example Card Bank',
            amount: 400,
            direction: 'out',
            pending: false
          }
        ],
        syncStatus: { items: {} }
      });
      await atomicWriteJson(p.annotations, {
        schemaVersion: 2,
        accounts: {
          'acct-cc-1': {
            paymentMode: 'statement',
            dueDay: 8,
            startDate: '2027-01-01',
            paidMarks: []
          }
        },
        transactions: {}
      });
      await atomicWriteJson(p.books, {
        schemaVersion: 2,
        cushion: 0,
        payday: { nextDate: '2027-01-20', cadence: 'biweekly' },
        promises: [
          {
            id: 'bill-util-1',
            name: 'Example Water',
            amount: 75,
            dueDay: 8,
            cadence: 'monthly',
            startDate: '2027-01-01',
            status: 'active',
            paidMarks: []
          }
        ],
        debts: [
          {
            id: 'debt-loan-1',
            name: 'Example Auto Loan',
            balance: 3000,
            original: 5000,
            monthlyPayment: 200,
            dueDay: 8,
            startDate: '2027-01-01',
            status: 'active',
            paidMarks: []
          }
        ],
        goals: [],
        income: [],
        updatedAt: '2027-01-01T00:00:00Z'
      });

      const appServer = createDailyNumberServer(cfg, { disableBackgroundSync: true });
      const appAddr = await listenServer(appServer);
      const cliEnv = {
        PATH: process.env.PATH,
        DN_ENV_FILE: '/nonexistent/env',
        DN_PASSWORD: testPassword,
        DATA_DIR: dataDir,
        PORT: String(appAddr.port),
        TIMEZONE: 'America/New_York',
        SYNC_INTERVAL: '0'
      };

      try {
        // Before mark-paid on Jan 10: matcher missed the $400 payment -> $900 card + $200 debt + $75 bill = $1,175 reserved
        let snapRes = await runCli(['snapshot', '--date', '2027-01-10', '--json'], cliEnv);
        assert.equal(snapRes.status, 0, snapRes.stderr);
        let snap = JSON.parse(snapRes.stdout);
        assert.equal(snap.formula.operands.reservedCents, 117500);

        // 1. Mark credit card paid via CLI `account mark-paid`
        const ccMark = await runCli(
          ['account', 'mark-paid', 'acct-cc-1', '--cycle', '2027-01-08', '--actor', 'bookkeeper-agent', '--note', 'Posted $400 payment missed by matcher'],
          cliEnv
        );
        assert.equal(ccMark.status, 0, `account mark-paid failed: ${ccMark.stderr}`);
        const ccMarkJson = JSON.parse(ccMark.stdout);
        assert.equal(ccMarkJson.ok, true);
        assert.equal(ccMarkJson.audit.action, 'mark_obligation_paid');
        assert.equal(ccMarkJson.audit.entityId, 'acct-cc-1');

        // After card mark-paid: card payment is NO LONGER reserved (not subtracted twice!)
        snapRes = await runCli(['snapshot', '--date', '2027-01-10', '--json'], cliEnv);
        snap = JSON.parse(snapRes.stdout);
        assert.equal(snap.formula.operands.reservedCents, 27500, 'Card payment must stop reserving once marked paid');
        assert.ok(
          snap.formula.paidItems.some(i => i.kind === 'credit_card' && i.dueDate === '2027-01-08' && i.via === 'mark'),
          'Marked card cycle must appear in paidItems'
        );

        // 2. Mark debt paid via CLI `debt mark-paid`
        const debtMark = await runCli(
          ['debt', 'mark-paid', 'debt-loan-1', '--cycle', '2027-01-08', '--actor', 'bookkeeper-agent'],
          cliEnv
        );
        assert.equal(debtMark.status, 0, `debt mark-paid failed: ${debtMark.stderr}`);
        const debtMarkJson = JSON.parse(debtMark.stdout);
        assert.equal(debtMarkJson.ok, true);
        assert.equal(debtMarkJson.audit.action, 'mark_obligation_paid');
        assert.equal(debtMarkJson.audit.entityId, 'debt-loan-1');

        snapRes = await runCli(['snapshot', '--date', '2027-01-10', '--json'], cliEnv);
        snap = JSON.parse(snapRes.stdout);
        assert.equal(snap.formula.operands.reservedCents, 7500, 'Debt payment must stop reserving once marked paid');

        // 3. Mark promise paid via CLI `bill mark-paid`
        const billMark = await runCli(
          ['bill', 'mark-paid', 'bill-util-1', '--cycle', '2027-01-08', '--actor', 'bookkeeper-agent'],
          cliEnv
        );
        assert.equal(billMark.status, 0, `bill mark-paid failed: ${billMark.stderr}`);
        const billMarkJson = JSON.parse(billMark.stdout);
        assert.equal(billMarkJson.ok, true);
        assert.equal(billMarkJson.audit.action, 'mark_obligation_paid');
        assert.equal(billMarkJson.audit.entityId, 'bill-util-1');

        snapRes = await runCli(['snapshot', '--date', '2027-01-10', '--json'], cliEnv);
        snap = JSON.parse(snapRes.stdout);
        assert.equal(snap.formula.operands.reservedCents, 0, 'All three marked obligations must stop reserving');
        assert.equal(snap.formula.dailyCents, 10000, '$1,000 / 10 days = $100/day');

        // Verify audit log contains all three mark_obligation_paid entries with before/after
        const audit = await readAudit(dataDir, 10);
        const markEntries = audit.filter(e => e.action === 'mark_obligation_paid');
        assert.equal(markEntries.length, 3, 'Expected 3 mark_obligation_paid audit entries');

        // Verify UI bundle exposes mark_obligation_paid for promise, card, and debt rows
        const appJs = await (await fetch(`${appAddr.url}/app.js`)).text();
        assert.match(appJs, /mark_obligation_paid/, 'UI must call mark_obligation_paid');
        assert.match(appJs, /data-kind="credit_card"|credit_card/, 'UI must expose mark-paid for credit cards');
        assert.match(appJs, /data-kind="debt"|'debt'/, 'UI must expose mark-paid for debts');
      } finally {
        await closeServer(appServer);
      }
    });

    console.log('\n=== Fix 4: Credit Card With Balance & No Due Date ===');

    await runTest('fix4: Opus case ($1,000 checking + $800 card with no due date) reserves $800 due-today + emits card_due_date_missing error', async () => {
      const res = DNMath.computeDailyNumber({
        accounts: [
          {
            id: 'acct-chk-1',
            name: 'First Example Bank Checking',
            institution: 'First Example Bank',
            mask: '1001',
            type: 'depository',
            subtype: 'checking',
            balances: { available: 1000, current: 1000 }
          },
          {
            id: 'acct-cc-nodue',
            name: 'Example Rewards Card',
            institution: 'Example Card Bank',
            mask: '3002',
            type: 'credit',
            subtype: 'credit card',
            balances: { available: 4200, current: 800, limit: 5000 },
            paymentMode: 'statement'
          }
        ],
        promises: [],
        debts: [],
        transactions: [],
        income: [],
        cushion: 0,
        payday: { nextDate: '2026-05-11', cadence: 'biweekly' }
      }, { today: '2026-05-01', timezone: 'America/New_York' });

      assert.equal(res.operands.reservedCents, 80000, 'Must reserve $800 conservatively as due today, never $0 silently');
      assert.equal(res.dailyCents, 2000, '$1,000 - $800 = $200 / 10 days = $20/day');
      assert.equal(res.reservedItems.length, 1);
      assert.equal(res.reservedItems[0].dueDate, '2026-05-01');
      assert.equal(res.reservedItems[0].amountCents, 80000);

      const warn = res.warnings.find(w => w.code === 'card_due_date_missing');
      assert.ok(warn, 'Must emit card_due_date_missing warning');
      assert.equal(warn.severity, 'error', 'card_due_date_missing warning must have severity error');
      assert.equal(warn.accountId, 'acct-cc-nodue');

      // Zero-balance card with no due date should NOT warn or reserve
      const zeroCard = DNMath.computeDailyNumber({
        accounts: [
          { id: 'acct-chk-1', name: 'Chk', type: 'depository', subtype: 'checking', balances: { available: 1000, current: 1000 } },
          { id: 'acct-cc-zero', name: 'Zero Card', type: 'credit', subtype: 'credit card', balances: { available: 5000, current: 0, limit: 5000 } }
        ],
        promises: [],
        debts: [],
        transactions: [],
        income: [],
        cushion: 0,
        payday: { nextDate: '2026-05-11', cadence: 'biweekly' }
      }, { today: '2026-05-01', timezone: 'America/New_York' });
      assert.equal(zeroCard.operands.reservedCents, 0);
      assert.equal(zeroCard.warnings.filter(w => w.code === 'card_due_date_missing').length, 0);
    });

    await runTest('fix4: card_due_date_missing warning surfaces in CLI status/snapshot, UI app.js, and RUNBOOK Step 8', async () => {
      const dataDir = path.join(tmpRoot, 'fix4-surface');
      const cfg = validateConfig({
        DN_PASSWORD: testPassword,
        DATA_DIR: dataDir,
        TIMEZONE: 'America/New_York',
        SYNC_INTERVAL: '0'
      }).config;

      const p = dataPaths(dataDir);
      await atomicWriteJson(p.bankFacts, {
        schemaVersion: 2,
        source: 'demo-seed',
        accounts: [
          { id: 'acct-chk-1', name: 'Checking', type: 'depository', subtype: 'checking', balances: { available: 1000, current: 1000 } },
          { id: 'acct-cc-nodue', name: 'New Rewards Card', type: 'credit', subtype: 'credit card', balances: { available: 4200, current: 800, limit: 5000 } }
        ],
        transactions: [],
        syncStatus: { items: {} }
      });
      await atomicWriteJson(p.books, {
        schemaVersion: 2,
        cushion: 0,
        payday: { nextDate: '2026-12-29', cadence: 'biweekly' },
        promises: [],
        debts: [],
        goals: [],
        income: []
      });

      const appServer = createDailyNumberServer(cfg, { disableBackgroundSync: true });
      const appAddr = await listenServer(appServer);
      const cliEnv = {
        PATH: process.env.PATH,
        DN_ENV_FILE: '/nonexistent/env',
        DN_PASSWORD: testPassword,
        DATA_DIR: dataDir,
        PORT: String(appAddr.port),
        TIMEZONE: 'America/New_York',
        SYNC_INTERVAL: '0'
      };

      try {
        const statusOut = await runCli(['status'], cliEnv);
        assert.equal(statusOut.status, 0, statusOut.stderr);
        assert.match(statusOut.stdout, /card_due_date_missing/, 'CLI status must surface card_due_date_missing');

        const snapOut = await runCli(['snapshot', '--date', '2026-12-19'], cliEnv);
        assert.equal(snapOut.status, 0, snapOut.stderr);
        assert.match(snapOut.stdout, /card_due_date_missing/, 'CLI snapshot must surface card_due_date_missing');

        const appJs = await (await fetch(`${appAddr.url}/app.js`)).text();
        assert.match(appJs, /card_due_date_missing/, 'UI app.js must surface card_due_date_missing warning');

        const runbook = await fs.readFile(path.join(KIT_ROOT, 'RUNBOOK.md'), 'utf8');
        const step8Idx = runbook.indexOf('## Step 8');
        const step9Idx = runbook.indexOf('## Step 9');
        assert.ok(step8Idx > 0 && step9Idx > step8Idx);
        const step8 = runbook.slice(step8Idx, step9Idx);
        assert.match(step8, /due day|--due-day/i, 'RUNBOOK Step 8 must check that every connected card has a due day set');
        assert.match(step8, /card_due_date_missing|card-mode/i, 'RUNBOOK Step 8 must document card due-day check/remediation');
      } finally {
        await closeServer(appServer);
      }
    });

    console.log('\n=== Fix 5: Login Throttling Behind Documented nginx Recipe ===');

    await runTest('fix5: spoofed X-Forwarded-For per request cannot bypass 5-per-15-min login throttle', async () => {
      const dataDir = path.join(tmpRoot, 'fix5-throttle');
      const cfg = validateConfig({
        DN_PASSWORD: testPassword,
        DATA_DIR: dataDir,
        TIMEZONE: 'America/New_York',
        SYNC_INTERVAL: '0'
      }).config;

      const appServer = createDailyNumberServer(cfg, { disableBackgroundSync: true });
      const appAddr = await listenServer(appServer);

      try {
        // Case A: Proxy appends real IP to attacker's random X-Forwarded-For (no X-Real-IP)
        // Server must use the LAST entry (198.51.100.42), NOT the first spoofed entry.
        const realAttackerA = '198.51.100.42';
        for (let i = 1; i <= 5; i++) {
          const res = await fetch(`${appAddr.url}/api/auth/login`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-forwarded-for': `203.0.113.${i}, ${realAttackerA}`
            },
            body: JSON.stringify({ password: `wrong-guess-${i}` })
          });
          assert.equal(res.status, 401, `Attempt ${i} should return 401`);
        }
        const blockedA = await fetch(`${appAddr.url}/api/auth/login`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-forwarded-for': `203.0.113.99, ${realAttackerA}`
          },
          body: JSON.stringify({ password: 'wrong-guess-6' })
        });
        assert.equal(blockedA.status, 429, '6th attempt from same real IP with rotating spoofed XFF must return 429');
        assert.ok(blockedA.headers.get('retry-after'), '429 response must include Retry-After header');

        // Case B: nginx sends X-Real-IP alongside X-Forwarded-For
        const realAttackerB = '198.51.100.77';
        for (let i = 1; i <= 5; i++) {
          const res = await fetch(`${appAddr.url}/api/auth/login`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-real-ip': realAttackerB,
              'x-forwarded-for': `192.0.2.${i}, ${realAttackerB}`
            },
            body: JSON.stringify({ password: `wrong-b-${i}` })
          });
          assert.equal(res.status, 401);
        }
        const blockedB = await fetch(`${appAddr.url}/api/auth/login`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-real-ip': realAttackerB,
            'x-forwarded-for': `192.0.2.200, ${realAttackerB}`
          },
          body: JSON.stringify({ password: 'wrong-b-6' })
        });
        assert.equal(blockedB.status, 429, '6th attempt with X-Real-IP + rotating spoofed XFF must return 429');

        // Distinct real client IP is NOT throttled
        const otherClient = await fetch(`${appAddr.url}/api/auth/login`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-real-ip': '198.51.100.99',
            'x-forwarded-for': '198.51.100.99'
          },
          body: JSON.stringify({ password: testPassword })
        });
        assert.equal(otherClient.status, 200, 'Different real client IP must still be able to log in');
      } finally {
        await closeServer(appServer);
      }
    });

    await runTest('fix5: documented nginx recipe sets X-Forwarded-For to $remote_addr (not $proxy_add_x_forwarded_for)', async () => {
      const proxyDoc = await fs.readFile(path.join(KIT_ROOT, 'deploy', 'reverse-proxy.md'), 'utf8');
      assert.equal(
        proxyDoc.includes('$proxy_add_x_forwarded_for'),
        false,
        'nginx recipe must NOT use $proxy_add_x_forwarded_for'
      );
      assert.match(
        proxyDoc,
        /proxy_set_header\s+X-Forwarded-For\s+\$remote_addr;/,
        'nginx recipe must set proxy_set_header X-Forwarded-For $remote_addr;'
      );
    });
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }

  console.log(`\n=== Fix-Round Summary: ${passed} passed, ${failed} failed ===`);
  if (failed > 0) process.exit(1);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
