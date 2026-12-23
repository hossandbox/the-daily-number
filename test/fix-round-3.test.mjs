#!/usr/bin/env node
/* The Daily Number — Fix Round 3 Regression Suite (Opus Re-check #2 Findings H-1 and L-5).
   Runs sequentially in the foreground with zero external dependencies.
   Fabricated demo data only. */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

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

function makeCheckingAccount(available = 5000) {
  return {
    id: 'acct-chk-1',
    name: 'First Example Bank Checking',
    institution: 'First Example Bank',
    mask: '1001',
    type: 'depository',
    subtype: 'checking',
    balances: { available, current: available }
  };
}

function makeExampleCard(overrides = {}) {
  return {
    id: 'acct-cc-1',
    name: 'Example Rewards Card',
    institution: 'Example Card Bank',
    mask: '3001',
    type: 'credit',
    subtype: 'credit card',
    balances: { available: 4100, current: 900, limit: 5000 },
    paymentMode: 'statement',
    dueDay: 8,
    ...overrides
  };
}

function makeMissedCardPayments(dates) {
  return dates.map((date, idx) => ({
    id: `tx-cc-${idx + 1}`,
    accountId: 'acct-chk-1',
    date,
    name: 'EXAMPLE CARD BANK PAYMENT',
    merchantName: 'Example Card Bank',
    amount: 400,
    direction: 'out',
    pending: false
  }));
}

async function main() {
  console.log('=== H-1: Credit Card Reserves At Most One Unmatched Cycle Up To Window End ===');

  await runTest('h1-1: anchored card before due day reserves $900 once (daily $273.33), not $1,800', async () => {
    const input = {
      accounts: [
        makeCheckingAccount(5000),
        makeExampleCard({ startDate: '2026-10-01', paidMarks: [] })
      ],
      promises: [],
      debts: [],
      transactions: makeMissedCardPayments(['2026-10-07', '2026-11-07', '2026-12-07']),
      income: [],
      cushion: 0,
      payday: { nextDate: '2027-01-20', cadence: 'biweekly' }
    };

    const res = DNMath.computeDailyNumber(input, {
      today: '2027-01-05',
      timezone: 'America/New_York'
    });

    assert.equal(
      res.operands.reservedCents,
      90000,
      'Anchored $900 card before due day must reserve $900 once (NOT $1,800 across Dec 8 + Jan 8)'
    );
    assert.equal(
      res.dailyCents,
      27333,
      '($5,000 - $900) / 15 days = $273.33 (27333 cents), NOT $213.33 (21333 cents)'
    );

    const cardReserved = res.reservedItems.filter(i => i.kind === 'credit_card');
    assert.equal(cardReserved.length, 1, 'Card must have exactly one reserved cycle');
    assert.equal(cardReserved[0].dueDate, '2026-12-08', 'Latest unmatched past cycle (2026-12-08) is reserved');
    assert.equal(cardReserved[0].overdue, true);

    const cardUpcoming = res.upcomingItems.filter(i => i.kind === 'credit_card');
    assert.ok(
      cardUpcoming.some(i => i.dueDate === '2027-01-08'),
      'In-window later cycle (2027-01-08) must be sent to upcomingItems once one cycle is reserved'
    );
  });

  await runTest('h1-2: anchor-less card before due day reserves $900 once, not $1,800', async () => {
    const input = {
      accounts: [
        makeCheckingAccount(5000),
        makeExampleCard()
      ],
      promises: [],
      debts: [],
      transactions: makeMissedCardPayments(['2026-10-07', '2026-11-07', '2026-12-07']),
      income: [],
      cushion: 0,
      payday: { nextDate: '2027-01-20', cadence: 'biweekly' }
    };

    const res = DNMath.computeDailyNumber(input, {
      today: '2027-01-05',
      timezone: 'America/New_York'
    });

    assert.equal(
      res.operands.reservedCents,
      90000,
      'Anchor-less $900 card before due day must reserve $900 once (NOT $1,800)'
    );
    assert.equal(res.dailyCents, 27333);

    const cardReserved = res.reservedItems.filter(i => i.kind === 'credit_card');
    assert.equal(cardReserved.length, 1);
    assert.equal(cardReserved[0].dueDate, '2026-12-08');
    assert.equal(cardReserved[0].overdue, true);

    const cardUpcoming = res.upcomingItems.filter(i => i.kind === 'credit_card');
    assert.ok(
      cardUpcoming.some(i => i.dueDate === '2027-01-08'),
      '2027-01-08 cycle must be in upcomingItems, not reserved'
    );
  });

  await runTest('h1-3: long window (Jan 10 -> payday Feb 12) reserves $900 once and sends Feb 8 to upcomingItems', async () => {
    const input = {
      accounts: [
        makeCheckingAccount(5000),
        makeExampleCard({ startDate: '2026-10-01', paidMarks: [] })
      ],
      promises: [],
      debts: [],
      transactions: makeMissedCardPayments(['2026-10-07', '2026-11-07', '2026-12-07', '2027-01-07']),
      income: [],
      cushion: 0,
      payday: { nextDate: '2027-02-12', cadence: 'monthly' }
    };

    const res = DNMath.computeDailyNumber(input, {
      today: '2027-01-10',
      timezone: 'America/New_York'
    });

    assert.equal(
      res.operands.reservedCents,
      90000,
      'Long window must reserve $900 once (NOT $1,800 across Jan 8 + Feb 8)'
    );

    const cardReserved = res.reservedItems.filter(i => i.kind === 'credit_card');
    assert.equal(cardReserved.length, 1);
    assert.equal(cardReserved[0].dueDate, '2027-01-08');
    assert.equal(cardReserved[0].overdue, true);
    assert.equal(
      cardReserved.some(i => i.dueDate === '2027-02-08'),
      false,
      '2027-02-08 cycle must NOT appear in reservedItems'
    );

    const cardUpcoming = res.upcomingItems.filter(i => i.kind === 'credit_card');
    assert.ok(
      cardUpcoming.some(i => i.dueDate === '2027-02-08'),
      '2027-02-08 cycle must appear in upcomingItems'
    );
  });

  await runTest('h1-4: New-4-configured card (startDate 2027-01-01) in month 2 (Feb 3 -> payday Feb 20) reserves $900 once', async () => {
    const input = {
      accounts: [
        makeCheckingAccount(5000),
        makeExampleCard({ startDate: '2027-01-01', paidMarks: [] })
      ],
      promises: [],
      debts: [],
      transactions: makeMissedCardPayments(['2027-01-07']),
      income: [],
      cushion: 0,
      payday: { nextDate: '2027-02-20', cadence: 'biweekly' }
    };

    const res = DNMath.computeDailyNumber(input, {
      today: '2027-02-03',
      timezone: 'America/New_York'
    });

    assert.equal(
      res.operands.reservedCents,
      90000,
      'New-4-configured card in month 2 must reserve $900 once (NOT $1,800 across Jan 8 + Feb 8)'
    );

    const cardReserved = res.reservedItems.filter(i => i.kind === 'credit_card');
    assert.equal(cardReserved.length, 1);
    assert.equal(cardReserved[0].dueDate, '2027-01-08');
    assert.equal(cardReserved[0].overdue, true);

    const cardUpcoming = res.upcomingItems.filter(i => i.kind === 'credit_card');
    assert.ok(
      cardUpcoming.some(i => i.dueDate === '2027-02-08'),
      '2027-02-08 cycle must appear in upcomingItems'
    );
  });

  console.log('\n=== Guards: Paid Latest Cycle Frees Next Cycle; Promises Unchanged ===');

  await runTest('guard-5: matched latest cycle (2026-12-08 paidMark) frees next in-window cycle (2027-01-08) for reservation', async () => {
    const input = {
      accounts: [
        makeCheckingAccount(5000),
        makeExampleCard({
          startDate: '2026-10-01',
          paidMarks: [{ cycle: '2026-12-08', date: '2026-12-08', by: 'owner' }]
        })
      ],
      promises: [],
      debts: [],
      transactions: [],
      income: [],
      cushion: 0,
      payday: { nextDate: '2027-01-20', cadence: 'biweekly' }
    };

    const res = DNMath.computeDailyNumber(input, {
      today: '2027-01-05',
      timezone: 'America/New_York'
    });

    assert.equal(
      res.operands.reservedCents,
      90000,
      'When 2026-12-08 is marked paid, the next in-window cycle (2027-01-08) must be reserved'
    );
    const cardReserved = res.reservedItems.filter(i => i.kind === 'credit_card');
    assert.equal(cardReserved.length, 1);
    assert.equal(cardReserved[0].dueDate, '2027-01-08');
    assert.equal(cardReserved[0].overdue, false);

    const cardPaid = res.paidItems.filter(i => i.kind === 'credit_card');
    assert.ok(
      cardPaid.some(i => i.dueDate === '2026-12-08'),
      '2026-12-08 cycle must be recorded in paidItems'
    );
  });

  await runTest('guard-6: anchor-less monthly promise before due day still reserves BOTH prior and current cycles ($1,000)', async () => {
    const input = {
      accounts: [makeCheckingAccount(2000)],
      promises: [
        {
          id: 'bill-example-monthly',
          name: 'Example Monthly Utility',
          amount: 500,
          dueDay: 25,
          cadence: 'monthly',
          status: 'active'
        }
      ],
      debts: [],
      transactions: [],
      income: [],
      cushion: 0,
      payday: { nextDate: '2027-01-15', cadence: 'biweekly' }
    };

    const res = DNMath.computeDailyNumber(input, {
      today: '2026-12-24',
      timezone: 'America/New_York'
    });

    assert.equal(
      res.operands.reservedCents,
      100000,
      'Promises must remain unchanged: both 2026-11-25 and 2026-12-25 reserved ($1,000)'
    );
    const promiseReserved = res.reservedItems.filter(i => i.kind === 'promise');
    assert.equal(promiseReserved.length, 2);
    assert.deepEqual(
      promiseReserved.map(i => i.dueDate),
      ['2026-11-25', '2026-12-25']
    );
    assert.equal(promiseReserved[0].overdue, true);
    assert.equal(promiseReserved[1].overdue, false);
  });

  console.log(`\n=== Fix-Round-3 Summary: ${passed} passed, ${failed} failed ===`);
  if (failed > 0) process.exit(1);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
