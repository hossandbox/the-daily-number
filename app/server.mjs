#!/usr/bin/env node
/* The Daily Number — zero-dependency self-hosted server.
   Uses only Node built-in modules (node:http, node:crypto, node:fs, etc.).

   Security & contract highlights:
   - Validates configuration at startup and refuses to run on bad config.
   - Binds loopback (127.0.0.1) by default; never runs without DN_PASSWORD.
   - Authenticates EVERY data and mutation endpoint, including Plaid Link-token
     creation, with timing-safe password check, login throttling, HttpOnly
     SameSite=Strict cookies (+ Secure behind HTTPS), CSRF token, expiry, and
     logout.
   - Static allowlist serves ONLY kit/app/web/ shell assets; data/config/secret
     files are never served.
   - Uses DNMath (web/math.js) directly — one shared formula for server, UI,
     CLI, and tests.
   - Serialized atomic writes + audit log on every mutation. */
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { loadDefaultEnv, validateConfig, redactText, publicConfigSummary } from './config.mjs';
import {
  withDataLock,
  readAllState,
  atomicWriteJson,
  appendAudit,
  readAudit,
  mergeBankFactsAndAnnotations,
  seedDemoIfEmpty,
  sanitizePlaidItemsForView,
  computeOverallBalanceFreshness,
  defaultBooks,
  defaultAnnotations
} from './storage.mjs';
import { createPlaidClient } from './plaid.mjs';
import {
  exchangePublicTokenAndConnect,
  markItemReconnected,
  syncAllItems,
  disconnectPlaidItem,
  DuplicateItemError
} from './sync.mjs';
import { refreshBalancesRealtime } from './balance-refresh.mjs';

const require = createRequire(import.meta.url);
const DNMath = require('./web/math.js');

const APP_DIR = path.dirname(fileURLToPath(import.meta.url));
const KIT_ROOT = path.resolve(APP_DIR, '..');
const WEB_DIR = path.join(APP_DIR, 'web');
const DEMO_SEED_DIR = path.join(KIT_ROOT, 'demo', 'seed');

const STATIC_ALLOWLIST = new Map([
  ['/', { file: 'index.html', mime: 'text/html; charset=utf-8', isConnect: false }],
  ['/index.html', { file: 'index.html', mime: 'text/html; charset=utf-8', isConnect: false }],
  ['/connect.html', { file: 'connect.html', mime: 'text/html; charset=utf-8', isConnect: true }],
  ['/styles.css', { file: 'styles.css', mime: 'text/css; charset=utf-8', isConnect: false }],
  ['/app.js', { file: 'app.js', mime: 'text/javascript; charset=utf-8', isConnect: false }],
  ['/math.js', { file: 'math.js', mime: 'text/javascript; charset=utf-8', isConnect: false }],
  ['/manifest.webmanifest', { file: 'manifest.webmanifest', mime: 'application/manifest+json; charset=utf-8', isConnect: false }],
  ['/apple-touch-icon.png', { file: 'apple-touch-icon.png', mime: 'image/png', isConnect: false }],
  ['/icon-192.png', { file: 'icon-192.png', mime: 'image/png', isConnect: false }],
  ['/icon-512.png', { file: 'icon-512.png', mime: 'image/png', isConnect: false }],
  ['/icon-maskable-512.png', { file: 'icon-maskable-512.png', mime: 'image/png', isConnect: false }]
]);

const SESSION_IDLE_MS = 24 * 60 * 60 * 1000;
const SESSION_MAX_MS = 7 * 24 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILS = 5;
const HANDOFF_TTL_MS = 30 * 60 * 1000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;

function sha256(str) {
  return crypto.createHash('sha256').update(String(str)).digest();
}

function timingSafePasswordMatch(candidate, expected) {
  const a = sha256(candidate);
  const b = sha256(expected);
  return crypto.timingSafeEqual(a, b);
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function getClientIp(req) {
  const remote = req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : '127.0.0.1';
  // Trust proxy headers only when the direct peer is loopback (reverse proxy on same host).
  // Never trust X-Real-IP (forwarded unchanged by proxies like Caddy). Use only the LAST
  // entry in X-Forwarded-For (overwritten/appended by the trusted local proxy — never the
  // first client-spoofable entry).
  const isLocalPeer = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  if (isLocalPeer) {
    const xff = req.headers['x-forwarded-for'];
    if (xff) {
      const parts = String(xff).split(',').map(s => s.trim()).filter(Boolean);
      if (parts.length > 0) return parts[parts.length - 1];
    }
  }
  return remote;
}

function isRequestHttps(req, config) {
  if (config.cookieSecure === 'always') return true;
  if (config.cookieSecure === 'never') return false;
  if (req.socket && req.socket.encrypted) return true;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https';
}

function baseSecurityHeaders(isConnectPage = false) {
  const csp = isConnectPage
    ? "default-src 'self'; script-src 'self' 'unsafe-inline' https://cdn.plaid.com; frame-src https://cdn.plaid.com https://*.plaid.com; connect-src 'self' https://*.plaid.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://*.plaid.com; base-uri 'self'; form-action 'self'"
    : "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";
  return {
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    'content-security-policy': csp
  };
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    ...baseSecurityHeaders(false),
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let bytes = 0;
    const chunks = [];
    req.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('Invalid JSON request body'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function cleanOptionalUrl(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const u = new URL(s);
  if (u.protocol !== 'https:') throw Object.assign(new Error('URL must use https://'), { statusCode: 400 });
  return u.toString();
}

function cleanDate(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const s = String(raw).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    throw Object.assign(new Error(`Invalid YYYY-MM-DD date: ${s}`), { statusCode: 400 });
  }
  return s;
}

function cleanNonNegNumber(raw, fieldName) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw Object.assign(new Error(`${fieldName} must be a non-negative number`), { statusCode: 400 });
  }
  return Math.round(n * 100) / 100;
}

function makeEditStamp(actor, actorType) {
  return {
    by: String(actor || (actorType === 'agent' ? 'agent' : 'owner')),
    actorType: actorType === 'agent' ? 'agent' : 'human',
    at: new Date().toISOString()
  };
}

export function createDailyNumberServer(config, opts = {}) {
  const plaidClientFactory = opts.plaidClientFactory || (cfg => createPlaidClient(cfg));
  const sessions = new Map();       // token -> { createdAt, lastSeenAt, expiresAt, csrfToken }
  const loginAttempts = new Map();  // ip -> { fails: [timestamps] }
  const handoffs = new Map();       // id -> { id, mode, itemId, status, createdAt, expiresAt, result }
  let balanceRefreshInFlight = false;

  function pruneMaps() {
    const now = Date.now();
    for (const [tok, sess] of sessions) {
      if (now > sess.expiresAt || now - sess.createdAt > SESSION_MAX_MS) sessions.delete(tok);
    }
    for (const [ip, rec] of loginAttempts) {
      rec.fails = rec.fails.filter(ts => now - ts < LOGIN_WINDOW_MS);
      if (rec.fails.length === 0) loginAttempts.delete(ip);
    }
    for (const [id, h] of handoffs) {
      if (now > h.expiresAt) handoffs.delete(id);
    }
  }
  const pruneTimer = setInterval(pruneMaps, 5 * 60 * 1000);
  pruneTimer.unref();

  function getSession(req) {
    const cookies = parseCookies(req);
    const token = cookies.dn_session;
    if (!token) return null;
    const sess = sessions.get(token);
    if (!sess) return null;
    const now = Date.now();
    if (now > sess.expiresAt || now - sess.createdAt > SESSION_MAX_MS) {
      sessions.delete(token);
      return null;
    }
    sess.lastSeenAt = now;
    sess.expiresAt = Math.min(sess.createdAt + SESSION_MAX_MS, now + SESSION_IDLE_MS);
    return { token, ...sess };
  }

  function requireAuth(req, res) {
    const sess = getSession(req);
    if (!sess) {
      sendJson(res, 401, { error: 'Authentication required' });
      return null;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const hdrCsrf = String(req.headers['x-csrf-token'] || '');
      if (!hdrCsrf || hdrCsrf !== sess.csrfToken) {
        sendJson(res, 403, { error: 'Invalid or missing CSRF token' });
        return null;
      }
    }
    return sess;
  }

  async function computeMergedState(overrideDate = null, overrideTz = null) {
    const { books, bankFacts, annotations, plaidState } = await readAllState(config.dataDir);
    const merged = mergeBankFactsAndAnnotations(books, bankFacts, annotations, plaidState);
    const tz = overrideTz || config.timezone;
    const today = overrideDate || DNMath.todayInTimezone(tz);
    const formula = DNMath.computeDailyNumber(merged, { today, timezone: tz });
    const items = sanitizePlaidItemsForView(plaidState, bankFacts);
    const balanceFreshness = computeOverallBalanceFreshness(bankFacts.syncStatus || {}, merged.accounts);
    const syncStatus = { ...(bankFacts.syncStatus || {}), balanceFreshness };
    return { books, bankFacts, syncStatus, balanceFreshness, annotations, merged, formula, items };
  }

  async function applyBookEdit(body) {
    const op = String(body.op || '').trim();
    const actorType = body.actorType === 'agent' ? 'agent' : 'human';
    const actor = String(body.actor || (actorType === 'agent' ? 'agent' : 'owner')).slice(0, 64);
    const note = body.note ? String(body.note).slice(0, 300) : null;
    const stamp = makeEditStamp(actor, actorType);

    return withDataLock(config.dataDir, async paths => {
      const state = await readAllState(config.dataDir);
      const books = state.books || defaultBooks();
      const annotations = state.annotations || defaultAnnotations();

      let entityType = 'books';
      let entityId = null;
      let before = null;
      let after = null;
      let writeBooks = false;
      let writeAnnotations = false;

      if (op === 'set_cushion') {
        const val = cleanNonNegNumber(body.cushion, 'cushion');
        if (val === null) throw Object.assign(new Error('cushion is required'), { statusCode: 400 });
        before = { cushion: books.cushion };
        books.cushion = val;
        books.cushionLastEdit = stamp;
        books.updatedAt = stamp.at;
        after = { cushion: books.cushion };
        entityType = 'cushion';
        entityId = 'cushion';
        writeBooks = true;
      } else if (op === 'set_payday') {
        const nextDate = cleanDate(body.nextDate);
        if (!nextDate) throw Object.assign(new Error('nextDate (YYYY-MM-DD) is required'), { statusCode: 400 });
        const cadence = String(body.cadence || books.payday?.cadence || 'biweekly').toLowerCase();
        if (!['weekly', 'biweekly', 'semimonthly', 'monthly', 'none'].includes(cadence)) {
          throw Object.assign(new Error('Invalid payday cadence'), { statusCode: 400 });
        }
        before = books.payday ? { ...books.payday } : null;
        books.payday = {
          nextDate,
          cadence,
          ...(Array.isArray(body.daysOfMonth) ? { daysOfMonth: body.daysOfMonth.map(Number) } : {}),
          lastEdit: stamp
        };
        books.updatedAt = stamp.at;
        after = { ...books.payday };
        entityType = 'payday';
        entityId = 'payday';
        writeBooks = true;
      } else if (op === 'upsert_promise') {
        books.promises = books.promises || [];
        const id = body.id ? String(body.id) : `bill-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
        const idx = books.promises.findIndex(p => p.id === id);
        const existing = idx >= 0 ? books.promises[idx] : null;
        const name = String(body.name || (existing && existing.name) || '').trim();
        if (!name) throw Object.assign(new Error('Bill name is required'), { statusCode: 400 });
        const amount = body.amount !== undefined ? cleanNonNegNumber(body.amount, 'amount') : (existing ? existing.amount : null);
        if (amount === null) throw Object.assign(new Error('Bill amount is required'), { statusCode: 400 });
        const dueDate = body.dueDate !== undefined ? cleanDate(body.dueDate) : (existing ? existing.dueDate : null);
        const dueDay = body.dueDay !== undefined
          ? (body.dueDay === null || body.dueDay === '' ? null : Math.max(1, Math.min(31, Number(body.dueDay))))
          : (existing ? existing.dueDay : null);
        const cadence = String(body.cadence || (existing && existing.cadence) || (dueDay ? 'monthly' : 'dated')).toLowerCase();
        const payUrl = body.payUrl !== undefined ? cleanOptionalUrl(body.payUrl) : (existing ? existing.payUrl : null);
        const todayStr = DNMath.todayInTimezone(config.timezone);
        const startDate = body.startDate !== undefined
          ? cleanDate(body.startDate)
          : (existing && existing.startDate ? existing.startDate : (!existing ? (dueDate || todayStr) : null));

        before = existing ? structuredClone(existing) : null;
        const updated = {
          ...(existing || { id, status: 'active', paidMarks: [], createdAt: stamp.at }),
          id,
          name,
          amount,
          dueDate,
          dueDay,
          cadence,
          startDate,
          category: String(body.category || (existing && existing.category) || 'bills'),
          variable: body.variable !== undefined ? Boolean(body.variable) : Boolean(existing && existing.variable),
          payFromAccountId: body.payFromAccountId !== undefined ? (body.payFromAccountId || null) : (existing ? existing.payFromAccountId || null : null),
          payUrl,
          note: body.itemNote !== undefined ? String(body.itemNote) : (existing ? existing.note || '' : ''),
          status: body.status || (existing && existing.status) || 'active',
          lastEdit: stamp
        };
        if (idx >= 0) books.promises[idx] = updated;
        else books.promises.push(updated);
        books.updatedAt = stamp.at;
        after = structuredClone(updated);
        entityType = 'promise';
        entityId = id;
        writeBooks = true;
      } else if (op === 'mark_obligation_paid') {
        const rawKind = String(body.kind || '').trim().toLowerCase();
        const kind = rawKind === 'account' ? 'credit_card' : rawKind;
        const cycle = cleanDate(body.cycle);
        const paidDate = cleanDate(body.paidDate) || DNMath.todayInTimezone(config.timezone);
        if (!cycle) throw Object.assign(new Error('cycle (YYYY-MM-DD) is required'), { statusCode: 400 });

        if (kind === 'promise') {
          const id = String(body.id || '').trim();
          if (!id) throw Object.assign(new Error('id is required'), { statusCode: 400 });
          const item = (books.promises || []).find(p => p.id === id);
          if (!item) throw Object.assign(new Error(`Bill not found: ${id}`), { statusCode: 404 });
          before = structuredClone(item);
          item.paidMarks = Array.isArray(item.paidMarks) ? item.paidMarks : [];
          if (!item.paidMarks.some(m => m && m.cycle === cycle)) {
            item.paidMarks.push({ cycle, date: paidDate, by: actor, actorType });
          }
          item.lastEdit = stamp;
          books.updatedAt = stamp.at;
          after = structuredClone(item);
          entityType = 'promise';
          entityId = id;
          writeBooks = true;
        } else if (kind === 'credit_card') {
          const rawId = String(body.accountId || body.id || '').trim();
          const accountId = rawId.replace(/^cc-pay-/, '');
          if (!accountId) throw Object.assign(new Error('accountId or id is required'), { statusCode: 400 });
          const bankAccounts = (state.bankFacts && Array.isArray(state.bankFacts.accounts)) ? state.bankFacts.accounts : [];
          annotations.accounts = annotations.accounts || {};
          const knownAccount = bankAccounts.some(a => a && a.id === accountId) || Boolean(annotations.accounts[accountId]);
          if (!knownAccount) throw Object.assign(new Error(`Account not found: ${accountId}`), { statusCode: 404 });
          const existing = annotations.accounts[accountId] || {};
          before = structuredClone(existing);
          const next = { ...existing };
          next.paidMarks = Array.isArray(next.paidMarks) ? [...next.paidMarks] : [];
          if (!next.paidMarks.some(m => m && m.cycle === cycle)) {
            next.paidMarks.push({ cycle, date: paidDate, by: actor, actorType });
          }
          next.lastEdit = stamp;
          annotations.accounts[accountId] = next;
          after = structuredClone(next);
          entityType = 'account_annotation';
          entityId = accountId;
          writeAnnotations = true;
        } else if (kind === 'debt') {
          const id = String(body.id || '').trim();
          if (!id) throw Object.assign(new Error('id is required'), { statusCode: 400 });
          const item = (books.debts || []).find(d => d.id === id);
          if (!item) throw Object.assign(new Error(`Debt not found: ${id}`), { statusCode: 404 });
          before = structuredClone(item);
          item.paidMarks = Array.isArray(item.paidMarks) ? item.paidMarks : [];
          if (!item.paidMarks.some(m => m && m.cycle === cycle)) {
            item.paidMarks.push({ cycle, date: paidDate, by: actor, actorType });
          }
          item.lastEdit = stamp;
          books.updatedAt = stamp.at;
          after = structuredClone(item);
          entityType = 'debt';
          entityId = id;
          writeBooks = true;
        } else {
          throw Object.assign(new Error('kind must be promise, credit_card, or debt'), { statusCode: 400 });
        }
      } else if (op === 'mark_promise_paid') {
        const id = String(body.id || '');
        const cycle = cleanDate(body.cycle);
        if (!id || !cycle) throw Object.assign(new Error('id and cycle (YYYY-MM-DD) are required'), { statusCode: 400 });
        const item = (books.promises || []).find(p => p.id === id);
        if (!item) throw Object.assign(new Error(`Bill not found: ${id}`), { statusCode: 404 });
        before = structuredClone(item);
        item.paidMarks = item.paidMarks || [];
        if (!item.paidMarks.some(m => m.cycle === cycle)) {
          item.paidMarks.push({ cycle, date: cleanDate(body.paidDate) || DNMath.todayInTimezone(config.timezone), by: actor, actorType });
        }
        item.lastEdit = stamp;
        books.updatedAt = stamp.at;
        after = structuredClone(item);
        entityType = 'promise';
        entityId = id;
        writeBooks = true;
      } else if (op === 'retire_promise') {
        const id = String(body.id || '');
        const item = (books.promises || []).find(p => p.id === id);
        if (!item) throw Object.assign(new Error(`Bill not found: ${id}`), { statusCode: 404 });
        before = structuredClone(item);
        item.status = 'retired';
        item.retiredAt = DNMath.todayInTimezone(config.timezone);
        item.lastEdit = stamp;
        books.updatedAt = stamp.at;
        after = structuredClone(item);
        entityType = 'promise';
        entityId = id;
        writeBooks = true;
      } else if (op === 'upsert_debt') {
        books.debts = books.debts || [];
        const id = body.id ? String(body.id) : `debt-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
        const idx = books.debts.findIndex(d => d.id === id);
        const existing = idx >= 0 ? books.debts[idx] : null;
        const name = String(body.name || (existing && existing.name) || '').trim();
        if (!name) throw Object.assign(new Error('Debt name is required'), { statusCode: 400 });
        const balance = body.balance !== undefined ? cleanNonNegNumber(body.balance, 'balance') : (existing ? existing.balance : 0);
        const monthlyPayment = body.monthlyPayment !== undefined ? cleanNonNegNumber(body.monthlyPayment, 'monthlyPayment') : (existing ? existing.monthlyPayment : 0);
        const nextDue = body.nextDue !== undefined ? cleanDate(body.nextDue) : (existing ? existing.nextDue : null);
        const payUrl = body.payUrl !== undefined ? cleanOptionalUrl(body.payUrl) : (existing ? existing.payUrl : null);
        const todayStr = DNMath.todayInTimezone(config.timezone);
        const startDate = body.startDate !== undefined
          ? cleanDate(body.startDate)
          : (existing && existing.startDate ? existing.startDate : (!existing ? (nextDue || todayStr) : null));

        before = existing ? structuredClone(existing) : null;
        const updated = {
          ...(existing || { id, status: 'active', original: balance, paidMarks: [], createdAt: stamp.at }),
          id,
          name,
          balance,
          original: body.original !== undefined ? cleanNonNegNumber(body.original, 'original') : (existing ? existing.original : balance),
          monthlyPayment: monthlyPayment || 0,
          nextDue,
          dueDay: body.dueDay !== undefined ? (body.dueDay ? Number(body.dueDay) : null) : (existing ? existing.dueDay || null : null),
          startDate,
          payFromAccountId: body.payFromAccountId !== undefined ? (body.payFromAccountId || null) : (existing ? existing.payFromAccountId || null : null),
          payUrl,
          note: body.itemNote !== undefined ? String(body.itemNote) : (existing ? existing.note || '' : ''),
          status: body.status || (existing && existing.status) || 'active',
          lastEdit: stamp
        };
        if (idx >= 0) books.debts[idx] = updated;
        else books.debts.push(updated);
        books.updatedAt = stamp.at;
        after = structuredClone(updated);
        entityType = 'debt';
        entityId = id;
        writeBooks = true;
      } else if (op === 'payoff_debt') {
        const id = String(body.id || '');
        const item = (books.debts || []).find(d => d.id === id);
        if (!item) throw Object.assign(new Error(`Debt not found: ${id}`), { statusCode: 404 });
        before = structuredClone(item);
        item.status = 'paid';
        item.balance = 0;
        item.retiredAt = DNMath.todayInTimezone(config.timezone);
        item.lastEdit = stamp;
        books.updatedAt = stamp.at;
        after = structuredClone(item);
        entityType = 'debt';
        entityId = id;
        writeBooks = true;
      } else if (op === 'upsert_income') {
        books.income = books.income || [];
        const id = body.id ? String(body.id) : `inc-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
        const idx = books.income.findIndex(i => i.id === id);
        const existing = idx >= 0 ? books.income[idx] : null;
        const name = String(body.name || (existing && existing.name) || '').trim();
        if (!name) throw Object.assign(new Error('Income name is required'), { statusCode: 400 });
        const amount = body.amount !== undefined ? cleanNonNegNumber(body.amount, 'amount') : (existing ? existing.amount : 0);
        const nextDate = body.nextDate !== undefined ? cleanDate(body.nextDate) : (existing ? existing.nextDate : null);
        before = existing ? structuredClone(existing) : null;
        const updated = {
          ...(existing || { id, status: 'active' }),
          id,
          name,
          amount: amount || 0,
          nextDate,
          cadence: String(body.cadence || (existing && existing.cadence) || 'biweekly'),
          status: body.status || (existing && existing.status) || 'active',
          lastEdit: stamp
        };
        if (idx >= 0) books.income[idx] = updated;
        else books.income.push(updated);
        books.updatedAt = stamp.at;
        after = structuredClone(updated);
        entityType = 'income';
        entityId = id;
        writeBooks = true;
      } else if (op === 'remove_income') {
        const id = String(body.id || '');
        const item = (books.income || []).find(i => i.id === id);
        if (!item) throw Object.assign(new Error(`Income not found: ${id}`), { statusCode: 404 });
        before = structuredClone(item);
        item.status = 'retired';
        item.lastEdit = stamp;
        books.updatedAt = stamp.at;
        after = structuredClone(item);
        entityType = 'income';
        entityId = id;
        writeBooks = true;
      } else if (op === 'update_account_settings') {
        const accountId = String(body.accountId || '').trim();
        if (!accountId) throw Object.assign(new Error('accountId is required'), { statusCode: 400 });
        annotations.accounts = annotations.accounts || {};
        const existing = annotations.accounts[accountId] || {};
        before = structuredClone(existing);
        const next = { ...existing };
        if (body.nickname !== undefined) next.nickname = body.nickname ? String(body.nickname).trim() : null;
        if (typeof body.includeInCash === 'boolean') next.includeInCash = body.includeInCash;
        if (body.paymentMode !== undefined) {
          const pm = String(body.paymentMode).toLowerCase();
          if (!['statement', 'minimum', 'custom'].includes(pm)) {
            throw Object.assign(new Error('paymentMode must be statement, minimum, or custom'), { statusCode: 400 });
          }
          next.paymentMode = pm;
        }
        if (body.statementBalance !== undefined) next.statementBalance = cleanNonNegNumber(body.statementBalance, 'statementBalance');
        if (body.minimumPayment !== undefined) next.minimumPayment = cleanNonNegNumber(body.minimumPayment, 'minimumPayment');
        if (body.customPayment !== undefined) next.customPayment = cleanNonNegNumber(body.customPayment, 'customPayment');
        if (body.nextDue !== undefined) next.nextDue = cleanDate(body.nextDue);
        if (body.dueDay !== undefined) next.dueDay = body.dueDay ? Math.max(1, Math.min(31, Number(body.dueDay))) : null;
        if (body.startDate !== undefined) {
          next.startDate = cleanDate(body.startDate);
        } else if (!next.startDate && (next.dueDay != null || next.nextDue)) {
          const todayStr = DNMath.todayInTimezone(config.timezone);
          const firstOfMonth = `${todayStr.slice(0, 7)}-01`;
          next.startDate = next.nextDue || firstOfMonth;
        }
        if (body.payFromAccountId !== undefined) next.payFromAccountId = body.payFromAccountId || null;
        if (body.payUrl !== undefined) next.payUrl = cleanOptionalUrl(body.payUrl);
        if (body.itemNote !== undefined) next.note = String(body.itemNote);
        if (body.markPaidCycle) {
          const cyc = cleanDate(body.markPaidCycle);
          next.paidMarks = Array.isArray(next.paidMarks) ? next.paidMarks : [];
          if (!next.paidMarks.some(m => m.cycle === cyc)) {
            next.paidMarks.push({ cycle: cyc, date: DNMath.todayInTimezone(config.timezone), by: actor, actorType });
          }
        }
        next.lastEdit = stamp;
        annotations.accounts[accountId] = next;
        after = structuredClone(next);
        entityType = 'account_annotation';
        entityId = accountId;
        writeAnnotations = true;
      } else if (op === 'annotate_transaction') {
        const txId = String(body.txId || '').trim();
        if (!txId) throw Object.assign(new Error('txId is required'), { statusCode: 400 });
        annotations.transactions = annotations.transactions || {};
        const existing = annotations.transactions[txId] || {};
        before = structuredClone(existing);
        const next = { ...existing };
        if (body.category !== undefined) next.category = String(body.category).trim() || null;
        if (body.subcategory !== undefined) next.subcategory = String(body.subcategory).trim();
        if (body.txNote !== undefined) next.note = String(body.txNote).trim();
        next.lastEdit = stamp;
        annotations.transactions[txId] = next;
        after = structuredClone(next);
        entityType = 'transaction_annotation';
        entityId = txId;
        writeAnnotations = true;
      } else {
        throw Object.assign(new Error(`Unsupported edit operation: ${op}`), { statusCode: 400 });
      }

      if (writeBooks) await atomicWriteJson(paths.books, books, 0o600);
      if (writeAnnotations) await atomicWriteJson(paths.annotations, annotations, 0o600);

      const auditEntry = await appendAudit(config.dataDir, {
        actor,
        actorType,
        action: op,
        entityType,
        entityId,
        before,
        after,
        note
      });

      return { ok: true, audit: auditEntry };
    });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = url.pathname;

      // ---- Public minimal endpoints (zero financial data) ----
      if (pathname === '/api/health' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, app: 'the-daily-number', formulaVersion: '2.0' });
      }

      if (pathname === '/api/auth/status' && req.method === 'GET') {
        const sess = getSession(req);
        return sendJson(res, 200, {
          authenticated: Boolean(sess),
          expiresAt: sess ? new Date(sess.expiresAt).toISOString() : null,
          csrfToken: sess ? sess.csrfToken : null,
          appName: 'The Daily Number',
          currency: config.currency,
          timezone: config.timezone,
          plaidConfigured: config.plaidConfigured,
          plaidEnv: config.plaidConfigured ? config.plaidEnv : 'demo',
          balanceRefreshEnabled: Boolean(config.balanceRefreshEnabled),
          donateUrl: config.donateUrl
        });
      }

      if (pathname === '/api/auth/login' && req.method === 'POST') {
        const ip = getClientIp(req);
        const now = Date.now();
        const rec = loginAttempts.get(ip) || { fails: [] };
        rec.fails = rec.fails.filter(ts => now - ts < LOGIN_WINDOW_MS);
        if (rec.fails.length >= LOGIN_MAX_FAILS) {
          const retrySec = Math.max(1, Math.ceil((LOGIN_WINDOW_MS - (now - rec.fails[0])) / 1000));
          return sendJson(
            res,
            429,
            { error: 'Too many failed login attempts. Please wait and try again.', retryAfterSeconds: retrySec },
            { 'retry-after': String(retrySec) }
          );
        }

        const body = await readJsonBody(req);
        const candidate = typeof body.password === 'string' ? body.password : '';
        if (!candidate || !timingSafePasswordMatch(candidate, config.password)) {
          rec.fails.push(now);
          loginAttempts.set(ip, rec);
          return sendJson(res, 401, { error: 'Invalid password' });
        }

        loginAttempts.delete(ip);
        const token = crypto.randomBytes(32).toString('hex');
        const csrfToken = crypto.randomBytes(24).toString('hex');
        const expiresAt = now + SESSION_IDLE_MS;
        sessions.set(token, { createdAt: now, lastSeenAt: now, expiresAt, csrfToken });

        const cookieParts = [
          `dn_session=${token}`,
          'HttpOnly',
          'SameSite=Strict',
          'Path=/',
          `Max-Age=${Math.floor(SESSION_IDLE_MS / 1000)}`
        ];
        if (isRequestHttps(req, config)) cookieParts.push('Secure');

        return sendJson(
          res,
          200,
          { ok: true, expiresAt: new Date(expiresAt).toISOString(), csrfToken },
          { 'set-cookie': cookieParts.join('; ') }
        );
      }

      if (pathname === '/api/auth/logout' && req.method === 'POST') {
        const sess = getSession(req);
        if (sess) sessions.delete(sess.token);
        const cookieParts = ['dn_session=', 'HttpOnly', 'SameSite=Strict', 'Path=/', 'Max-Age=0'];
        if (isRequestHttps(req, config)) cookieParts.push('Secure');
        return sendJson(res, 200, { ok: true }, { 'set-cookie': cookieParts.join('; ') });
      }

      // ---- Static allowlisted web shell assets ONLY ----
      if (!pathname.startsWith('/api/')) {
        const entry = STATIC_ALLOWLIST.get(pathname);
        if (!entry || (req.method !== 'GET' && req.method !== 'HEAD')) {
          res.writeHead(404, { ...baseSecurityHeaders(false), 'content-type': 'text/plain; charset=utf-8' });
          return res.end('Not found');
        }
        const resolved = path.resolve(WEB_DIR, entry.file);
        if (!resolved.startsWith(WEB_DIR + path.sep) || !existsSync(resolved)) {
          res.writeHead(404, { ...baseSecurityHeaders(false), 'content-type': 'text/plain; charset=utf-8' });
          return res.end('Not found');
        }
        const content = await fs.readFile(resolved);
        res.writeHead(200, {
          ...baseSecurityHeaders(entry.isConnect),
          'content-type': entry.mime,
          'cache-control': 'no-store'
        });
        return res.end(req.method === 'HEAD' ? undefined : content);
      }

      // ---- Everything below /api/* requires authentication ----
      const sess = requireAuth(req, res);
      if (!sess) return;

      if (pathname === '/api/state' && req.method === 'GET') {
        const { books, bankFacts, syncStatus, balanceFreshness, merged, formula, items } = await computeMergedState();
        const audit = await readAudit(config.dataDir, 30);
        return sendJson(res, 200, {
          config: publicConfigSummary(config),
          donateUrl: config.donateUrl,
          formula,
          books,
          accounts: merged.accounts,
          transactionsCount: merged.transactions.length,
          syncStatus,
          balanceFreshness,
          source: bankFacts.source || 'none',
          plaidItems: items,
          recentAudit: audit
        });
      }

      if (pathname === '/api/snapshot' && req.method === 'GET') {
        const dateParam = url.searchParams.get('date');
        const tzParam = url.searchParams.get('timezone') || config.timezone;
        const fixedDate = dateParam ? cleanDate(dateParam) : DNMath.todayInTimezone(tzParam);
        const { bankFacts, syncStatus, balanceFreshness, formula, items } = await computeMergedState(fixedDate, tzParam);
        return sendJson(res, 200, {
          snapshotAt: new Date().toISOString(),
          fixedDate,
          timezone: tzParam,
          currency: config.currency,
          source: bankFacts.source || 'none',
          balanceRefreshEnabled: Boolean(config.balanceRefreshEnabled),
          syncStatus,
          balanceFreshness,
          plaidItems: items,
          formula
        });
      }

      if (pathname === '/api/books' && req.method === 'GET') {
        const { books } = await readAllState(config.dataDir);
        return sendJson(res, 200, books);
      }

      if (pathname === '/api/books/edit' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = await applyBookEdit(body);
        const { formula } = await computeMergedState();
        return sendJson(res, 200, { ...result, formula });
      }

      if (pathname === '/api/transactions/annotate' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = await applyBookEdit({ ...body, op: 'annotate_transaction' });
        return sendJson(res, 200, result);
      }

      if (pathname === '/api/register' && req.method === 'GET') {
        const { bankFacts, merged } = await computeMergedState();
        const accountId = url.searchParams.get('account');
        const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit') || 300), 2000));
        let txs = merged.transactions;
        if (accountId && accountId !== 'all') {
          txs = txs.filter(t => t.accountId === accountId);
        }
        return sendJson(res, 200, {
          source: bankFacts.source || 'none',
          syncStatus: bankFacts.syncStatus || {},
          total: txs.length,
          transactions: txs.slice(0, limit)
        });
      }

      if (pathname === '/api/audit' && req.method === 'GET') {
        const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit') || 100), 500));
        const entries = await readAudit(config.dataDir, limit);
        return sendJson(res, 200, { count: entries.length, entries });
      }

      // ---- Plaid endpoints (ALL authenticated!) ----
      if (pathname === '/api/plaid/items' && req.method === 'GET') {
        const { bankFacts, plaidState } = await readAllState(config.dataDir);
        const balanceFreshness = computeOverallBalanceFreshness(bankFacts.syncStatus || {}, bankFacts.accounts || []);
        return sendJson(res, 200, {
          plaidConfigured: config.plaidConfigured,
          plaidEnv: config.plaidConfigured ? config.plaidEnv : 'demo',
          balanceRefreshEnabled: Boolean(config.balanceRefreshEnabled),
          items: sanitizePlaidItemsForView(plaidState, bankFacts),
          syncStatus: { ...(bankFacts.syncStatus || {}), balanceFreshness },
          balanceFreshness
        });
      }

      if (pathname === '/api/plaid/handoff' && req.method === 'POST') {
        if (!config.plaidConfigured) {
          return sendJson(res, 400, { error: 'Plaid credentials are not configured (demo mode).' });
        }
        const body = await readJsonBody(req);
        const mode = body.mode === 'update' ? 'update' : 'connect';
        const itemId = mode === 'update' ? String(body.itemId || '') : null;
        if (mode === 'update') {
          const { plaidState } = await readAllState(config.dataDir);
          if (!itemId || !plaidState.items[itemId]) {
            return sendJson(res, 404, { error: `Unknown Plaid Item for update mode: ${itemId}` });
          }
        }
        const id = crypto.randomBytes(16).toString('hex');
        const now = Date.now();
        const ticket = {
          id,
          mode,
          itemId,
          status: 'waiting',
          createdAt: new Date(now).toISOString(),
          expiresAt: now + HANDOFF_TTL_MS,
          result: null
        };
        handoffs.set(id, ticket);
        return sendJson(res, 200, {
          id,
          mode,
          itemId,
          status: 'waiting',
          path: `/connect.html?handoff=${id}`,
          expiresAt: new Date(ticket.expiresAt).toISOString()
        });
      }

      const handoffMatch = pathname.match(/^\/api\/plaid\/handoff\/([a-f0-9]+)$/);
      if (handoffMatch && req.method === 'GET') {
        const ticket = handoffs.get(handoffMatch[1]);
        if (!ticket || Date.now() > ticket.expiresAt) {
          return sendJson(res, 404, { error: 'Handoff session not found or expired' });
        }
        return sendJson(res, 200, {
          id: ticket.id,
          mode: ticket.mode,
          itemId: ticket.itemId,
          status: ticket.status,
          expiresAt: new Date(ticket.expiresAt).toISOString(),
          result: ticket.result
        });
      }

      if (pathname === '/api/plaid/link-token' && req.method === 'POST') {
        if (!config.plaidConfigured) {
          return sendJson(res, 400, { error: 'Plaid credentials are not configured (demo mode).' });
        }
        const body = await readJsonBody(req);
        const mode = body.mode === 'update' ? 'update' : 'connect';
        let accessToken = null;
        if (mode === 'update') {
          const itemId = String(body.itemId || '');
          const { plaidState } = await readAllState(config.dataDir);
          const item = plaidState.items && plaidState.items[itemId];
          if (!item) return sendJson(res, 404, { error: `Unknown Plaid Item: ${itemId}` });
          accessToken = item.accessToken;
        }
        const client = plaidClientFactory(config);
        const resp = await client.createLinkToken({
          clientUserId: 'daily-number-owner',
          accessToken
        });
        return sendJson(res, 200, {
          linkToken: resp.link_token,
          expiration: resp.expiration,
          mode,
          plaidEnv: config.plaidEnv
        });
      }

      if (pathname === '/api/plaid/exchange' && req.method === 'POST') {
        if (!config.plaidConfigured) {
          return sendJson(res, 400, { error: 'Plaid credentials are not configured.' });
        }
        const body = await readJsonBody(req);
        const client = plaidClientFactory(config);
        const handoffId = body.handoffId ? String(body.handoffId) : null;

        if (body.mode === 'update') {
          const itemId = String(body.itemId || '');
          if (!itemId) return sendJson(res, 400, { error: 'itemId is required for update mode' });
          const syncRes = await markItemReconnected({
            config,
            plaidClient: client,
            itemId,
            actor: 'owner',
            actorType: 'human'
          });
          if (handoffId && handoffs.has(handoffId)) {
            const h = handoffs.get(handoffId);
            h.status = 'completed';
            h.result = { mode: 'update', itemId, ok: syncRes.ok };
          }
          return sendJson(res, 200, { ok: true, mode: 'update', itemId, sync: syncRes });
        }

        if (!body.publicToken) {
          return sendJson(res, 400, { error: 'publicToken is required' });
        }
        try {
          const resObj = await exchangePublicTokenAndConnect({
            config,
            plaidClient: client,
            publicToken: String(body.publicToken),
            institution: body.institution || {},
            accountsMeta: Array.isArray(body.accounts) ? body.accounts : [],
            allowDuplicate: Boolean(body.allowDuplicate),
            actor: 'owner',
            actorType: 'human'
          });
          if (handoffId && handoffs.has(handoffId)) {
            const h = handoffs.get(handoffId);
            h.status = 'completed';
            h.result = { mode: 'connect', itemId: resObj.itemId, institutionName: resObj.institutionName };
          }
          return sendJson(res, 200, { ok: true, ...resObj });
        } catch (err) {
          if (err instanceof DuplicateItemError) {
            return sendJson(res, 409, {
              error: err.message,
              code: 'DUPLICATE_ITEM',
              existingItemId: err.existingItem.itemId
            });
          }
          throw err;
        }
      }

      if (pathname === '/api/plaid/sync' && req.method === 'POST') {
        if (!config.plaidConfigured) {
          return sendJson(res, 400, { error: 'Plaid is not configured (demo mode).' });
        }
        const body = await readJsonBody(req);
        const client = plaidClientFactory(config);
        const result = await syncAllItems({
          config,
          plaidClient: client,
          onlyItemId: body.itemId ? String(body.itemId) : null
        });
        return sendJson(res, result.ok ? 200 : 207, result);
      }

      // ON-DEMAND ONLY real-time balance refresh (user-triggered UI / CLI / API ONLY; never called on timer)
      if (pathname === '/api/plaid/balance-refresh' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (!config.balanceRefreshEnabled || !config.plaidConfigured) {
          const disabledRes = await refreshBalancesRealtime({ config, plaidClient: null });
          return sendJson(res, 200, disabledRes);
        }
        if (balanceRefreshInFlight) {
          return sendJson(res, 409, {
            ok: false,
            status: 'in_progress',
            code: 'BALANCE_REFRESH_IN_PROGRESS',
            error: 'A real-time balance refresh is already in progress. Please wait for it to finish.'
          });
        }
        balanceRefreshInFlight = true;
        try {
          const client = plaidClientFactory(config);
          const result = await refreshBalancesRealtime({
            config,
            plaidClient: client,
            onlyItemId: body.itemId ? String(body.itemId) : null,
            actor: String(body.actor || 'owner').slice(0, 64),
            actorType: body.actorType === 'agent' ? 'agent' : 'human'
          });
          if (result.status === 'not_found') {
            return sendJson(res, 404, { ...result, error: result.message });
          }
          if (result.status === 'not_enabled' || result.status === 'no_items') {
            return sendJson(res, 200, result);
          }
          const { formula, syncStatus, balanceFreshness } = await computeMergedState();
          return sendJson(res, result.ok ? 200 : 207, {
            ...result,
            syncStatus,
            balanceFreshness,
            formula
          });
        } finally {
          balanceRefreshInFlight = false;
        }
      }

      const disconnectMatch = pathname.match(/^\/api\/plaid\/items\/([^/]+)\/disconnect$/);
      if (disconnectMatch && req.method === 'POST') {
        const itemId = decodeURIComponent(disconnectMatch[1]);
        const body = await readJsonBody(req);
        const client = plaidClientFactory(config);
        const result = await disconnectPlaidItem({
          config,
          plaidClient: client,
          itemId,
          actor: String(body.actor || 'owner'),
          actorType: body.actorType === 'agent' ? 'agent' : 'human'
        });
        return sendJson(res, 200, result);
      }

      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      const code = err && Number.isInteger(err.statusCode) ? err.statusCode : 500;
      const safeMessage = redactText(err && err.message ? err.message : 'Internal server error', config);
      if (code >= 500) {
        console.error(`[server] ${req.method} ${req.url} -> ${code}: ${safeMessage}`);
      }
      if (!res.headersSent) {
        sendJson(res, code, { error: safeMessage });
      }
    }
  });

  // Optional background polling loop (ONLY when Plaid configured and SYNC_INTERVAL > 0)
  let syncTimer = null;
  if (config.plaidConfigured && config.syncIntervalSeconds > 0 && !opts.disableBackgroundSync) {
    syncTimer = setInterval(() => {
      syncAllItems({ config, plaidClient: plaidClientFactory(config) }).catch(err => {
        console.error(`[sync] background poll failed: ${redactText(err.message || String(err), config)}`);
      });
    }, config.syncIntervalSeconds * 1000);
    syncTimer.unref();
  }

  server.on('close', () => {
    clearInterval(pruneTimer);
    if (syncTimer) clearInterval(syncTimer);
  });

  return server;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  loadDefaultEnv(KIT_ROOT);
  const validated = validateConfig(process.env);
  if (!validated.ok) {
    console.error('The Daily Number refused to start — invalid configuration:');
    for (const err of validated.errors) console.error(`  - ${err}`);
    process.exit(1);
  }
  const config = validated.config;

  if (process.argv.includes('--seed-demo')) {
    const seeded = await seedDemoIfEmpty(config.dataDir, DEMO_SEED_DIR);
    console.log(seeded.seeded ? `Demo seed initialized in ${config.dataDir}` : `Data dir already initialized (${config.dataDir}); skipped demo seed.`);
  }

  if (!config.isLoopback) {
    console.warn(`WARNING: BIND_ADDRESS is set to non-loopback "${config.bindAddress}". Keep the app behind TLS/HTTPS.`);
  }

  const server = createDailyNumberServer(config);
  server.listen(config.port, config.bindAddress, () => {
    const summary = publicConfigSummary(config);
    console.log(
      `The Daily Number listening on http://${summary.bindAddress}:${summary.port} ` +
      `(mode=${summary.plaidEnv}, tz=${summary.timezone}, sync=${summary.syncInterval}, balanceRefresh=${summary.balanceRefreshEnabled ? 'on' : 'off'})`
    );
  });

  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      server.close(() => process.exit(0));
    });
  }
}
