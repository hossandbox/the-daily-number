#!/usr/bin/env node
/* The Daily Number — Stage 1 Verification Suite (Stage A Demo + Security + Engine).
   Runs sequentially in the foreground with zero external dependencies.
   Tests the REAL formula (app/web/math.js), REAL server (app/server.mjs),
   REAL config validator (app/config.mjs), REAL CLI (app/cli.mjs), and
   REAL Plaid sync lifecycle (app/sync.mjs). */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { validateConfig } from '../app/config.mjs';
import { readAllState, seedDemoIfEmpty } from '../app/storage.mjs';
import { createPlaidClient } from '../app/plaid.mjs';
import {
  exchangePublicTokenAndConnect,
  syncAllItems,
  disconnectPlaidItem,
  DuplicateItemError
} from '../app/sync.mjs';

const require = createRequire(import.meta.url);
const DNMath = require('../app/web/math.js');

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const KIT_ROOT = path.resolve(TEST_DIR, '..');
const FIXTURES_PATH = path.join(KIT_ROOT, 'demo', 'fixtures.json');
const DEMO_SEED_DIR = path.join(KIT_ROOT, 'demo', 'seed');
const SERVER_PATH = path.join(KIT_ROOT, 'app', 'server.mjs');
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

async function waitForServerHealth(baseUrl, timeoutMs = 6000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${baseUrl}/api/health`);
      if (r.ok) return;
    } catch {
      // Wait for server socket
    }
    await new Promise(r => setTimeout(r, 80));
  }
  throw new Error(`Server did not become healthy at ${baseUrl} within ${timeoutMs}ms`);
}

async function main() {
  console.log('=== Stage 1 Verification: Formula Fixtures (REAL math.js) ===');
  const fixtureDoc = JSON.parse(await fs.readFile(FIXTURES_PATH, 'utf8'));
  assert.ok(Array.isArray(fixtureDoc.fixtures) && fixtureDoc.fixtures.length >= 6, 'fixtures.json must contain fixtures');

  for (const fx of fixtureDoc.fixtures) {
    await runTest(`fixture:${fx.id} — ${fx.title}`, async () => {
      const actual = DNMath.computeDailyNumber(fx.input, {
        today: fx.today,
        timezone: fx.timezone
      });
      const exp = fx.expected;

      assert.equal(actual.status, exp.status, 'status mismatch');
      assert.equal(actual.days, exp.days, 'days mismatch');
      assert.equal(actual.windowEnd, exp.windowEnd, 'windowEnd mismatch');
      assert.equal(actual.operands.spendableCashCents, exp.spendableCashCents, 'spendableCashCents mismatch');
      assert.equal(actual.operands.reservedCents, exp.reservedCents, 'reservedCents mismatch');
      assert.equal(actual.operands.cushionCents, exp.cushionCents, 'cushionCents mismatch');
      assert.equal(actual.operands.netSafeCents, exp.netSafeCents, 'netSafeCents mismatch');
      assert.equal(actual.dailyCents, exp.dailyCents, 'dailyCents mismatch');
      assert.equal(actual.shortfallCents, exp.shortfallCents, 'shortfallCents mismatch');
      assert.equal(actual.isShortfall, exp.isShortfall, 'isShortfall mismatch');
      assert.equal(actual.operands.pendingSubtractedFromCash, false, 'pending must never be subtracted again');
      assert.equal(actual.operands.expectedIncomeCounted, false, 'expected income must never count before landing');
      assert.equal(actual.cashLocationWarnings.length, exp.cashLocationWarningCount, 'cashLocationWarningCount mismatch');

      if (exp.paidItemIds) {
        assert.deepEqual(actual.paidItems.map(i => i.id).sort(), [...exp.paidItemIds].sort(), 'paidItemIds mismatch');
      }
      if (exp.reservedItemIds) {
        assert.deepEqual(actual.reservedItems.map(i => i.id).sort(), [...exp.reservedItemIds].sort(), 'reservedItemIds mismatch');
      }
      if (exp.upcomingItemIds) {
        assert.deepEqual(actual.upcomingItems.map(i => i.id).sort(), [...exp.upcomingItemIds].sort(), 'upcomingItemIds mismatch');
      }
      if (exp.missingBalanceAccountIds) {
        assert.deepEqual(
          actual.missingBalanceAccounts.map(a => a.id).sort(),
          [...exp.missingBalanceAccountIds].sort(),
          'missingBalanceAccountIds mismatch'
        );
      }
      if (exp.totalDebtCents !== undefined) {
        assert.equal(actual.totalDebtCents, exp.totalDebtCents, 'totalDebtCents mismatch');
      }
      if (exp.cashLocationWarningAccountId) {
        assert.equal(actual.cashLocationWarnings[0].accountId, exp.cashLocationWarningAccountId);
        assert.equal(actual.cashLocationWarnings[0].deficitCents, exp.cashLocationWarningDeficitCents);
      }
    });
  }

  console.log('\n=== Stage 1 Verification: Config Validation & Default Loopback ===');

  await runTest('check(c): default BIND_ADDRESS is loopback only (127.0.0.1)', async () => {
    const res = validateConfig({
      DN_PASSWORD: 'test-strong-password-123',
      DATA_DIR: '/tmp/daily-number-check-c'
    });
    assert.equal(res.ok, true, `Expected valid config, got errors: ${JSON.stringify(res.errors)}`);
    assert.equal(res.config.bindAddress, '127.0.0.1');
    assert.equal(res.config.isLoopback, true);
    assert.equal(res.config.port, 8610);
  });

  await runTest('check(a): server refuses to start on invalid configurations', async () => {
    const badConfigs = [
      { label: 'missing DN_PASSWORD', env: { DATA_DIR: '/tmp/dn-bad-1' } },
      { label: 'placeholder DN_PASSWORD', env: { DN_PASSWORD: 'CHANGE_ME_BEFORE_FIRST_START', DATA_DIR: '/tmp/dn-bad-2' } },
      { label: 'relative DATA_DIR', env: { DN_PASSWORD: 'test-strong-password-123', DATA_DIR: './relative/data' } },
      { label: 'invalid PLAID_ENV', env: { DN_PASSWORD: 'test-strong-password-123', DATA_DIR: '/tmp/dn-bad-3', PLAID_ENV: 'staging' } },
      { label: 'partial Plaid credentials', env: { DN_PASSWORD: 'test-strong-password-123', DATA_DIR: '/tmp/dn-bad-4', PLAID_ENV: 'sandbox', PLAID_CLIENT_ID: 'abc123456' } },
      { label: 'invalid PORT', env: { DN_PASSWORD: 'test-strong-password-123', DATA_DIR: '/tmp/dn-bad-5', PORT: '99999' } },
      { label: 'invalid TIMEZONE', env: { DN_PASSWORD: 'test-strong-password-123', DATA_DIR: '/tmp/dn-bad-6', TIMEZONE: 'Mars/Olympus' } },
      { label: 'non-HTTPS DONATE_URL', env: { DN_PASSWORD: 'test-strong-password-123', DATA_DIR: '/tmp/dn-bad-7', DONATE_URL: 'http://example.org/donate' } }
    ];

    for (const bc of badConfigs) {
      const child = spawnSync(process.execPath, [SERVER_PATH], {
        env: { PATH: process.env.PATH, DN_ENV_FILE: '/nonexistent/env', ...bc.env },
        encoding: 'utf8',
        timeout: 5000
      });
      assert.notEqual(child.status, 0, `Server should have refused to start for: ${bc.label}`);
      assert.match(child.stderr, /refused to start/i, `Expected clear refusal message for: ${bc.label}`);
    }
  });

  console.log('\n=== Stage 1 Verification: Live Demo Server Auth, Loopback & CLI ===');

  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dn-stage1-'));
  const demoDir = path.join(tmpRoot, 'demo-data');
  const testPort = 18610 + Math.floor(Math.random() * 500);
  const testPassword = 'stage1-demo-password-999';
  const baseUrl = `http://127.0.0.1:${testPort}`;

  const serverProc = spawn(process.execPath, [SERVER_PATH, '--seed-demo'], {
    env: {
      PATH: process.env.PATH,
      DN_ENV_FILE: '/nonexistent/env',
      DN_PASSWORD: testPassword,
      DATA_DIR: demoDir,
      PORT: String(testPort),
      TIMEZONE: 'America/New_York',
      CURRENCY: 'USD',
      SYNC_INTERVAL: '0'
      // Notice BIND_ADDRESS is intentionally OMITTED to verify default loopback binding!
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let serverStdout = '';
  let serverStderr = '';
  serverProc.stdout.on('data', d => { serverStdout += d.toString(); });
  serverProc.stderr.on('data', d => { serverStderr += d.toString(); });

  try {
    await waitForServerHealth(baseUrl);

    await runTest('check(c-live): booted demo server listens on 127.0.0.1 loopback by default', async () => {
      assert.match(serverStdout, new RegExp(`http://127\\.0\\.0\\.1:${testPort}`), `Expected loopback listen log, got: ${serverStdout}`);
      assert.equal(serverStdout.includes(testPassword), false, 'Password must never appear in stdout');
      assert.equal(serverStderr.includes(testPassword), false, 'Password must never appear in stderr');
    });

    await runTest('check(b): unauthenticated requests to data endpoints and Link-token creation are rejected (401)', async () => {
      const protectedChecks = [
        ['GET', '/api/state'],
        ['GET', '/api/books'],
        ['GET', '/api/register'],
        ['GET', '/api/audit'],
        ['GET', '/api/snapshot'],
        ['GET', '/api/plaid/items'],
        ['POST', '/api/plaid/link-token'],
        ['POST', '/api/plaid/handoff'],
        ['POST', '/api/plaid/exchange'],
        ['POST', '/api/plaid/sync'],
        ['POST', '/api/books/edit'],
        ['POST', '/api/transactions/annotate']
      ];
      for (const [method, endpoint] of protectedChecks) {
        const res = await fetch(`${baseUrl}${endpoint}`, {
          method,
          headers: method === 'POST' ? { 'content-type': 'application/json' } : {},
          body: method === 'POST' ? '{}' : undefined
        });
        assert.equal(res.status, 401, `Expected 401 for unauthenticated ${method} ${endpoint}, got ${res.status}`);
      }

      // Data / secret files must never be served as static assets
      for (const badStatic of ['/../.env', '/.env', '/books.json', '/plaid-state.json', '/bank-facts.json', '/../server.mjs']) {
        const res = await fetch(`${baseUrl}${badStatic}`);
        assert.equal(res.status, 404, `Expected 404 for static path ${badStatic}, got ${res.status}`);
      }
    });

    await runTest('auth lifecycle: session cookies (HttpOnly/SameSite/Secure-on-HTTPS), CSRF protection, logout, and login throttling', async () => {
      // Simulate behind HTTPS reverse proxy to verify Secure cookie flag
      const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-proto': 'https' },
        body: JSON.stringify({ password: testPassword })
      });
      assert.equal(loginRes.status, 200);
      const setCookie = loginRes.headers.get('set-cookie') || '';
      assert.match(setCookie, /dn_session=/);
      assert.match(setCookie, /HttpOnly/i);
      assert.match(setCookie, /SameSite=Strict/i);
      assert.match(setCookie, /Secure/i);
      const { csrfToken } = await loginRes.json();
      assert.ok(csrfToken && csrfToken.length >= 16);

      const cookiePair = setCookie.split(';')[0];

      // Authenticated GET works
      const stateRes = await fetch(`${baseUrl}/api/state`, { headers: { cookie: cookiePair } });
      assert.equal(stateRes.status, 200);
      const st = await stateRes.json();
      assert.equal(st.source, 'demo-seed');
      assert.ok(st.formula && st.formula.formulaVersion === '2.0');

      // Mutation WITHOUT CSRF token is rejected (403)
      const noCsrf = await fetch(`${baseUrl}/api/books/edit`, {
        method: 'POST',
        headers: { cookie: cookiePair, 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'set_cushion', cushion: 250 })
      });
      assert.equal(noCsrf.status, 403);

      // Logout revokes session
      const outRes = await fetch(`${baseUrl}/api/auth/logout`, {
        method: 'POST',
        headers: { cookie: cookiePair, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
        body: '{}'
      });
      assert.equal(outRes.status, 200);

      const afterLogout = await fetch(`${baseUrl}/api/state`, { headers: { cookie: cookiePair } });
      assert.equal(afterLogout.status, 401);

      // Login throttling (use distinct forwarded IP so CLI tests aren't throttled)
      for (let i = 0; i < 5; i++) {
        const bad = await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.55' },
          body: JSON.stringify({ password: 'wrong-password' })
        });
        assert.equal(bad.status, 401);
      }
      const throttled = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.55' },
        body: JSON.stringify({ password: 'wrong-password' })
      });
      assert.equal(throttled.status, 429);
      assert.ok(throttled.headers.get('retry-after'), 'Expected Retry-After header on 429');
    });

    await runTest('authenticated CLI bookkeeping edits record agent actor + before/after audit log and separate annotations', async () => {
      const cliEnv = {
        PATH: process.env.PATH,
        DN_ENV_FILE: '/nonexistent/env',
        DN_PASSWORD: testPassword,
        DATA_DIR: demoDir,
        PORT: String(testPort),
        TIMEZONE: 'America/New_York',
        SYNC_INTERVAL: '0'
      };

      const editRes = spawnSync(
        process.execPath,
        [CLI_PATH, 'set-cushion', '250', '--actor', 'test-agent', '--actor-type', 'agent', '--note', 'Stage 1 test'],
        { env: cliEnv, encoding: 'utf8', timeout: 8000 }
      );
      assert.equal(editRes.status, 0, `CLI set-cushion failed: ${editRes.stderr}`);
      const editJson = JSON.parse(editRes.stdout);
      assert.equal(editJson.audit.actor, 'test-agent');
      assert.equal(editJson.audit.actorType, 'agent');
      assert.deepEqual(editJson.audit.before, { cushion: 200 });
      assert.deepEqual(editJson.audit.after, { cushion: 250 });

      const annRes = spawnSync(
        process.execPath,
        [CLI_PATH, 'annotate-tx', 'tx-demo-pend-1', '--category', 'Groceries', '--tx-note', 'Verified by agent', '--actor', 'test-agent'],
        { env: cliEnv, encoding: 'utf8', timeout: 8000 }
      );
      assert.equal(annRes.status, 0, `CLI annotate-tx failed: ${annRes.stderr}`);

      const snapRes = spawnSync(
        process.execPath,
        [CLI_PATH, 'snapshot', '--date', '2026-12-19', '--json'],
        { env: cliEnv, encoding: 'utf8', timeout: 8000 }
      );
      assert.equal(snapRes.status, 0, `CLI snapshot failed: ${snapRes.stderr}`);
      const snap = JSON.parse(snapRes.stdout);
      // Demo: $1500 available checking - ($600 rent + $120 power + $180 CC statement = $900 reserved; $80 fiber already posted!) - $250 cushion = $350 / 10 days = $35/day
      assert.equal(snap.formula.operands.spendableCashCents, 150000);
      assert.equal(snap.formula.operands.reservedCents, 90000);
      assert.equal(snap.formula.operands.cushionCents, 25000);
      assert.equal(snap.formula.days, 10);
      assert.equal(snap.formula.dailyCents, 3500);
    });
  } finally {
    serverProc.kill('SIGTERM');
    await new Promise(resolve => {
      serverProc.once('exit', resolve);
      setTimeout(resolve, 2000);
    });
  }

  console.log('\n=== Stage 1 Verification: Plaid Sync Lifecycle & Storage Integrity ===');

  await runTest('Plaid sync: pagination restart, added/modified/removed idempotency, annotation preservation, duplicate prevention, disconnect-first, no paid calls', async () => {
    const syncDir = path.join(tmpRoot, 'plaid-sync-test');
    const cfg = validateConfig({
      DN_PASSWORD: testPassword,
      DATA_DIR: syncDir,
      PLAID_ENV: 'sandbox',
      PLAID_CLIENT_ID: 'sandbox-client-1234',
      PLAID_SECRET: 'sandbox-secret-5678',
      SYNC_INTERVAL: '1h'
    }).config;

    const calledEndpoints = [];
    let syncAttempt = 0;
    let removeShouldFail = true;

    const mockFetch = async (url, init) => {
      const endpoint = new URL(url).pathname;
      const body = JSON.parse(init.body || '{}');
      calledEndpoints.push(endpoint);

      const reply = (status, obj) => ({
        ok: status >= 200 && status < 300,
        status,
        text: async () => JSON.stringify(obj)
      });

      if (endpoint === '/item/public_token/exchange') {
        return reply(200, { access_token: 'access-sandbox-mock-1', item_id: 'item-mock-1' });
      }
      if (endpoint === '/accounts/get') {
        return reply(200, {
          accounts: [
            {
              account_id: 'acct-mock-chk',
              name: 'Mock Checking',
              mask: '4444',
              type: 'depository',
              subtype: 'checking',
              balances: { available: 1000, current: 1050, limit: null }
            }
          ]
        });
      }
      if (endpoint === '/item/get') {
        return reply(200, {
          status: { transactions: { last_successful_update: '2026-05-01T09:00:00Z' } }
        });
      }
      if (endpoint === '/transactions/sync') {
        syncAttempt++;
        if (syncAttempt === 1) {
          // Page 1 returns has_more: true
          return reply(200, {
            accounts: [{
              account_id: 'acct-mock-chk', name: 'Mock Checking', mask: '4444',
              type: 'depository', subtype: 'checking', balances: { available: 1000, current: 1050, limit: null }
            }],
            added: [{ transaction_id: 'tx-1', account_id: 'acct-mock-chk', date: '2026-05-01', name: 'Corner Market', amount: 25, pending: false }],
            modified: [],
            removed: [],
            next_cursor: 'cur-page-1',
            has_more: true
          });
        }
        if (syncAttempt === 2) {
          // Page 2 triggers mutation during pagination -> MUST restart from saved cursor (null)!
          return reply(400, {
            error_type: 'TRANSACTIONS_ERROR',
            error_code: 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION',
            error_message: 'Pagination mutated; restart from previous cursor'
          });
        }
        if (syncAttempt === 3) {
          // Restarted from saved cursor (null)! Verify body.cursor is absent
          assert.equal(body.cursor, undefined, 'Must restart pagination from saved cursor (null)');
          return reply(200, {
            accounts: [{
              account_id: 'acct-mock-chk', name: 'Mock Checking', mask: '4444',
              type: 'depository', subtype: 'checking', balances: { available: 950, current: 950, limit: null }
            }],
            added: [
              { transaction_id: 'tx-1', account_id: 'acct-mock-chk', date: '2026-05-01', name: 'Corner Market', amount: 25, pending: false },
              { transaction_id: 'tx-2', account_id: 'acct-mock-chk', date: '2026-05-01', name: 'Example Utility', amount: 50, pending: false }
            ],
            modified: [],
            removed: [],
            next_cursor: 'cur-final-1',
            has_more: false
          });
        }
        // Subsequent incremental sync: modify tx-1, remove tx-2, replay tx-1 idempotently
        assert.equal(body.cursor, 'cur-final-1');
        return reply(200, {
          accounts: [],
          added: [],
          modified: [{ transaction_id: 'tx-1', account_id: 'acct-mock-chk', date: '2026-05-01', name: 'Corner Market Updated', amount: 27.5, pending: false }],
          removed: [{ transaction_id: 'tx-2' }],
          next_cursor: 'cur-final-2',
          has_more: false
        });
      }
      if (endpoint === '/item/remove') {
        if (removeShouldFail) {
          return reply(500, { error_type: 'API_ERROR', error_code: 'INTERNAL_SERVER_ERROR', error_message: 'Plaid transient failure' });
        }
        return reply(200, { request_id: 'req-rm-1' });
      }
      throw new Error(`Unexpected endpoint called: ${endpoint}`);
    };

    const mockClient = createPlaidClient(cfg, mockFetch);

    // 1. Connect item & run initial sync (with mutation-during-pagination restart!)
    const conn = await exchangePublicTokenAndConnect({
      config: cfg,
      plaidClient: mockClient,
      publicToken: 'public-sandbox-abc',
      institution: { institution_id: 'ins_1', name: 'First Example Bank' },
      accountsMeta: [{ mask: '4444', subtype: 'checking' }]
    });
    assert.equal(conn.itemId, 'item-mock-1');
    assert.equal(conn.sync.ok, true, `sync failed: ${JSON.stringify(conn.sync)}`);
    assert.equal(conn.sync.items[0].paginationRestarts, 1);

    let st = await readAllState(syncDir);
    assert.equal(st.plaidState.items['item-mock-1'].cursor, 'cur-final-1');
    assert.equal(st.bankFacts.transactions.length, 2);
    assert.equal(st.bankFacts.syncStatus.underlyingDataFreshnessAt, '2026-05-01T09:00:00Z');
    assert.notEqual(st.bankFacts.syncStatus.lastSuccessfulSyncAt, st.bankFacts.syncStatus.underlyingDataFreshnessAt);

    // 2. Duplicate-Item prevention rejects second connect for same institution + mask
    await assert.rejects(
      () => exchangePublicTokenAndConnect({
        config: cfg,
        plaidClient: mockClient,
        publicToken: 'public-sandbox-dup',
        institution: { institution_id: 'ins_1', name: 'First Example Bank' },
        accountsMeta: [{ mask: '4444', subtype: 'checking' }]
      }),
      DuplicateItemError
    );

    // 3. Add a user annotation; run incremental sync with modified + removed; verify annotation survives!
    await fs.writeFile(
      path.join(syncDir, 'annotations.json'),
      JSON.stringify({ schemaVersion: 2, accounts: {}, transactions: { 'tx-1': { note: 'Keep me!', category: 'Groceries' } } }),
      'utf8'
    );
    const inc = await syncAllItems({ config: cfg, plaidClient: mockClient });
    assert.equal(inc.ok, true);
    st = await readAllState(syncDir);
    assert.equal(st.plaidState.items['item-mock-1'].cursor, 'cur-final-2');
    assert.equal(st.bankFacts.transactions.length, 1);
    assert.equal(st.bankFacts.transactions[0].name, 'Corner Market Updated');
    assert.equal(st.annotations.transactions['tx-1'].note, 'Keep me!', 'Sync must never overwrite annotations.json');

    // 4. Verify paid endpoints were NEVER called
    assert.equal(calledEndpoints.includes('/accounts/balance/get'), false, 'Must NEVER call paid /accounts/balance/get');
    assert.equal(calledEndpoints.includes('/transactions/refresh'), false, 'Must NEVER call paid /transactions/refresh');

    // 5. Disconnect failure leaves local token intact; confirmed Plaid removal cleans local token
    await assert.rejects(() => disconnectPlaidItem({ config: cfg, plaidClient: mockClient, itemId: 'item-mock-1' }));
    st = await readAllState(syncDir);
    assert.ok(st.plaidState.items['item-mock-1'], 'Local token must NOT be deleted when Plaid /item/remove fails');

    removeShouldFail = false;
    const disc = await disconnectPlaidItem({ config: cfg, plaidClient: mockClient, itemId: 'item-mock-1' });
    assert.equal(disc.ok, true);
    assert.equal(disc.plaidApiVerified, true);
    st = await readAllState(syncDir);
    assert.equal(st.plaidState.items['item-mock-1'], undefined, 'Local token removed after Plaid API confirmation');
  });

  await fs.rm(tmpRoot, { recursive: true, force: true });

  console.log(`\n=== Stage 1 Summary: ${passed} passed, ${failed} failed ===`);
  if (failed > 0) process.exit(1);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
