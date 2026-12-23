/* The Daily Number — On-Demand Real-Time Balance Refresh Handler.
   Zero dependencies.

   STRICT CONTRACT (Two-Tier Balance Freshness Addendum):
   - ON-DEMAND ONLY: invoked exclusively by explicit user action in the UI
     ("Refresh balances now") or via the authenticated CLI/API.
   - NEVER called on the sync timer, NEVER automatic, NEVER in a retry loop.
   - Calls Plaid's paid Balance product (POST /accounts/balance/get) exactly
     ONCE per target connected Item per user action.
   - Typical latency: ~3 s median, ~11 s p95, occasionally 30 s+.
   - Updates stored balances in bank-facts.json through the SAME serialized,
     atomic write path (withDataLock + atomicWriteJson) as sync, stamping them
     honestly as a real-time pull with timestamp.
   - Never touches annotations.json, books.json, or transaction history.
   - Degrades gracefully to cached-only when BALANCE_REFRESH_ENABLED is false
     or when the user's Plaid account does not have the Balance product enabled. */
import { redactText } from './config.mjs';
import { createPlaidClient, PlaidApiError } from './plaid.mjs';
import { normalizePlaidAccount, mapPlaidErrorToItemStatus } from './sync.mjs';
import {
  withDataLock,
  readAllState,
  atomicWriteJson,
  appendAudit,
  defaultBankFacts,
  defaultPlaidState,
  defaultBalanceFreshness,
  computeOverallBalanceFreshness
} from './storage.mjs';

const ACCOUNT_LEVEL_PRODUCT_CODES = new Set([
  'INVALID_PRODUCT',
  'PRODUCT_NOT_ENABLED',
  'UNAUTHORIZED_PRODUCT'
]);

const ITEM_LEVEL_PRODUCT_CODES = new Set([
  'PRODUCTS_NOT_SUPPORTED',
  'ADDITIONAL_CONSENT_REQUIRED'
]);

export function isBalanceProductNotEnabledError(err) {
  if (!(err instanceof PlaidApiError)) return false;
  const code = String(err.errorCode || '').toUpperCase();
  if (ACCOUNT_LEVEL_PRODUCT_CODES.has(code) || ITEM_LEVEL_PRODUCT_CODES.has(code)) {
    return true;
  }
  if (err.errorType === 'INVALID_REQUEST') {
    const msg = String(err.message || '');
    if (/not authorized|not enabled|balance.*not|product.*not|does not support.*balance/i.test(msg)) {
      return true;
    }
  }
  return false;
}

export function isAccountLevelBalanceUnavailable(err) {
  if (!(err instanceof PlaidApiError)) return false;
  const code = String(err.errorCode || '').toUpperCase();
  if (ACCOUNT_LEVEL_PRODUCT_CODES.has(code)) return true;
  if (err.errorType === 'INVALID_REQUEST') {
    return /client.*not.*authorized|account.*not.*enabled|product.*not.*enabled/i.test(String(err.message || ''));
  }
  return false;
}

export async function refreshBalancesRealtime({
  config,
  plaidClient = null,
  onlyItemId = null,
  actor = 'human',
  actorType = 'human'
} = {}) {
  // 1. Config gate: default false -> graceful cached-only degradation, zero Plaid calls
  if (!config || !config.balanceRefreshEnabled) {
    return {
      ok: false,
      status: 'not_enabled',
      code: 'BALANCE_REFRESH_NOT_ENABLED',
      balanceRefreshEnabled: false,
      degradedToCachedOnly: true,
      message:
        'Real-time balance refresh is not enabled (BALANCE_REFRESH_ENABLED=false). ' +
        'Set BALANCE_REFRESH_ENABLED=true in .env only if the paid Plaid Balance product is enabled on your Plaid account. ' +
        'Showing cached balances from Transactions sync.',
      items: []
    };
  }

  // 2. Demo / unconfigured Plaid gate -> graceful cached-only degradation, zero Plaid calls
  if (!config.plaidConfigured) {
    return {
      ok: false,
      status: 'not_enabled',
      code: 'PLAID_NOT_CONFIGURED',
      balanceRefreshEnabled: true,
      degradedToCachedOnly: true,
      message:
        'Plaid credentials are not configured (demo mode). Real-time balance refresh is unavailable; showing cached balances.',
      items: []
    };
  }

  const client = plaidClient || createPlaidClient(config);

  const initialState = await readAllState(config.dataDir);
  const allItems = Object.values((initialState.plaidState && initialState.plaidState.items) || {});
  const targets = onlyItemId
    ? allItems.filter(i => i.itemId === onlyItemId)
    : allItems.filter(i => i.status !== 'disconnected');

  if (onlyItemId && targets.length === 0) {
    return {
      ok: false,
      status: 'not_found',
      statusCode: 404,
      code: 'ITEM_NOT_FOUND',
      message: `Plaid Item "${onlyItemId}" not found.`,
      items: []
    };
  }

  if (targets.length === 0) {
    return {
      ok: false,
      status: 'no_items',
      code: 'NO_CONNECTED_ITEMS',
      balanceRefreshEnabled: true,
      message: 'No connected Plaid Items to refresh.',
      items: []
    };
  }

  const results = [];
  let accountLevelUnavailable = false;
  let unavailableCode = null;
  let unavailableMessage = null;

  for (const target of targets) {
    const itemId = target.itemId;
    try {
      // EXACTLY ONE call to Plaid /accounts/balance/get per target Item — NEVER retried!
      const resp = await client.getBalancesRealtime(target.accessToken);
      const rawAccounts = Array.isArray(resp && resp.accounts) ? resp.accounts : [];
      const refreshIso = new Date().toISOString();

      // Commit atomically via the SAME serialized write path as sync
      const itemSummary = await withDataLock(config.dataDir, async paths => {
        const state = await readAllState(config.dataDir);
        const plaidState = state.plaidState || defaultPlaidState();
        const bankFacts = state.bankFacts || defaultBankFacts();
        const liveItem = plaidState.items[itemId];
        if (!liveItem) {
          return { itemId, ok: false, skipped: true, reason: 'item_removed_during_refresh' };
        }

        const prevItemAccounts = (bankFacts.accounts || []).filter(a => a.itemId === itemId);
        const beforeBalances = prevItemAccounts.map(a => ({
          id: a.id,
          available: a.balances ? a.balances.available : null,
          current: a.balances ? a.balances.current : null,
          balanceSource: a.balanceSource || 'cached'
        }));

        const normalizedAccounts = rawAccounts.map(a =>
          normalizePlaidAccount(a, liveItem, {
            source: 'realtime',
            updatedAt: refreshIso
          })
        );
        const otherAccounts = (bankFacts.accounts || []).filter(a => a.itemId !== itemId);
        bankFacts.accounts = [...otherAccounts, ...normalizedAccounts];

        liveItem.balanceSource = 'realtime';
        liveItem.balanceUpdatedAt = refreshIso;
        liveItem.lastRealtimeRefreshAt = refreshIso;
        liveItem.accountMasks = normalizedAccounts
          .map(a => `${a.mask || ''}:${a.subtype || ''}`)
          .filter(k => !k.startsWith(':'));

        bankFacts.source = `plaid:${config.plaidEnv}`;
        bankFacts.syncStatus = bankFacts.syncStatus || { items: {} };
        bankFacts.syncStatus.items = bankFacts.syncStatus.items || {};
        const prevItemStatus = bankFacts.syncStatus.items[itemId] || {};
        bankFacts.syncStatus.items[itemId] = {
          ...prevItemStatus,
          institutionName: liveItem.institutionName,
          status: liveItem.status || prevItemStatus.status || 'connected',
          balanceSource: 'realtime',
          balanceUpdatedAt: refreshIso,
          lastRealtimeRefreshAt: refreshIso,
          balanceProductAvailable: true
        };

        const prevBf = bankFacts.syncStatus.balanceFreshness || defaultBalanceFreshness();
        bankFacts.syncStatus.balanceFreshness = {
          ...prevBf,
          lastRealtimeRefreshAt: refreshIso,
          productAvailable: true,
          productUnavailableCode: null,
          productUnavailableReason: null,
          productUnavailableAt: null,
          lastError: null
        };
        bankFacts.syncStatus.balanceFreshness = computeOverallBalanceFreshness(
          bankFacts.syncStatus,
          bankFacts.accounts
        );

        // Write bank-facts.json and plaid-state.json together inside the lock
        await atomicWriteJson(paths.bankFacts, bankFacts, 0o600);
        await atomicWriteJson(paths.plaidState, plaidState, 0o600);

        const afterBalances = normalizedAccounts.map(a => ({
          id: a.id,
          available: a.balances ? a.balances.available : null,
          current: a.balances ? a.balances.current : null,
          balanceSource: a.balanceSource
        }));

        await appendAudit(config.dataDir, {
          actor,
          actorType,
          action: 'plaid_balance_refresh',
          entityType: 'bank_balances',
          entityId: itemId,
          before: { balances: beforeBalances },
          after: { balances: afterBalances, balanceSource: 'realtime', refreshedAt: refreshIso },
          note: `On-demand real-time balance refresh for ${liveItem.institutionName}`
        });

        return {
          itemId,
          institutionName: liveItem.institutionName,
          ok: true,
          balanceSource: 'realtime',
          refreshedAt: refreshIso,
          accounts: normalizedAccounts.length
        };
      });

      results.push(itemSummary);
    } catch (err) {
      const code = err instanceof PlaidApiError ? (err.errorCode || 'PLAID_ERROR') : 'BALANCE_REFRESH_ERROR';
      const safeMsg = redactText(err.displayMessage || err.message || 'Real-time balance refresh failed', config);
      const errIso = new Date().toISOString();

      if (isBalanceProductNotEnabledError(err)) {
        // Graceful degradation to cached-only: do NOT break Item sync status, do NOT wipe balances, do NOT retry!
        const isAcctLevel = isAccountLevelBalanceUnavailable(err);
        unavailableCode = code;
        unavailableMessage =
          `Plaid Balance product is not enabled or supported (${code}). ` +
          `Degraded gracefully to cached-only balances from Transactions sync.`;

        await withDataLock(config.dataDir, async paths => {
          const state = await readAllState(config.dataDir);
          const bankFacts = state.bankFacts || defaultBankFacts();
          bankFacts.syncStatus = bankFacts.syncStatus || { items: {} };
          bankFacts.syncStatus.items = bankFacts.syncStatus.items || {};
          bankFacts.syncStatus.items[itemId] = {
            ...(bankFacts.syncStatus.items[itemId] || {}),
            institutionName: target.institutionName,
            balanceProductAvailable: false
          };
          const prevBf = bankFacts.syncStatus.balanceFreshness || defaultBalanceFreshness();
          bankFacts.syncStatus.balanceFreshness = {
            ...prevBf,
            productAvailable: false,
            productUnavailableCode: code,
            productUnavailableReason: safeMsg,
            productUnavailableAt: errIso,
            lastError: { at: errIso, itemId, code, message: safeMsg }
          };
          bankFacts.syncStatus.balanceFreshness = computeOverallBalanceFreshness(
            bankFacts.syncStatus,
            bankFacts.accounts
          );
          await atomicWriteJson(paths.bankFacts, bankFacts, 0o600);
          await appendAudit(config.dataDir, {
            actor,
            actorType,
            action: 'plaid_balance_refresh_unavailable',
            entityType: 'bank_balances',
            entityId: itemId,
            before: null,
            after: { balanceProductAvailable: false, code, degradedToCachedOnly: true },
            note: 'Plaid Balance product not enabled/supported; degraded to cached-only'
          });
        });

        results.push({
          itemId,
          institutionName: target.institutionName,
          ok: false,
          status: 'not_enabled',
          code: 'PLAID_BALANCE_PRODUCT_NOT_ENABLED',
          plaidErrorCode: code,
          degradedToCachedOnly: true,
          error: safeMsg
        });

        if (isAcctLevel) {
          accountLevelUnavailable = true;
          break; // Account lacks Balance product; don't issue pointless calls for remaining Items
        }
        continue;
      }

      // Non-product errors (e.g., ITEM_LOGIN_REQUIRED, timeout, transient Plaid error): NO retry!
      const mappedStatus = err instanceof PlaidApiError ? mapPlaidErrorToItemStatus(err.errorCode) : null;
      await withDataLock(config.dataDir, async paths => {
        const state = await readAllState(config.dataDir);
        const plaidState = state.plaidState || defaultPlaidState();
        const bankFacts = state.bankFacts || defaultBankFacts();
        if (mappedStatus && mappedStatus !== 'error' && plaidState.items[itemId]) {
          plaidState.items[itemId].status = mappedStatus;
          plaidState.items[itemId].errorCode = code;
          plaidState.items[itemId].errorMessage = safeMsg;
        }
        bankFacts.syncStatus = bankFacts.syncStatus || { items: {} };
        bankFacts.syncStatus.items = bankFacts.syncStatus.items || {};
        if (mappedStatus && mappedStatus !== 'error') {
          bankFacts.syncStatus.items[itemId] = {
            ...(bankFacts.syncStatus.items[itemId] || {}),
            institutionName: target.institutionName,
            status: mappedStatus,
            errorCode: code,
            errorMessage: safeMsg
          };
        }
        const prevBf = bankFacts.syncStatus.balanceFreshness || defaultBalanceFreshness();
        bankFacts.syncStatus.balanceFreshness = {
          ...prevBf,
          lastError: { at: errIso, itemId, code, message: safeMsg }
        };
        await atomicWriteJson(paths.bankFacts, bankFacts, 0o600);
        if (mappedStatus && mappedStatus !== 'error') {
          await atomicWriteJson(paths.plaidState, plaidState, 0o600);
        }
      });

      results.push({
        itemId,
        institutionName: target.institutionName,
        ok: false,
        status: mappedStatus || 'error',
        errorCode: code,
        error: safeMsg
      });
    }
  }

  const finalState = await readAllState(config.dataDir);
  const balanceFreshness = computeOverallBalanceFreshness(
    finalState.bankFacts && finalState.bankFacts.syncStatus,
    finalState.bankFacts && finalState.bankFacts.accounts
  );

  const succeeded = results.filter(r => r.ok);
  const allNotEnabled =
    accountLevelUnavailable ||
    (results.length > 0 && results.every(r => r.status === 'not_enabled'));

  if (allNotEnabled) {
    return {
      ok: false,
      status: 'not_enabled',
      code: 'PLAID_BALANCE_PRODUCT_NOT_ENABLED',
      plaidErrorCode: unavailableCode,
      balanceRefreshEnabled: true,
      balanceProductAvailable: false,
      degradedToCachedOnly: true,
      message:
        unavailableMessage ||
        'Plaid Balance product is not enabled on this Plaid account. Degraded gracefully to cached-only balances.',
      balanceFreshness,
      items: results
    };
  }

  const ok = results.length > 0 && results.every(r => r.ok);
  return {
    ok,
    status: ok ? 'refreshed' : succeeded.length > 0 ? 'partial' : 'error',
    balanceSource: balanceFreshness.source,
    refreshedAt: succeeded.length > 0 ? succeeded[succeeded.length - 1].refreshedAt : null,
    refreshedItems: succeeded.length,
    failedItems: results.length - succeeded.length,
    balanceFreshness,
    items: results
  };
}
