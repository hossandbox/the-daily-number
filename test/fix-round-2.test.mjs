#!/usr/bin/env node
/* The Daily Number — Fix Round 2 Regression Suite (Opus Re-check Findings New-1..New-4).
   Runs sequentially in the foreground with zero external dependencies.
   Fabricated demo data only. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

import { validateConfig } from '../app/config.mjs';
import { createDailyNumberServer } from '../app/server.mjs';
import {
  readAllState,
  atomicWriteJson,
  dataPaths
} from '../app/storage.mjs';

const require = createRequire(import.meta.url);
const DNMath = require('../app/web/math.js');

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
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dn-fix-round-2-'));
  const testPassword = 'fix-round-2-test-password-888';

  try {
    console.log('=== New-1: Credit Card Payment Must Not Multiply Per Past Unmatched Month ===');

    await runTest('new1: $900 card (dueDay 8, startDate 2026-10-01) with missed $400 monthly payments reserves $900 (NOT $3,600); promises/debts keep multi-cycle overdue', async () => {
      const cardOnlyInput = {
        accounts: [
          {
            id: 'acct-chk-1',
            name: 'First Example Bank Checking',
            institution: 'First Example Bank',
            mask: '1001',
            type: 'depository',
            subtype: 'checking',
            balances: { available: 5000, current: 5000 }
          },
          {
            id: 'acct-cc-1',
            name: 'Example Rewards Card',
            institution: 'Example Card Bank',
            mask: '3001',
            type: 'credit',
            subtype: 'credit card',
            balances: { available: 4100, current: 900, limit: 5000 },
            paymentMode: 'statement',
            dueDay: 8,
            startDate: '2026-10-01',
            paidMarks: []
          }
        ],
        promises: [],
        debts: [],
        transactions: [
          {
            id: 'tx-cc-oct',
            accountId: 'acct-chk-1',
            date: '2026-10-07',
            name: 'EXAMPLE CARD BANK PAYMENT',
            merchantName: 'Example Card Bank',
            amount: 400,
            direction: 'out',
            pending: false
          },
          {
            id: 'tx-cc-nov',
            accountId: 'acct-chk-1',
            date: '2026-11-07',
            name: 'EXAMPLE CARD BANK PAYMENT',
            merchantName: 'Example Card Bank',
            amount: 400,
            direction: 'out',
            pending: false
          },
          {
            id: 'tx-cc-dec',
            accountId: 'acct-chk-1',
            date: '2026-12-07',
            name: 'EXAMPLE CARD BANK PAYMENT',
            merchantName: 'Example Card Bank',
            amount: 400,
            direction: 'out',
            pending: false
          },
          {
            id: 'tx-cc-jan',
            accountId: 'acct-chk-1',
            date: '2027-01-07',
            name: 'EXAMPLE CARD BANK PAYMENT',
            merchantName: 'Example Card Bank',
            amount: 400,
            direction: 'out',
            pending: false
          }
        ],
        income: [],
        cushion: 0,
        payday: { nextDate: '2027-01-15', cadence: 'biweekly' }
      };

      const res = DNMath.computeDailyNumber(cardOnlyInput, {
        today: '2027-01-10',
        timezone: 'America/New_York'
      });

      assert.equal(
        res.operands.reservedCents,
        90000,
        'Credit card balance snapshot must reserve once ($900), NOT multiply across 4 past months ($3,600)'
      );
      assert.equal(res.dailyCents, 82000, '($5,000 - $900) / 5 days = $820/day, NOT $280/day');
      const cardReserved = res.reservedItems.filter(i => i.kind === 'credit_card');
      assert.equal(cardReserved.length, 1, 'Card should produce at most one past unmatched cycle');
      assert.equal(cardReserved[0].dueDate, '2027-01-08', 'Retained past cycle must be the latest cycle <= today');
      assert.equal(cardReserved[0].overdue, true);

      // Multi-cycle overdue MUST remain preserved for promises and non-card debts (installments)
      const installmentInput = {
        accounts: [
          {
            id: 'acct-chk-1',
            name: 'First Example Bank Checking',
            institution: 'First Example Bank',
            mask: '1001',
            type: 'depository',
            subtype: 'checking',
            balances: { available: 5000, current: 5000 }
          }
        ],
        promises: [
          {
            id: 'bill-installment',
            name: 'Example Storage Unit',
            amount: 100,
            dueDay: 8,
            cadence: 'monthly',
            startDate: '2026-10-01',
            status: 'active',
            paidMarks: []
          }
        ],
        debts: [
          {
            id: 'debt-installment',
            name: 'Example Auto Loan',
            balance: 4000,
            original: 6000,
            monthlyPayment: 200,
            dueDay: 8,
            startDate: '2026-10-01',
            status: 'active',
            paidMarks: []
          }
        ],
        transactions: [],
        income: [],
        cushion: 0,
        payday: { nextDate: '2027-01-15', cadence: 'biweekly' }
      };

      const instRes = DNMath.computeDailyNumber(installmentInput, {
        today: '2027-01-10',
        timezone: 'America/New_York'
      });
      const billCycles = instRes.reservedItems.filter(i => i.kind === 'promise');
      const debtCycles = instRes.reservedItems.filter(i => i.kind === 'debt');
      assert.equal(billCycles.length, 4, 'Monthly promise with 4 missed cycles must still reserve all 4 installments');
      assert.equal(debtCycles.length, 4, 'Monthly debt with 4 missed cycles must still reserve all 4 installments');
      assert.equal(instRes.operands.reservedCents, 120000, '4 x $100 promise + 4 x $200 debt = $1,200 reserved');
    });

    console.log('\n=== New-2: Login Throttling Must Ignore Client-Supplied X-Real-IP ===');

    await runTest('new2: rotating X-Real-IP with fixed X-Forwarded-For (Caddy recipe) triggers 429 on 6th attempt', async () => {
      const dataDir = path.join(tmpRoot, 'new2-xrealip');
      const cfg = validateConfig({
        DN_PASSWORD: testPassword,
        DATA_DIR: dataDir,
        TIMEZONE: 'America/New_York',
        SYNC_INTERVAL: '0'
      }).config;

      const appServer = createDailyNumberServer(cfg, { disableBackgroundSync: true });
      const appAddr = await listenServer(appServer);

      try {
        const realPeerIp = '198.51.100.42';
        for (let i = 1; i <= 5; i++) {
          const res = await fetch(`${appAddr.url}/api/auth/login`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-forwarded-for': realPeerIp,
              'x-real-ip': `203.0.113.${i}`
            },
            body: JSON.stringify({ password: `wrong-pass-${i}` })
          });
          assert.equal(res.status, 401, `Attempt ${i} should return 401`);
        }

        const sixth = await fetch(`${appAddr.url}/api/auth/login`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-forwarded-for': realPeerIp,
            'x-real-ip': '203.0.113.6'
          },
          body: JSON.stringify({ password: 'wrong-pass-6' })
        });
        assert.equal(
          sixth.status,
          429,
          '6th attempt with fixed X-Forwarded-For and rotating X-Real-IP must return 429 (X-Real-IP must not be trusted)'
        );
        assert.ok(sixth.headers.get('retry-after'), '429 response must include Retry-After header');

        // A distinct real peer IP (different XFF) must still be able to log in even if it sends a previously seen X-Real-IP
        const otherClient = await fetch(`${appAddr.url}/api/auth/login`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-forwarded-for': '198.51.100.99',
            'x-real-ip': '203.0.113.1'
          },
          body: JSON.stringify({ password: testPassword })
        });
        assert.equal(otherClient.status, 200, 'Distinct real client IP via X-Forwarded-For must not be throttled');
      } finally {
        await closeServer(appServer);
      }
    });

    console.log('\n=== New-3: Anchor-Less Monthly Items Fall Back to Previous Month ===');

    await runTest('new3: anchor-less monthly bill (dueDay 25, no startDate/createdAt/dueDate/paidMarks) reserves $500 on Dec 31 AND still $500 on Jan 3', async () => {
      const fixtureCase = {
        timezone: 'America/New_York',
        input: {
          accounts: [
            {
              id: 'acct-chk-1',
              name: 'First Example Bank Checking',
              institution: 'First Example Bank',
              mask: '1001',
              type: 'depository',
              subtype: 'checking',
              balances: { available: 1000.00, current: 1000.00 }
            }
          ],
          promises: [
            {
              id: 'bill-anchorless-rent',
              name: 'Example Monthly Rent',
              amount: 500.00,
              dueDay: 25,
              cadence: 'monthly',
              status: 'active'
            }
          ],
          debts: [],
          transactions: [],
          income: [],
          cushion: 0.00,
          payday: { nextDate: '2027-01-15', cadence: 'biweekly' }
        }
      };

      const dec31 = DNMath.computeDailyNumber(fixtureCase.input, {
        today: '2026-12-31',
        timezone: fixtureCase.timezone
      });
      assert.equal(dec31.operands.reservedCents, 50000, 'On Dec 31, anchor-less monthly bill must reserve $500 (Dec 25 cycle)');
      assert.equal(dec31.reservedItems.length, 1);
      assert.equal(dec31.reservedItems[0].dueDate, '2026-12-25');

      const jan3 = DNMath.computeDailyNumber(fixtureCase.input, {
        today: '2027-01-03',
        timezone: fixtureCase.timezone
      });
      assert.equal(jan3.operands.reservedCents, 50000, 'On Jan 3, anchor-less monthly bill must STILL reserve $500 (Dec 25 cycle, NOT $0)');
      assert.equal(jan3.operands.netSafeCents, 50000);
      assert.equal(jan3.dailyCents, 4166, 'Daily number on Jan 3 must be $41.66 (4166 cents), NOT $83.33');
      assert.equal(jan3.reservedItems.length, 1);
      assert.equal(jan3.reservedItems[0].dueDate, '2026-12-25');
      assert.equal(jan3.reservedItems[0].overdue, true);
      assert.equal(jan3.reservedItems[0].daysOverdue, 9);

      // Clearing via mark-paid or posted payment resolves the prior-month reservation
      const markedInput = structuredClone(fixtureCase.input);
      markedInput.promises[0].paidMarks = [{ cycle: '2026-12-25', date: '2026-12-26', by: 'owner' }];
      const jan3Marked = DNMath.computeDailyNumber(markedInput, {
        today: '2027-01-03',
        timezone: fixtureCase.timezone
      });
      assert.equal(jan3Marked.operands.reservedCents, 0, 'Once Dec 25 cycle is marked paid, reservation clears to $0');
    });

    console.log('\n=== New-4: Setting a Card Due Day Must Not Drop the Just-Passed Cycle ===');

    await runTest('new4: setting dueDay 8 on Jan 10 via update_account_settings preserves $800 reservation (Jan 8 cycle survives)', async () => {
      const dataDir = path.join(tmpRoot, 'new4-card-dueday');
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
            id: 'acct-cc-nodue',
            name: 'Example Rewards Card',
            institution: 'Example Card Bank',
            mask: '3002',
            type: 'credit',
            subtype: 'credit card',
            balances: { available: 4200, current: 800, limit: 5000 }
          }
        ],
        transactions: [],
        syncStatus: { items: {} }
      });
      await atomicWriteJson(p.annotations, {
        schemaVersion: 2,
        accounts: {},
        transactions: {}
      });
      await atomicWriteJson(p.books, {
        schemaVersion: 2,
        cushion: 0,
        payday: { nextDate: '2027-01-20', cadence: 'biweekly' },
        promises: [],
        debts: [],
        goals: [],
        income: [],
        updatedAt: '2027-01-01T00:00:00Z'
      });

      const origTodayInTimezone = DNMath.todayInTimezone;
      DNMath.todayInTimezone = () => '2027-01-10';
      const appServer = createDailyNumberServer(cfg, { disableBackgroundSync: true });
      const appAddr = await listenServer(appServer);

      try {
        const { cookie, csrfToken } = await loginToServer(appAddr.url, testPassword);

        // Before setting due day: $800 card with no due date reserves $800 conservatively ($20/day)
        const beforeSnapRes = await fetch(`${appAddr.url}/api/snapshot?date=2027-01-10`, {
          headers: { cookie }
        });
        assert.equal(beforeSnapRes.status, 200);
        const beforeSnap = await beforeSnapRes.json();
        assert.equal(beforeSnap.formula.operands.reservedCents, 80000, 'Before setting dueDay, $800 card must reserve $800');
        assert.equal(beforeSnap.formula.dailyCents, 2000, 'Before setting dueDay, daily number is $20/day');
        assert.ok(
          beforeSnap.formula.warnings.some(w => w.code === 'card_due_date_missing'),
          'Before setting dueDay, card_due_date_missing warning must be emitted'
        );

        // Apply due-day remedy via update_account_settings (due day 8 on Jan 10)
        const editRes = await fetch(`${appAddr.url}/api/books/edit`, {
          method: 'POST',
          headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
          body: JSON.stringify({
            op: 'update_account_settings',
            accountId: 'acct-cc-nodue',
            dueDay: 8,
            actor: 'owner',
            actorType: 'human'
          })
        });
        assert.equal(editRes.status, 200);
        const editJson = await editRes.json();

        assert.equal(
          editJson.formula.operands.reservedCents,
          80000,
          'After setting dueDay 8 on Jan 10, reserved MUST still be $800 (Jan 8 cycle survives, NOT $0)'
        );
        assert.equal(editJson.formula.dailyCents, 2000, 'Daily number must stay $20/day (2000 cents), NOT jump to $100/day');
        assert.equal(editJson.formula.reservedItems.length, 1);
        assert.equal(editJson.formula.reservedItems[0].dueDate, '2027-01-08', 'The Jan 8 cycle must survive');
        assert.equal(
          editJson.formula.warnings.filter(w => w.code === 'card_due_date_missing').length,
          0,
          'card_due_date_missing warning should clear once dueDay is configured'
        );

        const st = await readAllState(dataDir);
        assert.equal(
          st.annotations.accounts['acct-cc-nodue'].startDate,
          '2027-01-01',
          'Auto-set startDate must be first of current month (2027-01-01), not today (2027-01-10)'
        );

        // Subsequent edit must NOT overwrite an existing startDate
        const presetEdit = await fetch(`${appAddr.url}/api/books/edit`, {
          method: 'POST',
          headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
          body: JSON.stringify({
            op: 'update_account_settings',
            accountId: 'acct-cc-nodue',
            startDate: '2026-10-01',
            actor: 'owner',
            actorType: 'human'
          })
        });
        assert.equal(presetEdit.status, 200);

        const nickEdit = await fetch(`${appAddr.url}/api/books/edit`, {
          method: 'POST',
          headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
          body: JSON.stringify({
            op: 'update_account_settings',
            accountId: 'acct-cc-nodue',
            nickname: 'Main Rewards Card',
            actor: 'owner',
            actorType: 'human'
          })
        });
        assert.equal(nickEdit.status, 200);
        const stAfterNick = await readAllState(dataDir);
        assert.equal(
          stAfterNick.annotations.accounts['acct-cc-nodue'].startDate,
          '2026-10-01',
          'Existing startDate must never be overwritten by update_account_settings'
        );
      } finally {
        DNMath.todayInTimezone = origTodayInTimezone;
        await closeServer(appServer);
      }
    });
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }

  console.log(`\n=== Fix-Round-2 Summary: ${passed} passed, ${failed} failed ===`);
  if (failed > 0) process.exit(1);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
