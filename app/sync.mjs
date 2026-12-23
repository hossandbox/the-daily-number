#!/usr/bin/env node
/* The Daily Number — Plaid sync runner & Item lifecycle manager.
   Zero dependencies.

   - Uses direct Plaid HTTPS API (/transactions/sync polling only; no webhooks).
   - Sync path NEVER calls paid per-request balance or refresh endpoints.
     (Optional on-demand real-time balance refresh lives exclusively in
     balance-refresh.mjs and is never invoked by sync or any timer.)
   - Restarts pagination from last saved cursor on
     TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION.
   - Persists cursor and bank-facts.json together under the data lock so retries
     never double-apply or lose updates.
   - Separates lastSuccessfulSyncAt from underlyingDataFreshnessAt and stamps
     synced account balances honestly as cached (never real-time).
   - Never touches annotations.json or user-edited fields in books.json.
   - Disconnect removes each Item via Plaid /item/remove FIRST, verifies, then
     cleans local token/cursor state. */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDefaultEnv, validateConfig, redactText } from './config.mjs';
import { createPlaidClient, PlaidApiError } from './plaid.mjs';
import {
  withDataLock,
  readAllState,
  atomicWriteJson,
  appendAudit,
  defaultBankFacts,
  defaultPlaidState,
  computeOverallBalanceFreshness
} from './storage.mjs';

const MAX_PAGINATION_RESTARTS = 3;

export class DuplicateItemError extends Error {
  constructor(message, existingItem) {
    super(message);
    this.name = 'DuplicateItemError';
    this.code = 'DUPLICATE_ITEM';
    this.existingItem = existingItem;
  }
}

export function mapPlaidErrorToItemStatus(errorCode) {
  switch (errorCode) {
    case 'ITEM_LOGIN_REQUIRED':
    case 'PENDING_EXPIRATION':
      return 'login_required';
    case 'USER_PERMISSION_REVOKED':
    case 'ACCESS_NOT_GRANTED':
      return 'revoked';
    case 'INVALID_ACCESS_TOKEN':
    case 'ITEM_NOT_FOUND':
      return 'disconnected';
    default:
      return 'error';
  }
}

function normalizePlaidCategory(tx) {
  const pfc = tx.personal_finance_category || {};
  const primary = String(pfc.primary || '').replace(/_/g, ' ').trim();
  const detailed = String(pfc.detailed || '').replace(/_/g, ' ').trim();
  if (!primary) return { category: 'Uncategorized', subcategory: '' };
  const title = s => s.toLowerCase().replace(/\b\w/g, c => c.toUpperCase());
  return {
    category: title(primary),
    subcategory: detailed ? title(detailed.replace(new RegExp(`^${pfc.primary}_?`, 'i'), '')) : ''
  };
}

export function normalizePlaidAccount(plaidAcct, item, freshness = {}) {
  const bal = plaidAcct.balances || {};
  const source = freshness.source === 'realtime' ? 'realtime' : 'cached';
  const updatedAt = freshness.updatedAt || new Date().toISOString();
  const balanceFreshness = {
    source,
    updatedAt,
    ...(freshness.syncedAt ? { syncedAt: freshness.syncedAt } : {})
  };
  return {
    id: plaidAcct.account_id,
    itemId: item.itemId,
    institutionId: item.institutionId || null,
    institution: item.institutionName || 'Connected Institution',
    name: plaidAcct.name || plaidAcct.official_name || 'Account',
    officialName: plaidAcct.official_name || null,
    mask: plaidAcct.mask || '',
    type: String(plaidAcct.type || '').toLowerCase(),
    subtype: String(plaidAcct.subtype || '').toLowerCase(),
    balances: {
      // Preserve null honestly: NEVER copy current into available!
      available: bal.available !== undefined && bal.available !== null ? Number(bal.available) : null,
      current: bal.current !== undefined && bal.current !== null ? Number(bal.current) : null,
      limit: bal.limit !== undefined && bal.limit !== null ? Number(bal.limit) : null
    },
    isoCurrencyCode: bal.iso_currency_code || null,
    balanceSource: source,
    balancesUpdatedAt: updatedAt,
    balanceFreshness
  };
}

export function normalizePlaidTransaction(plaidTx, itemId) {
  // Plaid sign convention: positive amount = outflow (money leaving account),
  // negative amount = inflow (deposit/credit).
  const rawAmt = Number(plaidTx.amount || 0);
  const direction = rawAmt >= 0 ? 'out' : 'in';
  const cat = normalizePlaidCategory(plaidTx);
  return {
    id: plaidTx.transaction_id,
    itemId,
    accountId: plaidTx.account_id,
    date: plaidTx.date || plaidTx.authorized_date || null,
    authorizedDate: plaidTx.authorized_date || null,
    name: (plaidTx.merchant_name || plaidTx.name || '').trim(),
    rawName: (plaidTx.name || '').trim(),
    merchantName: (plaidTx.merchant_name || '').trim() || null,
    amount: Math.round(Math.abs(rawAmt) * 100) / 100,
    direction,
    pending: Boolean(plaidTx.pending),
    pendingTransactionId: plaidTx.pending_transaction_id || null,
    category: cat.category,
    subcategory: cat.subcategory
  };
}

export function findDuplicateItem(plaidState, { institutionId, accounts = [] }) {
  if (!institutionId) return null;
  const items = Object.values((plaidState && plaidState.items) || {});
  const incomingMasks = new Set(
    accounts.map(a => `${a.mask || ''}:${String(a.subtype || '').toLowerCase()}`).filter(k => !k.startsWith(':'))
  );

  for (const existing of items) {
    if (existing.status === 'disconnected') continue;
    if (existing.institutionId !== institutionId) continue;
    const existingMasks = new Set(existing.accountMasks || []);
    if (incomingMasks.size === 0 || existingMasks.size === 0) {
      return existing;
    }
    for (const m of incomingMasks) {
      if (existingMasks.has(m)) return existing;
    }
  }
  return null;
}

export async function exchangePublicTokenAndConnect({
  config,
  plaidClient,
  publicToken,
  institution = {},
  accountsMeta = [],
  allowDuplicate = false,
  actor = 'human',
  actorType = 'human'
}) {
  const client = plaidClient || createPlaidClient(config);
  const instId = institution.institution_id || null;
  const instName = institution.name || 'Connected Institution';

  // 1. Pre-exchange duplicate check (avoids wasting Plaid Trial Item allowance)
  const preState = await readAllState(config.dataDir);
  if (!allowDuplicate) {
    const dup = findDuplicateItem(preState.plaidState, { institutionId: instId, accounts: accountsMeta });
    if (dup) {
      throw new DuplicateItemError(
        `Institution "${instName}" is already connected (Item ${dup.itemId}). Use Link update mode to reconnect instead of creating a duplicate Item.`,
        dup
      );
    }
  }

  // 2. Exchange public_token -> access_token + item_id
  const exchanged = await client.exchangePublicToken(publicToken);
  const accessToken = exchanged.access_token;
  const itemId = exchanged.item_id;

  // 3. Fetch cached accounts to record masks/subtypes and verify no post-exchange duplicate
  let acctResp = { accounts: [] };
  try {
    acctResp = await client.getAccounts(accessToken);
  } catch {
    // Non-fatal here; sync will retry
  }

  const fetchedAccounts = acctResp.accounts || [];
  const accountMasks = fetchedAccounts
    .map(a => `${a.mask || ''}:${String(a.subtype || '').toLowerCase()}`)
    .filter(k => !k.startsWith(':'));

  if (!allowDuplicate) {
    const checkState = await readAllState(config.dataDir);
    const dup = findDuplicateItem(checkState.plaidState, {
      institutionId: instId,
      accounts: fetchedAccounts
    });
    if (dup && dup.itemId !== itemId) {
      // Remove the newly created duplicate Item immediately via Plaid
      await client.removeItem(accessToken).catch(() => {});
      throw new DuplicateItemError(
        `Duplicate connection detected for "${instName}" (existing Item ${dup.itemId}). Removed duplicate before saving; use Link update mode to reconnect.`,
        dup
      );
    }
  }

  // 4. Persist durable Item token in plaid-state.json (mode 0600)
  const nowIso = new Date().toISOString();
  const itemRecord = {
    itemId,
    institutionId: instId,
    institutionName: instName,
    accessToken,
    cursor: null,
    status: 'connected',
    errorCode: null,
    errorMessage: null,
    accountMasks,
    createdAt: nowIso,
    lastSyncAt: null,
    lastDataFreshnessAt: null
  };

  await withDataLock(config.dataDir, async paths => {
    const state = await readAllState(config.dataDir);
    const plaidState = state.plaidState || defaultPlaidState();
    plaidState.items[itemId] = itemRecord;
    await atomicWriteJson(paths.plaidState, plaidState, 0o600);
    await appendAudit(config.dataDir, {
      actor,
      actorType,
      action: 'plaid_item_connected',
      entityType: 'plaid_item',
      entityId: itemId,
      before: null,
      after: { itemId, institutionId: instId, institutionName: instName, accounts: fetchedAccounts.length },
      note: 'Connected Plaid Item via human handoff'
    });
  });

  // 5. Run initial sync immediately
  const syncResult = await syncAllItems({ config, plaidClient: client, onlyItemId: itemId });
  return {
    itemId,
    institutionName: instName,
    accountsCount: fetchedAccounts.length,
    sync: syncResult
  };
}

export async function markItemReconnected({ config, plaidClient, itemId, actor = 'human', actorType = 'human' }) {
  const client = plaidClient || createPlaidClient(config);
  await withDataLock(config.dataDir, async paths => {
    const state = await readAllState(config.dataDir);
    const item = state.plaidState.items && state.plaidState.items[itemId];
    if (!item) throw new Error(`Unknown Plaid Item: ${itemId}`);
    const before = { status: item.status, errorCode: item.errorCode };
    item.status = 'connected';
    item.errorCode = null;
    item.errorMessage = null;
    await atomicWriteJson(paths.plaidState, state.plaidState, 0o600);
    await appendAudit(config.dataDir, {
      actor,
      actorType,
      action: 'plaid_item_reconnected',
      entityType: 'plaid_item',
      entityId: itemId,
      before,
      after: { status: 'connected', errorCode: null },
      note: 'Reconnected existing Plaid Item via Link update mode'
    });
  });
  return syncAllItems({ config, plaidClient: client, onlyItemId: itemId });
}

async function fetchItemSyncPages(client, item) {
  let restarts = 0;
  const startCursor = item.cursor || null;

  while (true) {
    let pageCursor = startCursor;
    let hasMore = true;
    const added = [];
    const modified = [];
    const removed = [];
    let latestAccounts = [];
    let nextCursor = startCursor;
    let updateStatus = null;

    try {
      while (hasMore) {
        const resp = await client.transactionsSync(item.accessToken, pageCursor, 250);
        if (Array.isArray(resp.added)) added.push(...resp.added);
        if (Array.isArray(resp.modified)) modified.push(...resp.modified);
        if (Array.isArray(resp.removed)) removed.push(...resp.removed);
        if (Array.isArray(resp.accounts) && resp.accounts.length > 0) {
          latestAccounts = resp.accounts;
        }
        nextCursor = resp.next_cursor || pageCursor;
        pageCursor = nextCursor;
        hasMore = Boolean(resp.has_more);
        if (resp.transactions_update_status) updateStatus = resp.transactions_update_status;
      }
      return { added, modified, removed, latestAccounts, nextCursor, updateStatus, restarts };
    } catch (err) {
      if (err instanceof PlaidApiError && err.errorCode === 'TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION') {
        restarts++;
        if (restarts > MAX_PAGINATION_RESTARTS) {
          throw err;
        }
        // Per Plaid contract: discard staged pages and restart from the saved cursor
        continue;
      }
      throw err;
    }
  }
}

export async function syncAllItems({ config, plaidClient = null, onlyItemId = null } = {}) {
  if (!config.plaidConfigured) {
    return { ok: false, skipped: true, reason: 'plaid_not_configured', items: [] };
  }
  const client = plaidClient || createPlaidClient(config);

  // Snapshot items to sync
  const initialState = await readAllState(config.dataDir);
  const allItems = Object.values((initialState.plaidState && initialState.plaidState.items) || {});
  const targets = onlyItemId
    ? allItems.filter(i => i.itemId === onlyItemId)
    : allItems.filter(i => i.status !== 'disconnected');

  if (targets.length === 0) {
    return { ok: true, syncedItems: 0, items: [], message: 'No connected Plaid Items to sync.' };
  }

  const results = [];
  const attemptIso = new Date().toISOString();

  for (const target of targets) {
    const itemId = target.itemId;
    try {
      const pageData = await fetchItemSyncPages(client, target);

      // Refresh cached accounts via /accounts/get ONLY if /transactions/sync omitted accounts
      // (sync NEVER calls paid per-request balance or refresh endpoints)
      let rawAccounts = pageData.latestAccounts;
      if (!rawAccounts || rawAccounts.length === 0) {
        const acctResp = await client.getAccounts(target.accessToken);
        rawAccounts = acctResp.accounts || [];
      }

      // Query /item/get for true underlying bank data freshness timestamp
      let underlyingFreshnessAt = target.lastDataFreshnessAt || null;
      try {
        const itemResp = await client.getItem(target.accessToken);
        const txStatus = itemResp && itemResp.status && itemResp.status.transactions;
        if (txStatus && txStatus.last_successful_update) {
          underlyingFreshnessAt = txStatus.last_successful_update;
        }
      } catch {
        // Keep previous freshness or derive from latest transaction date below
      }

      const syncSuccessIso = new Date().toISOString();

      // Commit bank-facts.json AND plaid-state.json (cursor) atomically under one lock
      const itemSummary = await withDataLock(config.dataDir, async paths => {
        const state = await readAllState(config.dataDir);
        const plaidState = state.plaidState || defaultPlaidState();
        const bankFacts = state.bankFacts || defaultBankFacts();
        const liveItem = plaidState.items[itemId];
        if (!liveItem) {
          return { itemId, ok: false, skipped: true, reason: 'item_removed_during_sync' };
        }

        // Apply added / modified / removed idempotently by transaction_id
        const txMap = new Map((bankFacts.transactions || []).map(t => [t.id, t]));
        for (const r of pageData.removed) {
          if (r && r.transaction_id) txMap.delete(r.transaction_id);
        }
        for (const t of pageData.added) {
          const norm = normalizePlaidTransaction(t, itemId);
          txMap.set(norm.id, norm);
        }
        for (const t of pageData.modified) {
          const norm = normalizePlaidTransaction(t, itemId);
          txMap.set(norm.id, norm);
        }
        bankFacts.transactions = Array.from(txMap.values()).sort((a, b) =>
          a.date === b.date ? String(a.id).localeCompare(String(b.id)) : (a.date > b.date ? -1 : 1)
        );

        // If Plaid didn't supply last_successful_update, fallback to newest tx date (explicitly distinct from syncSuccessIso)
        if (!underlyingFreshnessAt) {
          const itemTxs = bankFacts.transactions.filter(t => t.itemId === itemId && t.date);
          if (itemTxs.length > 0) underlyingFreshnessAt = `${itemTxs[0].date}T00:00:00Z`;
        }

        const cachedBalanceUpdatedAt = underlyingFreshnessAt || syncSuccessIso;

        // Update accounts for this Item while preserving other Items' accounts.
        // Ordinary sync ALWAYS stamps balances honestly as cached (never real-time).
        const normalizedAccounts = rawAccounts.map(a =>
          normalizePlaidAccount(a, liveItem, {
            source: 'cached',
            updatedAt: cachedBalanceUpdatedAt,
            syncedAt: syncSuccessIso
          })
        );
        const otherAccounts = (bankFacts.accounts || []).filter(a => a.itemId !== itemId);
        bankFacts.accounts = [...otherAccounts, ...normalizedAccounts];

        // Update Item cursor + timestamps
        liveItem.cursor = pageData.nextCursor;
        liveItem.status = 'connected';
        liveItem.errorCode = null;
        liveItem.errorMessage = null;
        liveItem.lastSyncAt = syncSuccessIso;
        liveItem.lastDataFreshnessAt = underlyingFreshnessAt;
        liveItem.balanceSource = 'cached';
        liveItem.balanceUpdatedAt = cachedBalanceUpdatedAt;
        liveItem.accountMasks = normalizedAccounts
          .map(a => `${a.mask || ''}:${a.subtype || ''}`)
          .filter(k => !k.startsWith(':'));

        bankFacts.source = `plaid:${config.plaidEnv}`;
        bankFacts.syncStatus = bankFacts.syncStatus || { items: {} };
        bankFacts.syncStatus.items = bankFacts.syncStatus.items || {};
        const prevItemStatus = bankFacts.syncStatus.items[itemId] || {};
        bankFacts.syncStatus.lastAttemptAt = attemptIso;
        bankFacts.syncStatus.lastSuccessfulSyncAt = syncSuccessIso;
        bankFacts.syncStatus.lastError = null;
        bankFacts.syncStatus.items[itemId] = {
          institutionName: liveItem.institutionName,
          status: 'connected',
          errorCode: null,
          errorMessage: null,
          lastSuccessfulSyncAt: syncSuccessIso,
          underlyingDataFreshnessAt: underlyingFreshnessAt,
          balanceSource: 'cached',
          balanceUpdatedAt: cachedBalanceUpdatedAt,
          lastRealtimeRefreshAt: prevItemStatus.lastRealtimeRefreshAt || liveItem.lastRealtimeRefreshAt || null,
          balanceProductAvailable: prevItemStatus.balanceProductAvailable !== false,
          updateStatus: pageData.updateStatus || null
        };

        // Conservative: show oldest connected item's freshness so stale banks aren't hidden.
        const freshnessVals = Object.values(bankFacts.syncStatus.items)
          .filter(s => s.status !== 'disconnected' && s.underlyingDataFreshnessAt)
          .map(s => s.underlyingDataFreshnessAt)
          .sort();
        bankFacts.syncStatus.underlyingDataFreshnessAt = freshnessVals.length
          ? freshnessVals[0]
          : underlyingFreshnessAt;

        // Recompute overall balanceFreshness honestly (now cached for synced item)
        bankFacts.syncStatus.balanceFreshness = computeOverallBalanceFreshness(
          bankFacts.syncStatus,
          bankFacts.accounts
        );

        // Write bank-facts.json and plaid-state.json together inside the lock
        await atomicWriteJson(paths.bankFacts, bankFacts, 0o600);
        await atomicWriteJson(paths.plaidState, plaidState, 0o600);

        return {
          itemId,
          institutionName: liveItem.institutionName,
          ok: true,
          added: pageData.added.length,
          modified: pageData.modified.length,
          removed: pageData.removed.length,
          accounts: normalizedAccounts.length,
          paginationRestarts: pageData.restarts,
          lastSuccessfulSyncAt: syncSuccessIso,
          underlyingDataFreshnessAt: underlyingFreshnessAt
        };
      });

      results.push(itemSummary);
    } catch (err) {
      const code = err instanceof PlaidApiError ? err.errorCode : 'SYNC_ERROR';
      const itemStatus = err instanceof PlaidApiError ? mapPlaidErrorToItemStatus(err.errorCode) : 'error';
      const safeMsg = redactText(err.displayMessage || err.message || 'Plaid sync failed', config);

      await withDataLock(config.dataDir, async paths => {
        const state = await readAllState(config.dataDir);
        const plaidState = state.plaidState || defaultPlaidState();
        const bankFacts = state.bankFacts || defaultBankFacts();
        if (plaidState.items[itemId]) {
          plaidState.items[itemId].status = itemStatus;
          plaidState.items[itemId].errorCode = code;
          plaidState.items[itemId].errorMessage = safeMsg;
        }
        bankFacts.syncStatus = bankFacts.syncStatus || { items: {} };
        bankFacts.syncStatus.items = bankFacts.syncStatus.items || {};
        bankFacts.syncStatus.lastAttemptAt = attemptIso;
        bankFacts.syncStatus.lastError = { at: attemptIso, itemId, code, message: safeMsg };
        bankFacts.syncStatus.items[itemId] = {
          ...(bankFacts.syncStatus.items[itemId] || {}),
          institutionName: target.institutionName,
          status: itemStatus,
          errorCode: code,
          errorMessage: safeMsg
        };
        await atomicWriteJson(paths.bankFacts, bankFacts, 0o600);
        await atomicWriteJson(paths.plaidState, plaidState, 0o600);
      });

      results.push({
        itemId,
        institutionName: target.institutionName,
        ok: false,
        status: itemStatus,
        errorCode: code,
        error: safeMsg
      });
    }
  }

  const ok = results.every(r => r.ok);
  return {
    ok,
    syncedItems: results.filter(r => r.ok).length,
    failedItems: results.filter(r => !r.ok).length,
    items: results
  };
}

export async function disconnectPlaidItem({
  config,
  plaidClient = null,
  itemId,
  actor = 'human',
  actorType = 'human'
}) {
  const state = await readAllState(config.dataDir);
  const item = state.plaidState && state.plaidState.items && state.plaidState.items[itemId];
  if (!item) {
    throw new Error(`Plaid Item "${itemId}" not found.`);
  }
  if (!config.plaidConfigured) {
    throw new Error('Plaid credentials are required to remove an Item via Plaid API before deleting local tokens.');
  }

  const client = plaidClient || createPlaidClient(config);

  // CRITICAL: Remove from Plaid FIRST, verify, THEN clean local state.
  let plaidRemoved = false;
  let alreadyRemoved = false;
  try {
    await client.removeItem(item.accessToken);
    plaidRemoved = true;
  } catch (err) {
    if (err instanceof PlaidApiError && (err.errorCode === 'ITEM_NOT_FOUND' || err.errorCode === 'INVALID_ACCESS_TOKEN')) {
      plaidRemoved = true;
      alreadyRemoved = true;
    } else {
      throw new Error(
        `Plaid /item/remove failed for ${itemId} (${err.errorCode || err.message}). Local token was NOT deleted so you can retry cleanly.`
      );
    }
  }

  if (!plaidRemoved) {
    throw new Error(`Plaid removal was not confirmed for ${itemId}; local state untouched.`);
  }

  await withDataLock(config.dataDir, async paths => {
    const fresh = await readAllState(config.dataDir);
    const plaidState = fresh.plaidState || defaultPlaidState();
    const bankFacts = fresh.bankFacts || defaultBankFacts();
    const removedInst = plaidState.items[itemId]?.institutionName || item.institutionName;
    delete plaidState.items[itemId];

    // Remove this Item's accounts and transactions so disconnected balances never keep counting as cash
    const prevAccounts = Array.isArray(bankFacts.accounts) ? bankFacts.accounts : [];
    const removedAccountIds = new Set(prevAccounts.filter(a => a && a.itemId === itemId).map(a => a.id));
    bankFacts.accounts = prevAccounts.filter(a => a && a.itemId !== itemId);

    const prevTransactions = Array.isArray(bankFacts.transactions) ? bankFacts.transactions : [];
    bankFacts.transactions = prevTransactions.filter(
      t => t && t.itemId !== itemId && (!t.accountId || !removedAccountIds.has(t.accountId))
    );
    const removedAccountsCount = prevAccounts.length - bankFacts.accounts.length;
    const removedTransactionsCount = prevTransactions.length - bankFacts.transactions.length;

    bankFacts.syncStatus = bankFacts.syncStatus || { items: {} };
    bankFacts.syncStatus.items = bankFacts.syncStatus.items || {};
    bankFacts.syncStatus.items[itemId] = {
      ...(bankFacts.syncStatus.items[itemId] || {}),
      institutionName: removedInst,
      status: 'disconnected',
      disconnectedAt: new Date().toISOString(),
      errorCode: null,
      errorMessage: null
    };

    // Recompute overall freshness and balance freshness across remaining active Items only
    const freshnessVals = Object.values(bankFacts.syncStatus.items)
      .filter(s => s && s.status !== 'disconnected' && s.underlyingDataFreshnessAt)
      .map(s => s.underlyingDataFreshnessAt)
      .sort();
    bankFacts.syncStatus.underlyingDataFreshnessAt = freshnessVals.length ? freshnessVals[0] : null;
    bankFacts.syncStatus.balanceFreshness = computeOverallBalanceFreshness(
      bankFacts.syncStatus,
      bankFacts.accounts
    );

    await atomicWriteJson(paths.plaidState, plaidState, 0o600);
    await atomicWriteJson(paths.bankFacts, bankFacts, 0o600);
    await appendAudit(config.dataDir, {
      actor,
      actorType,
      action: 'plaid_item_disconnected',
      entityType: 'plaid_item',
      entityId: itemId,
      before: { institutionName: removedInst, status: item.status },
      after: {
        status: 'disconnected',
        plaidApiVerified: true,
        alreadyRemoved,
        removedAccounts: removedAccountsCount,
        removedTransactions: removedTransactionsCount
      },
      note: 'Removed Item via Plaid API first, verified, then deleted local token, cursor, and Item accounts/transactions'
    });
  });

  return {
    ok: true,
    itemId,
    institutionName: item.institutionName,
    plaidApiVerified: true,
    alreadyRemoved
  };
}

// Standalone CLI invocation: node app/sync.mjs --once
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const kitRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  loadDefaultEnv(kitRoot);
  const validated = validateConfig(process.env);
  if (!validated.ok) {
    console.error('Configuration invalid — refusing to run sync:');
    for (const e of validated.errors) console.error(`  - ${e}`);
    process.exit(1);
  }
  const config = validated.config;
  const once = process.argv.includes('--once') || !process.argv.includes('--watch');

  const runOnce = async () => {
    const res = await syncAllItems({ config });
    console.log(JSON.stringify(res));
    return res;
  };

  if (once) {
    runOnce()
      .then(res => process.exit(res.ok ? 0 : 1))
      .catch(err => {
        console.error(redactText(err.message || String(err), config));
        process.exit(1);
      });
  } else {
    if (config.syncIntervalSeconds <= 0) {
      console.error('SYNC_INTERVAL is disabled (0/off); exiting --watch.');
      process.exit(0);
    }
    console.log(`The Daily Number sync watcher running every ${config.syncIntervalLabel}`);
    runOnce().catch(err => console.error(redactText(err.message || String(err), config)));
    setInterval(() => {
      runOnce().catch(err => console.error(redactText(err.message || String(err), config)));
    }, config.syncIntervalSeconds * 1000);
  }
}
