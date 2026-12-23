/* The Daily Number — configuration loader and strict startup validator.
   Zero dependencies. Rejects invalid or incomplete config rather than guessing.
   Never prints secret values in error messages or diagnostics. */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const PLACEHOLDER_RE = /^(change_me|replace[_-]?with|your[_-]|example|todo|xxx|placeholder)/i;

export function parseEnvContent(text) {
  const out = {};
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

export function loadEnvFileIfPresent(envFilePath, targetEnv = process.env) {
  if (!envFilePath || !fs.existsSync(envFilePath)) return false;
  const parsed = parseEnvContent(fs.readFileSync(envFilePath, 'utf8'));
  for (const [k, v] of Object.entries(parsed)) {
    if (targetEnv[k] === undefined) targetEnv[k] = v;
  }
  return true;
}

export function parseSyncInterval(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { ok: true, seconds: 3600, label: '1h' };
  }
  const s = String(raw).trim().toLowerCase();
  if (s === '0' || s === 'off' || s === 'disabled' || s === 'none') {
    return { ok: true, seconds: 0, label: 'off' };
  }
  const m = s.match(/^(\d+)(s|m|h)?$/);
  if (!m) {
    return { ok: false, error: 'SYNC_INTERVAL must be 0/off or a duration like 30m, 1h, 6h, or seconds (300-86400)' };
  }
  const n = Number(m[1]);
  const unit = m[2] || 's';
  const mult = unit === 'h' ? 3600 : unit === 'm' ? 60 : 1;
  const seconds = n * mult;
  if (!Number.isFinite(seconds) || seconds < 300 || seconds > 86400) {
    return { ok: false, error: 'SYNC_INTERVAL must be between 300s (5m) and 86400s (24h), or 0/off' };
  }
  return { ok: true, seconds, label: s };
}

export function isLoopbackAddress(addr) {
  const a = String(addr || '').trim().toLowerCase();
  return a === '127.0.0.1' || a === '::1' || a === 'localhost' || a.startsWith('127.');
}

export function validateConfig(env = process.env) {
  const errors = [];

  // 1. DN_PASSWORD (required before first start)
  const password = env.DN_PASSWORD !== undefined ? String(env.DN_PASSWORD) : '';
  if (!password) {
    errors.push('DN_PASSWORD is required and must be set before first startup.');
  } else if (password.length < 8) {
    errors.push('DN_PASSWORD must be at least 8 characters long.');
  } else if (PLACEHOLDER_RE.test(password.trim())) {
    errors.push('DN_PASSWORD appears to be an unedited placeholder value.');
  }

  // 2. DATA_DIR (required absolute path)
  const dataDir = env.DATA_DIR !== undefined ? String(env.DATA_DIR).trim() : '';
  if (!dataDir) {
    errors.push('DATA_DIR is required and must be an absolute path.');
  } else if (!path.isAbsolute(dataDir)) {
    errors.push('DATA_DIR must be an absolute path (got a relative path).');
  }

  // 3. BIND_ADDRESS (default loopback 127.0.0.1)
  const bindAddress = env.BIND_ADDRESS !== undefined && String(env.BIND_ADDRESS).trim() !== ''
    ? String(env.BIND_ADDRESS).trim()
    : '127.0.0.1';
  if (bindAddress !== 'localhost' && net.isIP(bindAddress) === 0) {
    errors.push('BIND_ADDRESS must be a valid IP address or "localhost" (default 127.0.0.1).');
  }

  // 4. PORT (default 8610)
  const rawPort = env.PORT !== undefined && String(env.PORT).trim() !== '' ? String(env.PORT).trim() : '8610';
  const port = Number(rawPort);
  if (!/^\d+$/.test(rawPort) || !Number.isInteger(port) || port < 1 || port > 65535) {
    errors.push('PORT must be an integer between 1 and 65535.');
  }

  // 5. PLAID_ENV, PLAID_CLIENT_ID, PLAID_SECRET
  const rawPlaidEnv = env.PLAID_ENV !== undefined ? String(env.PLAID_ENV).trim().toLowerCase() : '';
  const plaidClientId = env.PLAID_CLIENT_ID !== undefined ? String(env.PLAID_CLIENT_ID).trim() : '';
  const plaidSecret = env.PLAID_SECRET !== undefined ? String(env.PLAID_SECRET).trim() : '';
  const hasAnyPlaidCred = Boolean(plaidClientId || plaidSecret);

  if (rawPlaidEnv && rawPlaidEnv !== 'sandbox' && rawPlaidEnv !== 'production') {
    errors.push('PLAID_ENV must be "sandbox" or "production".');
  }
  if (hasAnyPlaidCred && (!plaidClientId || !plaidSecret)) {
    errors.push('PLAID_CLIENT_ID and PLAID_SECRET must either both be set or both be omitted (demo mode).');
  }
  if (plaidClientId && PLACEHOLDER_RE.test(plaidClientId)) {
    errors.push('PLAID_CLIENT_ID appears to be an unedited placeholder value.');
  }
  if (plaidSecret && PLACEHOLDER_RE.test(plaidSecret)) {
    errors.push('PLAID_SECRET appears to be an unedited placeholder value.');
  }
  if (hasAnyPlaidCred && !rawPlaidEnv) {
    errors.push('PLAID_ENV ("sandbox" or "production") is required when Plaid credentials are configured.');
  }
  if (rawPlaidEnv === 'production' && !hasAnyPlaidCred) {
    errors.push('PLAID_ENV=production requires both PLAID_CLIENT_ID and PLAID_SECRET.');
  }

  const plaidConfigured = Boolean(plaidClientId && plaidSecret && (rawPlaidEnv === 'sandbox' || rawPlaidEnv === 'production'));
  const plaidEnv = rawPlaidEnv || 'sandbox';

  // 6. TIMEZONE (default UTC, validated IANA)
  const timezone = env.TIMEZONE !== undefined && String(env.TIMEZONE).trim() !== ''
    ? String(env.TIMEZONE).trim()
    : 'UTC';
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
  } catch {
    errors.push(`TIMEZONE "${timezone}" is not a valid IANA timezone.`);
  }

  // 7. CURRENCY (default USD, validated ISO 4217)
  const currency = env.CURRENCY !== undefined && String(env.CURRENCY).trim() !== ''
    ? String(env.CURRENCY).trim().toUpperCase()
    : 'USD';
  if (!/^[A-Z]{3}$/.test(currency)) {
    errors.push('CURRENCY must be a 3-letter ISO 4217 currency code (e.g. USD).');
  } else {
    try {
      new Intl.NumberFormat('en-US', { style: 'currency', currency });
    } catch {
      errors.push(`CURRENCY "${currency}" is not a recognized ISO 4217 code.`);
    }
  }

  // 8. SYNC_INTERVAL (default 1h)
  const syncParsed = parseSyncInterval(env.SYNC_INTERVAL);
  if (!syncParsed.ok) errors.push(syncParsed.error);

  // 9. DONATE_URL (optional https URL only)
  let donateUrl = null;
  if (env.DONATE_URL !== undefined && String(env.DONATE_URL).trim() !== '') {
    const rawDonate = String(env.DONATE_URL).trim();
    try {
      const u = new URL(rawDonate);
      if (u.protocol !== 'https:') {
        errors.push('DONATE_URL must use the https:// scheme.');
      } else {
        donateUrl = u.toString();
      }
    } catch {
      errors.push('DONATE_URL is not a valid https:// URL.');
    }
  }

  // 10. COOKIE_SECURE (auto | always | never)
  const cookieSecure = env.COOKIE_SECURE !== undefined && String(env.COOKIE_SECURE).trim() !== ''
    ? String(env.COOKIE_SECURE).trim().toLowerCase()
    : 'auto';
  if (!['auto', 'always', 'never'].includes(cookieSecure)) {
    errors.push('COOKIE_SECURE must be "auto", "always", or "never".');
  }

  // 11. BALANCE_REFRESH_ENABLED (optional boolean, default false)
  let balanceRefreshEnabled = false;
  if (env.BALANCE_REFRESH_ENABLED !== undefined && String(env.BALANCE_REFRESH_ENABLED).trim() !== '') {
    const rawBr = String(env.BALANCE_REFRESH_ENABLED).trim().toLowerCase();
    if (rawBr === 'true' || rawBr === '1' || rawBr === 'yes') {
      balanceRefreshEnabled = true;
    } else if (rawBr === 'false' || rawBr === '0' || rawBr === 'no') {
      balanceRefreshEnabled = false;
    } else {
      errors.push('BALANCE_REFRESH_ENABLED must be "true" or "false" (default false).');
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    config: {
      password,
      dataDir,
      bindAddress,
      isLoopback: isLoopbackAddress(bindAddress),
      port,
      plaidConfigured,
      plaidEnv,
      plaidClientId: plaidConfigured ? plaidClientId : null,
      plaidSecret: plaidConfigured ? plaidSecret : null,
      timezone,
      currency,
      syncIntervalSeconds: syncParsed.seconds,
      syncIntervalLabel: syncParsed.label,
      balanceRefreshEnabled,
      donateUrl,
      cookieSecure
    }
  };
}

export function loadDefaultEnv(kitRoot) {
  const explicit = process.env.DN_ENV_FILE;
  if (explicit) {
    loadEnvFileIfPresent(explicit, process.env);
    return;
  }
  if (kitRoot) {
    loadEnvFileIfPresent(path.join(kitRoot, '.env'), process.env);
  }
}

export function redactText(text, config) {
  let out = String(text ?? '');
  const secrets = [];
  if (config) {
    if (config.password) secrets.push(config.password);
    if (config.plaidSecret) secrets.push(config.plaidSecret);
    if (config.plaidClientId) secrets.push(config.plaidClientId);
  }
  for (const s of secrets) {
    if (s && s.length >= 4) out = out.split(s).join('[REDACTED]');
  }
  // Redact Plaid access/public/link tokens regardless of config
  out = out.replace(/\b(access|public|link)-(sandbox|production|development)-[a-zA-Z0-9-]+\b/g, '[REDACTED_PLAID_TOKEN]');
  return out;
}

export function publicConfigSummary(config) {
  return {
    bindAddress: config.bindAddress,
    isLoopback: config.isLoopback,
    port: config.port,
    dataDir: config.dataDir,
    plaidConfigured: config.plaidConfigured,
    plaidEnv: config.plaidConfigured ? config.plaidEnv : 'demo',
    timezone: config.timezone,
    currency: config.currency,
    syncInterval: config.syncIntervalLabel,
    balanceRefreshEnabled: Boolean(config.balanceRefreshEnabled),
    donateUrlConfigured: Boolean(config.donateUrl),
    cookieSecure: config.cookieSecure
  };
}
