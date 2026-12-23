#!/usr/bin/env node
/* The Daily Number — Addendum Verification Suite: Two-Tier Balance Freshness.
   Runs sequentially in the foreground with zero external dependencies.

   Verifies:
   1. BALANCE_REFRESH_ENABLED config validation (default false; rejects invalid values).
   2. With BALANCE_REFRESH_ENABLED unset/false: server boots, Refresh is disabled in
      UI metadata and returns clear not_enabled via API & CLI, sync works unchanged
      with zero /accounts/balance/get calls, and endpoint still requires auth + CSRF.
   3. With BALANCE_REFRESH_ENABLED=true against a stubbed local Plaid HTTP server:
      - Exactly ONE POST /accounts/balance/get call per user action (UI/API and CLI),
        plus 409 concurrency guard against duplicate in-flight clicks.
      - Updates stored balances atomically through withDataLock + atomicWriteJson,
        stamps them real-time, preserves annotations/books, records audit entry,
        and recomputes formula.
      - Subsequent ordinary sync makes ZERO /accounts/balance/get calls and honestly
        returns displayed freshness to cached (never presenting cached data as real-time).
      - When Plaid returns INVALID_PRODUCT (Balance not enabled on Plaid account),
        degrades gracefully to cached-only with NO retries, without breaking sync.
   4. Static check proving /accounts/balance/get never appears in sync.mjs or sync timer. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { validateConfig } from '../app/config.mjs';
import { createPlaidClient } from '../app/plaid.mjs';
import { createDailyNumberServer } from '../app/server.mjs';
import { exchangePublicTokenAndConnect } from '../app/sync.mjs';
import { readAllState, readAudit, atomicWriteJson, dataPaths } from '../app/storage.mjs';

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

function createStubPlaidServer() {
  const calls = [];
  let balanceMode = 'ok'; // 'ok' | 'not_enabled'
  let balanceDelayMs = 0;
  let nextRealtimeBalances = { available: 1250, current: 1300 };
  let cachedBalances = { available: 1000, current: 1050 };

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    const urlPath = new URL(req.url, 'http://127.0.0.1').pathname;
    calls.push({ path: urlPath, at: Date.now(), accessTokenPresent: Boolean(body.access_token) });

    const reply = (status, obj) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };

    if (urlPath === '/item/public_token/exchange') {
      return reply(200, { access_token: 'access-sandbox-stub-1', item_id: 'item-stub-1' });
    }
    if (urlPath === '/accounts/get') {
      return reply(200, {
        accounts: [
          {
            account_id: 'acct-stub-chk',
            name: 'Stub Checking',
            mask: '2001',
            type: 'depository',
            subtype: 'checking',
            balances: { available: cachedBalances.available, current: cachedBalances.current, limit: null }
          }
        ]
      });
    }
    if (urlPath === '/item/get') {
      return reply(200, {
        status: { transactions: { last_successful_update: '2026-12-19T06:00:00Z' } }
      });
    }
    if (urlPath === '/transactions/sync') {
      return reply(200, {
        accounts: [
          {
            account_id: 'acct-stub-chk',
            name: 'Stub Checking',
            mask: '2001',
            type: 'depository',
            subtype: 'checking',
            balances: { available: cachedBalances.available, current: cachedBalances.current, limit: null }
          }
        ],
        added: [
          {
            transaction_id: 'tx-stub-1',
            account_id: 'acct-stub-chk',
            date: '2026-12-18',
            name: 'Example Grocer',
            amount: 45,
            pending: false
          }
        ],
        modified: [],
        removed: [],
        next_cursor: 'cur-stub-1',
        has_more: false
      });
    }
    if (urlPath === '/accounts/balance/get') {
      if (balanceDelayMs > 0) {
        await new Promise(r => setTimeout(r, balanceDelayMs));
      }
      if (balanceMode === 'not_enabled') {
        return reply(400, {
          error_type: 'INVALID_REQUEST',
          error_code: 'INVALID_PRODUCT',
          error_message: 'client is not authorized to access the following products: ["balance"]',
          display_message: null,
          request_id: 'req-bal-unavail-1'
        });
      }
      return reply(200, {
        accounts: [
          {
            account_id: 'acct-stub-chk',
            name: 'Stub Checking',
            mask: '2001',
            type: 'depository',
            subtype: 'checking',
            balances: { available: nextRealtimeBalances.available, current: nextRealtimeBalances.current, limit: null }
          }
        ],
        request_id: 'req-bal-ok-1'
      });
    }
    return reply(404, { error_message: `Unexpected stub path: ${urlPath}` });
  });

  return {
    server,
    calls,
    count(endpoint) {
      return calls.filter(c => c.path === endpoint).length;
    },
    setBalanceMode(m) { balanceMode = m; },
    setBalanceDelayMs(ms) { balanceDelayMs = ms; },
    setNextRealtimeBalances(b) { nextRealtimeBalances = b; },
    setCachedBalances(b) { cachedBalances = b; }
  };
}

async function main() {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'dn-freshness-'));
  const testPassword = 'freshness-test-password-888';

  console.log('=== Addendum Verification: Config Validation ===');

  await runTest('BALANCE_REFRESH_ENABLED defaults to false and validates strict booleans', async () => {
    const base = { DN_PASSWORD: testPassword, DATA_DIR: path.join(tmpRoot, 'cfg') };
    const rDefault = validateConfig(base);
    assert.equal(rDefault.ok, true);
    assert.equal(rDefault.config.balanceRefreshEnabled, false);

    const rFalse = validateConfig({ ...base, BALANCE_REFRESH_ENABLED: 'false' });
    assert.equal(rFalse.ok, true);
    assert.equal(rFalse.config.balanceRefreshEnabled, false);

    const rTrue = validateConfig({ ...base, BALANCE_REFRESH_ENABLED: 'true' });
    assert.equal(rTrue.ok, true);
    assert.equal(rTrue.config.balanceRefreshEnabled, true);

    const rBad = validateConfig({ ...base, BALANCE_REFRESH_ENABLED: 'sometimes' });
    assert.equal(rBad.ok, false);
    assert.ok(rBad.errors.some(e => /BALANCE_REFRESH_ENABLED/.test(e)));
  });

  const stub = createStubPlaidServer();
  const stubAddr = await listenServer(stub.server);

  try {
    console.log('\n=== Addendum Verification: BALANCE_REFRESH_ENABLED=false (Cached-Only Default) ===');

    await runTest('Disabled mode: boots cleanly, auth enforced, API & CLI return clear not_enabled, sync works with 0 balance calls', async () => {
      const dataDir = path.join(tmpRoot, 'disabled-data');
      const cfg = validateConfig({
        DN_PASSWORD: testPassword,
        DATA_DIR: dataDir,
        PLAID_ENV: 'sandbox',
        PLAID_CLIENT_ID: 'stub-client-id-123',
        PLAID_SECRET: 'stub-secret-456',
        TIMEZONE: 'America/New_York',
        SYNC_INTERVAL: '0'
        // BALANCE_REFRESH_ENABLED intentionally omitted (default false)
      }).config;
      assert.equal(cfg.balanceRefreshEnabled, false);

      const plaidFactory = c => createPlaidClient(c, globalThis.fetch, { baseUrl: stubAddr.url });
      await exchangePublicTokenAndConnect({
        config: cfg,
        plaidClient: plaidFactory(cfg),
        publicToken: 'public-sandbox-stub',
        institution: { institution_id: 'ins_stub', name: 'First Example Bank' },
        accountsMeta: [{ mask: '2001', subtype: 'checking' }]
      });

      const appServer = createDailyNumberServer(cfg, {
        plaidClientFactory: plaidFactory,
        disableBackgroundSync: true
      });
      const appAddr = await listenServer(appServer);

      try {
        // Unauthenticated refresh rejected (401)
        const unauth = await fetch(`${appAddr.url}/api/plaid/balance-refresh`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}'
        });
        assert.equal(unauth.status, 401);

        // /api/auth/status reports balanceRefreshEnabled: false
        const statusBefore = await (await fetch(`${appAddr.url}/api/auth/status`)).json();
        assert.equal(statusBefore.balanceRefreshEnabled, false);

        const { cookie, csrfToken } = await loginToServer(appAddr.url, testPassword);

        // Authenticated WITHOUT CSRF rejected (403)
        const noCsrf = await fetch(`${appAddr.url}/api/plaid/balance-refresh`, {
          method: 'POST',
          headers: { cookie, 'content-type': 'application/json' },
          body: '{}'
        });
        assert.equal(noCsrf.status, 403);

        // /api/state reports disabled + cached freshness
        const st = await (await fetch(`${appAddr.url}/api/state`, { headers: { cookie } })).json();
        assert.equal(st.config.balanceRefreshEnabled, false);
        assert.equal(st.balanceFreshness.source, 'cached');

        // UI bundle serves disabled Refresh button & explanation for BALANCE_REFRESH_ENABLED=false
        const appJs = await (await fetch(`${appAddr.url}/app.js`)).text();
        assert.match(appJs, /BALANCE_REFRESH_ENABLED=false/);
        assert.match(appJs, /Refresh now \(real-time\)/);

        // Authenticated API refresh returns clear not_enabled and issues 0 /accounts/balance/get calls
        const apiRes = await fetch(`${appAddr.url}/api/plaid/balance-refresh`, {
          method: 'POST',
          headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
          body: '{}'
        });
        assert.equal(apiRes.status, 200);
        const apiJson = await apiRes.json();
        assert.equal(apiJson.ok, false);
        assert.equal(apiJson.status, 'not_enabled');
        assert.equal(apiJson.code, 'BALANCE_REFRESH_NOT_ENABLED');
        assert.equal(apiJson.degradedToCachedOnly, true);
        assert.equal(stub.count('/accounts/balance/get'), 0, 'Must issue 0 /accounts/balance/get calls when disabled');

        // Authenticated CLI refresh returns clear not_enabled (exit 0, nothing breaks)
        const cliEnv = {
          PATH: process.env.PATH,
          DN_ENV_FILE: '/nonexistent/env',
          DN_PASSWORD: testPassword,
          DATA_DIR: dataDir,
          PORT: String(appAddr.port),
          PLAID_ENV: 'sandbox',
          PLAID_CLIENT_ID: 'stub-client-id-123',
          PLAID_SECRET: 'stub-secret-456',
          TIMEZONE: 'America/New_York',
          SYNC_INTERVAL: '0'
        };
        const cliJsonRes = await runCli(['plaid', 'refresh-balance', '--json'], cliEnv);
        assert.equal(cliJsonRes.status, 0, `CLI exited non-zero: ${cliJsonRes.stderr}`);
        const parsedCli = JSON.parse(cliJsonRes.stdout);
        assert.equal(parsedCli.ok, false);
        assert.equal(parsedCli.status, 'not_enabled');
        assert.equal(parsedCli.code, 'BALANCE_REFRESH_NOT_ENABLED');
        assert.equal(stub.count('/accounts/balance/get'), 0);

        const cliTextRes = await runCli(['plaid', 'refresh-balance'], cliEnv);
        assert.equal(cliTextRes.status, 0, `CLI plain-text exited non-zero: ${cliTextRes.stderr}`);
        assert.match(cliTextRes.stdout, /Not enabled/i);
        assert.equal(stub.count('/accounts/balance/get'), 0);

        // Ordinary sync still works exactly as before with 0 /accounts/balance/get calls
        const syncRes = await fetch(`${appAddr.url}/api/plaid/sync`, {
          method: 'POST',
          headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
          body: '{}'
        });
        assert.equal(syncRes.status, 200);
        const syncJson = await syncRes.json();
        assert.equal(syncJson.ok, true);
        assert.equal(stub.count('/accounts/balance/get'), 0);
      } finally {
        await closeServer(appServer);
      }
    });

    console.log('\n=== Addendum Verification: BALANCE_REFRESH_ENABLED=true (Stubbed Plaid) ===');

    await runTest('Enabled mode: exactly ONE /accounts/balance/get per user action, atomic update, real-time stamp, concurrency guard, cached revert on sync, graceful degradation on INVALID_PRODUCT', async () => {
      const dataDir = path.join(tmpRoot, 'enabled-data');
      const cfg = validateConfig({
        DN_PASSWORD: testPassword,
        DATA_DIR: dataDir,
        PLAID_ENV: 'sandbox',
        PLAID_CLIENT_ID: 'stub-client-id-123',
        PLAID_SECRET: 'stub-secret-456',
        TIMEZONE: 'America/New_York',
        SYNC_INTERVAL: '0',
        BALANCE_REFRESH_ENABLED: 'true'
      }).config;
      assert.equal(cfg.balanceRefreshEnabled, true);

      const plaidFactory = c => createPlaidClient(c, globalThis.fetch, { baseUrl: stubAddr.url });

      // Seed books + annotation + connected item
      await exchangePublicTokenAndConnect({
        config: cfg,
        plaidClient: plaidFactory(cfg),
        publicToken: 'public-sandbox-stub-2',
        institution: { institution_id: 'ins_stub', name: 'First Example Bank' },
        accountsMeta: [{ mask: '2001', subtype: 'checking' }]
      });
      const p = dataPaths(dataDir);
      await atomicWriteJson(p.books, {
        schemaVersion: 2,
        cushion: 100,
        payday: { nextDate: '2026-12-29', cadence: 'biweekly' },
        promises: [],
        debts: [],
        goals: [],
        income: [],
        updatedAt: '2026-12-19T00:00:00Z'
      });
      await atomicWriteJson(p.annotations, {
        schemaVersion: 2,
        accounts: { 'acct-stub-chk': { nickname: 'Main Checking' } },
        transactions: { 'tx-stub-1': { note: 'Keep across balance refresh!' } }
      });

      const appServer = createDailyNumberServer(cfg, {
        plaidClientFactory: plaidFactory,
        disableBackgroundSync: true
      });
      const appAddr = await listenServer(appServer);

      try {
        const { cookie, csrfToken } = await loginToServer(appAddr.url, testPassword);

        // Before manual refresh: cached, 0 /accounts/balance/get calls
        assert.equal(stub.count('/accounts/balance/get'), 0);
        let st = await (await fetch(`${appAddr.url}/api/state`, { headers: { cookie } })).json();
        assert.equal(st.balanceFreshness.source, 'cached');
        assert.equal(st.accounts[0].balanceSource, 'cached');
        assert.equal(st.formula.operands.spendableCashCents, 100000);

        // 1. User-triggered API refresh with simulated bank latency + concurrent double-click test
        stub.setBalanceMode('ok');
        stub.setBalanceDelayMs(150);
        stub.setNextRealtimeBalances({ available: 1250, current: 1300 });

        const [r1, r2] = await Promise.all([
          fetch(`${appAddr.url}/api/plaid/balance-refresh`, {
            method: 'POST',
            headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
            body: JSON.stringify({ actor: 'owner', actorType: 'human' })
          }),
          new Promise(r => setTimeout(r, 30)).then(() =>
            fetch(`${appAddr.url}/api/plaid/balance-refresh`, {
              method: 'POST',
              headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
              body: JSON.stringify({ actor: 'owner', actorType: 'human' })
            })
          )
        ]);

        assert.equal(r1.status, 200);
        assert.equal(r2.status, 409, 'Concurrent refresh click must be blocked with 409');
        assert.equal(stub.count('/accounts/balance/get'), 1, 'Must issue EXACTLY ONE /accounts/balance/get call');

        const j1 = await r1.json();
        assert.equal(j1.ok, true);
        assert.equal(j1.status, 'refreshed');
        assert.equal(j1.balanceSource, 'realtime');
        assert.equal(j1.balanceFreshness.source, 'realtime');
        assert.equal(j1.formula.operands.spendableCashCents, 125000);

        // Verify disk state updated atomically, stamped real-time, annotations & books untouched
        let disk = await readAllState(dataDir);
        assert.equal(disk.bankFacts.accounts[0].balances.available, 1250);
        assert.equal(disk.bankFacts.accounts[0].balances.current, 1300);
        assert.equal(disk.bankFacts.accounts[0].balanceSource, 'realtime');
        assert.equal(disk.bankFacts.syncStatus.balanceFreshness.source, 'realtime');
        assert.ok(disk.bankFacts.syncStatus.balanceFreshness.lastRealtimeRefreshAt);
        assert.equal(disk.annotations.transactions['tx-stub-1'].note, 'Keep across balance refresh!');
        assert.equal(disk.annotations.accounts['acct-stub-chk'].nickname, 'Main Checking');
        assert.equal(disk.books.cushion, 100);

        // Audit log recorded the real-time balance refresh
        let audit = await readAudit(dataDir, 10);
        assert.ok(audit.some(a => a.action === 'plaid_balance_refresh' && a.actorType === 'human'));

        // 2. User-triggered CLI refresh (agent actor) issues exactly ONE more /accounts/balance/get call
        stub.setBalanceDelayMs(0);
        stub.setNextRealtimeBalances({ available: 1400, current: 1400 });
        const cliEnv = {
          PATH: process.env.PATH,
          DN_ENV_FILE: '/nonexistent/env',
          DN_PASSWORD: testPassword,
          DATA_DIR: dataDir,
          PORT: String(appAddr.port),
          PLAID_ENV: 'sandbox',
          PLAID_CLIENT_ID: 'stub-client-id-123',
          PLAID_SECRET: 'stub-secret-456',
          TIMEZONE: 'America/New_York',
          SYNC_INTERVAL: '0',
          BALANCE_REFRESH_ENABLED: 'true'
        };
        const cliRes = await runCli(
          ['plaid', 'refresh-balance', '--actor', 'check-agent', '--actor-type', 'agent', '--json'],
          cliEnv
        );
        assert.equal(cliRes.status, 0, `CLI refresh-balance failed: ${cliRes.stderr}`);
        const cliJson = JSON.parse(cliRes.stdout);
        assert.equal(cliJson.ok, true);
        assert.equal(cliJson.balanceSource, 'realtime');
        assert.equal(cliJson.formula.operands.spendableCashCents, 140000);
        assert.equal(stub.count('/accounts/balance/get'), 2, 'Exactly 2 total /accounts/balance/get calls for 2 user actions');

        audit = await readAudit(dataDir, 10);
        assert.ok(audit.some(a => a.action === 'plaid_balance_refresh' && a.actor === 'check-agent' && a.actorType === 'agent'));

        // 3. Ordinary sync afterwards: ZERO /accounts/balance/get calls, honestly reverts displayed balances to cached!
        stub.setCachedBalances({ available: 1100, current: 1150 });
        const syncAfter = await fetch(`${appAddr.url}/api/plaid/sync`, {
          method: 'POST',
          headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
          body: '{}'
        });
        assert.equal(syncAfter.status, 200);
        assert.equal(stub.count('/accounts/balance/get'), 2, 'Ordinary sync MUST NOT call /accounts/balance/get');

        st = await (await fetch(`${appAddr.url}/api/state`, { headers: { cookie } })).json();
        assert.equal(st.balanceFreshness.source, 'cached', 'After ordinary sync, freshness MUST say cached (never present cached as real-time)');
        assert.equal(st.accounts[0].balanceSource, 'cached');
        assert.ok(st.balanceFreshness.lastRealtimeRefreshAt, 'Historical lastRealtimeRefreshAt preserved');
        assert.equal(st.formula.operands.spendableCashCents, 110000);

        // 4. Graceful degradation when Plaid account does NOT have Balance product enabled (INVALID_PRODUCT)
        stub.setBalanceMode('not_enabled');
        const degradeRes = await runCli(['plaid', 'refresh-balance', '--json'], cliEnv);
        assert.equal(degradeRes.status, 0, `Graceful degradation CLI should exit 0: ${degradeRes.stderr}`);
        const degradeJson = JSON.parse(degradeRes.stdout);
        assert.equal(degradeJson.ok, false);
        assert.equal(degradeJson.status, 'not_enabled');
        assert.equal(degradeJson.code, 'PLAID_BALANCE_PRODUCT_NOT_ENABLED');
        assert.equal(degradeJson.degradedToCachedOnly, true);
        assert.equal(degradeJson.balanceProductAvailable, false);
        assert.equal(stub.count('/accounts/balance/get'), 3, 'Must issue exactly 1 call and NEVER retry on INVALID_PRODUCT');

        // Verify Item sync status is NOT broken, cached balances intact, productAvailable=false persisted
        disk = await readAllState(dataDir);
        assert.equal(disk.plaidState.items['item-stub-1'].status, 'connected', 'Transactions sync status must remain connected');
        assert.equal(disk.bankFacts.syncStatus.balanceFreshness.productAvailable, false);
        assert.equal(disk.bankFacts.accounts[0].balances.available, 1100);

        // Ordinary sync still succeeds cleanly after graceful degradation
        const syncAfterDegrade = await fetch(`${appAddr.url}/api/plaid/sync`, {
          method: 'POST',
          headers: { cookie, 'x-csrf-token': csrfToken, 'content-type': 'application/json' },
          body: '{}'
        });
        assert.equal(syncAfterDegrade.status, 200);
        assert.equal(stub.count('/accounts/balance/get'), 3);
      } finally {
        await closeServer(appServer);
      }
    });

    console.log('\n=== Addendum Verification: Static Sync-Path Separation Proof ===');

    await runTest('sync.mjs and server.mjs background timer never reference /accounts/balance/get or getBalancesRealtime', async () => {
      const syncSrc = await fs.readFile(path.join(KIT_ROOT, 'app', 'sync.mjs'), 'utf8');
      assert.equal(syncSrc.includes('/accounts/balance/get'), false, 'sync.mjs must never contain /accounts/balance/get');
      assert.equal(syncSrc.includes('getBalancesRealtime'), false, 'sync.mjs must never call getBalancesRealtime');
      assert.equal(syncSrc.includes('refreshBalancesRealtime'), false, 'sync.mjs must never call refreshBalancesRealtime');

      const serverSrc = await fs.readFile(path.join(KIT_ROOT, 'app', 'server.mjs'), 'utf8');
      assert.equal(serverSrc.includes('/accounts/balance/get'), false, 'server.mjs should only call refreshBalancesRealtime via the on-demand route');
      const timerIdx = serverSrc.indexOf('let syncTimer = null;');
      assert.ok(timerIdx > 0);
      const timerSection = serverSrc.slice(timerIdx);
      assert.equal(timerSection.includes('refreshBalancesRealtime'), false, 'syncTimer must never invoke refreshBalancesRealtime');
      assert.equal(timerSection.includes('getBalancesRealtime'), false, 'syncTimer must never invoke getBalancesRealtime');
    });
  } finally {
    await closeServer(stub.server);
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }

  console.log(`\n=== Freshness Addendum Summary: ${passed} passed, ${failed} failed ===`);
  if (failed > 0) process.exit(1);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
