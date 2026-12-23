/* The Daily Number — direct Plaid HTTPS API client.
   Zero dependencies (uses built-in Node fetch).

   Design rules from SPEC.md & Addendum:
   - Polling only (/transactions/sync) — no webhooks.
   - Sync NEVER calls paid per-request endpoints.
   - On-demand real-time balance refresh (getBalancesRealtime) is strictly
     user-triggered ONLY (never called from sync.mjs or any timer/retry loop),
     and requires BALANCE_REFRESH_ENABLED=true plus the Plaid Balance product.
   - Supports Link token creation (initial connect AND update mode for
     reconnection), public_token exchange, /transactions/sync with cursor,
     /accounts/get (cached balances), /accounts/balance/get (on-demand
     real-time balances ONLY), /item/get (data freshness metadata),
     and /item/remove (disconnect before local deletion).
   - Never logs or leaks access tokens or client secrets. */

const PLAID_HOSTS = {
  sandbox: 'https://sandbox.plaid.com',
  production: 'https://production.plaid.com'
};

export class PlaidApiError extends Error {
  constructor(message, { status, errorType, errorCode, displayMessage, requestId } = {}) {
    super(message);
    this.name = 'PlaidApiError';
    this.status = status || 0;
    this.errorType = errorType || null;
    this.errorCode = errorCode || null;
    this.displayMessage = displayMessage || null;
    this.requestId = requestId || null;
  }
}

export function createPlaidClient(config, fetchImpl = globalThis.fetch, opts = {}) {
  if (!config || !config.plaidConfigured) {
    throw new Error('Plaid credentials are not configured.');
  }
  const baseUrl = opts.baseUrl || PLAID_HOSTS[config.plaidEnv];
  if (!baseUrl) {
    throw new Error(`Unsupported PLAID_ENV: ${config.plaidEnv}`);
  }

  async function post(endpoint, body, { timeoutMs = 30_000 } = {}) {
    const res = await fetchImpl(`${baseUrl}${endpoint}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'accept': 'application/json'
      },
      body: JSON.stringify({
        client_id: config.plaidClientId,
        secret: config.plaidSecret,
        ...body
      }),
      signal: AbortSignal.timeout(timeoutMs)
    });

    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      throw new PlaidApiError(`Plaid ${endpoint} returned non-JSON HTTP ${res.status}`, { status: res.status });
    }

    if (!res.ok) {
      throw new PlaidApiError(
        json.error_message || `Plaid ${endpoint} failed with HTTP ${res.status}`,
        {
          status: res.status,
          errorType: json.error_type || null,
          errorCode: json.error_code || null,
          displayMessage: json.display_message || null,
          requestId: json.request_id || null
        }
      );
    }
    return json;
  }

  return {
    env: config.plaidEnv,

    async createLinkToken({ clientUserId, accessToken = null, redirectUri = null } = {}) {
      const payload = {
        user: { client_user_id: clientUserId || 'daily-number-owner' },
        client_name: 'The Daily Number',
        country_codes: ['US'],
        language: 'en'
      };
      if (accessToken) {
        // Update mode: reconnect an existing Item without creating a new one
        payload.access_token = accessToken;
      } else {
        // Read-only transactions product only (never money movement or paid real-time balance)
        payload.products = ['transactions'];
      }
      if (redirectUri) payload.redirect_uri = redirectUri;
      return post('/link/token/create', payload);
    },

    async exchangePublicToken(publicToken) {
      return post('/item/public_token/exchange', { public_token: publicToken });
    },

    async getItem(accessToken) {
      return post('/item/get', { access_token: accessToken });
    },

    async getAccounts(accessToken) {
      // Cached account balances (/accounts/get) — used by ordinary sync
      return post('/accounts/get', { access_token: accessToken });
    },

    async getBalancesRealtime(accessToken) {
      // ON-DEMAND ONLY — Plaid paid Balance product.
      // Typical latency: ~3s median, ~11s p95, occasionally 30s+, so allow 60s timeout.
      // NEVER call from sync.mjs, timers, or retry loops.
      return post('/accounts/balance/get', { access_token: accessToken }, { timeoutMs: 60_000 });
    },

    async transactionsSync(accessToken, cursor = null, count = 250) {
      const payload = {
        access_token: accessToken,
        count
      };
      if (cursor) payload.cursor = cursor;
      return post('/transactions/sync', payload);
    },

    async removeItem(accessToken) {
      return post('/item/remove', { access_token: accessToken });
    }
  };
}
