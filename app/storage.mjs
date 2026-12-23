/* The Daily Number — serialized, atomic file storage & audit log.
   Zero dependencies.

   Guarantees:
   - Every write uses atomic write-temp -> fsync -> rename so partial files
     never land on disk.
   - An in-process FIFO queue plus a cross-process exclusive lockfile (.lock)
     serializes mutations across the web server, sync runner, and CLI.
   - Imported bank facts (bank-facts.json) are stored separately from user/agent
     annotations (annotations.json) and books (books.json), so Plaid sync never
     erases a human or agent edit.
   - Sensitive token/cursor state lives in plaid-state.json (mode 0600) and is
     updated inside the same lock acquisition as bank-facts.json.
   - Every bookkeeping/annotation mutation appends actor, actorType, timestamp,
     and before/after values to bounded audit.jsonl. */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';

const MAX_AUDIT_LINES = 5000;
const LOCK_STALE_MS = 30_000;
const LOCK_TIMEOUT_MS = 15_000;

const queues = new Map();

export function dataPaths(dataDir) {
  return {
    root: dataDir,
    lock: path.join(dataDir, '.lock'),
    books: path.join(dataDir, 'books.json'),
    bankFacts: path.join(dataDir, 'bank-facts.json'),
    annotations: path.join(dataDir, 'annotations.json'),
    plaidState: path.join(dataDir, 'plaid-state.json'),
    audit: path.join(dataDir, 'audit.jsonl')
  };
}

export function defaultBooks() {
  return {
    schemaVersion: 2,
    cushion: 0,
    payday: { nextDate: null, cadence: 'biweekly' },
    promises: [],
    debts: [],
    goals: [],
    income: [],
    updatedAt: null
  };
}

export function defaultBalanceFreshness() {
  return {
    source: 'cached',
    updatedAt: null,
    lastRealtimeRefreshAt: null,
    productAvailable: true,
    productUnavailableCode: null,
    productUnavailableReason: null,
    productUnavailableAt: null,
    lastError: null
  };
}

export function computeOverallBalanceFreshness(syncStatus = {}, accounts = []) {
  const prev = (syncStatus && syncStatus.balanceFreshness) || defaultBalanceFreshness();
  const itemEntries = Object.values((syncStatus && syncStatus.items) || {}).filter(
    s => s && s.status !== 'disconnected'
  );

  let source = 'cached';
  let updatedAt = syncStatus.underlyingDataFreshnessAt || syncStatus.lastSuccessfulSyncAt || null;

  if (itemEntries.length > 0) {
    const sources = itemEntries.map(s => (s.balanceSource === 'realtime' ? 'realtime' : 'cached'));
    const allRealtime = sources.every(s => s === 'realtime');
    const anyRealtime = sources.some(s => s === 'realtime');
    source = allRealtime ? 'realtime' : anyRealtime ? 'mixed' : 'cached';

    const times = itemEntries
      .map(s => s.balanceUpdatedAt || s.underlyingDataFreshnessAt || s.lastSuccessfulSyncAt || null)
      .filter(Boolean)
      .sort();
    if (times.length > 0) updatedAt = times[0]; // Conservative: oldest active item timestamp
  } else if (Array.isArray(accounts) && accounts.length > 0) {
    const sources = accounts.map(a => (a && a.balanceSource === 'realtime' ? 'realtime' : 'cached'));
    const allRealtime = sources.every(s => s === 'realtime');
    const anyRealtime = sources.some(s => s === 'realtime');
    source = allRealtime ? 'realtime' : anyRealtime ? 'mixed' : 'cached';
    const times = accounts.map(a => a && a.balancesUpdatedAt).filter(Boolean).sort();
    if (times.length > 0 && !updatedAt) updatedAt = times[0];
  }

  return {
    ...defaultBalanceFreshness(),
    ...prev,
    source,
    updatedAt
  };
}

export function defaultBankFacts() {
  return {
    schemaVersion: 2,
    source: 'none',
    accounts: [],
    transactions: [],
    syncStatus: {
      lastAttemptAt: null,
      lastSuccessfulSyncAt: null,
      underlyingDataFreshnessAt: null,
      balanceFreshness: defaultBalanceFreshness(),
      lastError: null,
      items: {}
    }
  };
}

export function defaultAnnotations() {
  return {
    schemaVersion: 2,
    accounts: {},
    transactions: {}
  };
}

export function defaultPlaidState() {
  return {
    schemaVersion: 2,
    items: {}
  };
}

export async function ensureDataDir(dataDir) {
  await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
}

export async function atomicWriteJson(filePath, data, mode = 0o600) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  const payload = JSON.stringify(data, null, 2) + '\n';
  const fh = await fs.open(tmpPath, 'w', mode);
  try {
    await fh.writeFile(payload, 'utf8');
    await fh.sync();
  } finally {
    await fh.close();
  }
  await fs.rename(tmpPath, filePath);
}

async function readJsonOrDefault(filePath, fallbackFn) {
  if (!existsSync(filePath)) return fallbackFn();
  const raw = await fs.readFile(filePath, 'utf8');
  return JSON.parse(raw);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

async function acquireFileLock(lockPath) {
  const start = Date.now();
  const token = `${process.pid}:${crypto.randomBytes(6).toString('hex')}`;
  while (true) {
    try {
      const fh = await fs.open(lockPath, 'wx', 0o600);
      try {
        await fh.writeFile(JSON.stringify({ pid: process.pid, token, acquiredAt: Date.now() }), 'utf8');
        await fh.sync();
      } finally {
        await fh.close();
      }
      return token;
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
      // Check if existing lock is stale
      try {
        const raw = await fs.readFile(lockPath, 'utf8');
        const info = JSON.parse(raw);
        const age = Date.now() - Number(info.acquiredAt || 0);
        if (age > LOCK_STALE_MS || (info.pid && !isPidAlive(Number(info.pid)))) {
          await fs.unlink(lockPath).catch(() => {});
          continue;
        }
      } catch {
        // Lock file may be mid-write or already removed; retry shortly
        const st = await fs.stat(lockPath).catch(() => null);
        if (st && Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          await fs.unlink(lockPath).catch(() => {});
          continue;
        }
      }
      if (Date.now() - start > LOCK_TIMEOUT_MS) {
        throw new Error(`Timed out waiting for data lock (${lockPath})`);
      }
      await new Promise(r => setTimeout(r, 25 + Math.floor(Math.random() * 40)));
    }
  }
}

async function releaseFileLock(lockPath, token) {
  try {
    const raw = await fs.readFile(lockPath, 'utf8');
    const info = JSON.parse(raw);
    if (info.token === token) {
      await fs.unlink(lockPath);
    }
  } catch {
    // Already cleaned up
  }
}

export function withDataLock(dataDir, fn) {
  const prev = queues.get(dataDir) || Promise.resolve();
  const next = prev.then(async () => {
    await ensureDataDir(dataDir);
    const { lock } = dataPaths(dataDir);
    const token = await acquireFileLock(lock);
    try {
      return await fn(dataPaths(dataDir));
    } finally {
      await releaseFileLock(lock, token);
    }
  });
  queues.set(dataDir, next.catch(() => {}));
  return next;
}

export async function readAllState(dataDir) {
  const p = dataPaths(dataDir);
  const [books, bankFacts, annotations, plaidState] = await Promise.all([
    readJsonOrDefault(p.books, defaultBooks),
    readJsonOrDefault(p.bankFacts, defaultBankFacts),
    readJsonOrDefault(p.annotations, defaultAnnotations),
    readJsonOrDefault(p.plaidState, defaultPlaidState)
  ]);
  return { books, bankFacts, annotations, plaidState };
}

export async function appendAudit(dataDir, entry) {
  const p = dataPaths(dataDir);
  const record = {
    id: `aud-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
    ts: new Date().toISOString(),
    actor: String(entry.actor || 'unknown'),
    actorType: entry.actorType === 'agent' ? 'agent' : entry.actorType === 'system' ? 'system' : 'human',
    action: String(entry.action || 'update'),
    entityType: String(entry.entityType || 'books'),
    entityId: entry.entityId != null ? String(entry.entityId) : null,
    before: entry.before !== undefined ? entry.before : null,
    after: entry.after !== undefined ? entry.after : null,
    note: entry.note ? String(entry.note) : null
  };

  let existingLines = [];
  if (existsSync(p.audit)) {
    const raw = await fs.readFile(p.audit, 'utf8');
    existingLines = raw.split('\n').filter(Boolean);
  }
  existingLines.push(JSON.stringify(record));
  if (existingLines.length > MAX_AUDIT_LINES) {
    existingLines = existingLines.slice(existingLines.length - MAX_AUDIT_LINES);
  }

  const tmpPath = `${p.audit}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  const fh = await fs.open(tmpPath, 'w', 0o600);
  try {
    await fh.writeFile(existingLines.join('\n') + '\n', 'utf8');
    await fh.sync();
  } finally {
    await fh.close();
  }
  await fs.rename(tmpPath, p.audit);
  return record;
}

export async function readAudit(dataDir, limit = 100) {
  const p = dataPaths(dataDir);
  if (!existsSync(p.audit)) return [];
  const raw = await fs.readFile(p.audit, 'utf8');
  const lines = raw.split('\n').filter(Boolean);
  const slice = lines.slice(-Math.max(1, Math.min(limit, 1000))).reverse();
  const out = [];
  for (const line of slice) {
    try {
      out.push(JSON.parse(line));
    } catch {
      // Skip malformed line if any
    }
  }
  return out;
}

export function mergeBankFactsAndAnnotations(books, bankFacts, annotations, plaidState = null) {
  const acctAnn = (annotations && annotations.accounts) || {};
  const txAnn = (annotations && annotations.transactions) || {};
  const syncItems = (bankFacts && bankFacts.syncStatus && bankFacts.syncStatus.items) || {};
  const plaidItems = plaidState && plaidState.items ? plaidState.items : null;
  const isPlaidSource = typeof (bankFacts && bankFacts.source) === 'string' && bankFacts.source.startsWith('plaid:');

  const isExcludedItem = itemId => {
    if (!itemId) return false;
    if (syncItems[itemId] && syncItems[itemId].status === 'disconnected') return true;
    if (plaidItems) {
      if (plaidItems[itemId] && plaidItems[itemId].status === 'disconnected') return true;
      if (isPlaidSource && !plaidItems[itemId]) return true;
    }
    return false;
  };

  const excludedAccountIds = new Set();
  const activeRawAccounts = (bankFacts.accounts || []).filter(acct => {
    if (!acct) return false;
    if (isExcludedItem(acct.itemId)) {
      excludedAccountIds.add(acct.id);
      return false;
    }
    return true;
  });

  const mergedAccounts = activeRawAccounts.map(acct => {
    const ann = acctAnn[acct.id] || {};
    const balanceSource = acct.balanceSource === 'realtime' ? 'realtime' : 'cached';
    const balanceUpdatedAt = acct.balancesUpdatedAt || null;
    return {
      ...acct,
      balanceSource,
      balanceFreshness: acct.balanceFreshness || { source: balanceSource, updatedAt: balanceUpdatedAt },
      nickname: ann.nickname || null,
      displayName: ann.nickname || acct.name,
      includeInCash: typeof ann.includeInCash === 'boolean' ? ann.includeInCash : acct.includeInCash,
      paymentMode: ann.paymentMode || acct.paymentMode || (acct.type === 'credit' ? 'statement' : undefined),
      statementBalance: ann.statementBalance != null ? ann.statementBalance : acct.statementBalance,
      minimumPayment: ann.minimumPayment != null ? ann.minimumPayment : acct.minimumPayment,
      customPayment: ann.customPayment != null ? ann.customPayment : acct.customPayment,
      nextDue: ann.nextDue || acct.nextDue || null,
      dueDay: ann.dueDay != null ? ann.dueDay : (acct.dueDay != null ? acct.dueDay : null),
      startDate: ann.startDate || acct.startDate || null,
      createdAt: ann.createdAt || acct.createdAt || null,
      payFromAccountId: ann.payFromAccountId || acct.payFromAccountId || null,
      payUrl: ann.payUrl || acct.payUrl || null,
      paidMarks: Array.isArray(ann.paidMarks) ? ann.paidMarks : (acct.paidMarks || []),
      note: ann.note != null ? ann.note : (acct.note || ''),
      lastEdit: ann.lastEdit || null
    };
  });

  const acctMap = new Map(mergedAccounts.map(a => [a.id, a]));
  const mergedTransactions = (bankFacts.transactions || [])
    .filter(tx => {
      if (!tx) return false;
      if (isExcludedItem(tx.itemId)) return false;
      if (tx.accountId && excludedAccountIds.has(tx.accountId)) return false;
      return true;
    })
    .map(tx => {
      const ann = txAnn[tx.id] || {};
      const acct = acctMap.get(tx.accountId);
      return {
        ...tx,
        accountName: acct ? acct.displayName : (tx.accountName || tx.accountId),
        category: ann.category || tx.category || 'Uncategorized',
        subcategory: ann.subcategory != null ? ann.subcategory : (tx.subcategory || ''),
        note: ann.note != null ? ann.note : '',
        annotated: Boolean(ann.category || ann.subcategory || ann.note),
        lastEdit: ann.lastEdit || null
      };
    });

  mergedTransactions.sort((a, b) => {
    if (a.date !== b.date) return a.date > b.date ? -1 : 1;
    return String(a.id).localeCompare(String(b.id));
  });

  return {
    accounts: mergedAccounts,
    transactions: mergedTransactions,
    promises: books.promises || [],
    debts: books.debts || [],
    goals: books.goals || [],
    income: books.income || [],
    cushion: books.cushion || 0,
    payday: books.payday || { nextDate: null, cadence: 'biweekly' }
  };
}

export async function seedDemoIfEmpty(dataDir, seedDir) {
  return withDataLock(dataDir, async p => {
    if (existsSync(p.books) || existsSync(p.bankFacts)) {
      return { seeded: false, reason: 'data_dir_already_initialized' };
    }
    const seedBooks = JSON.parse(await fs.readFile(path.join(seedDir, 'books.json'), 'utf8'));
    const seedFacts = JSON.parse(await fs.readFile(path.join(seedDir, 'bank-facts.json'), 'utf8'));
    const seedAnn = existsSync(path.join(seedDir, 'annotations.json'))
      ? JSON.parse(await fs.readFile(path.join(seedDir, 'annotations.json'), 'utf8'))
      : defaultAnnotations();

    await atomicWriteJson(p.books, seedBooks, 0o600);
    await atomicWriteJson(p.bankFacts, seedFacts, 0o600);
    await atomicWriteJson(p.annotations, seedAnn, 0o600);
    await appendAudit(dataDir, {
      actor: 'system',
      actorType: 'system',
      action: 'seed_demo',
      entityType: 'workspace',
      entityId: 'demo',
      before: null,
      after: { accounts: seedFacts.accounts.length, promises: seedBooks.promises.length },
      note: 'Initialized demo seed data into empty DATA_DIR'
    });
    return { seeded: true };
  });
}

export function sanitizePlaidItemsForView(plaidState, bankFacts) {
  const items = (plaidState && plaidState.items) || {};
  const statusMap = (bankFacts && bankFacts.syncStatus && bankFacts.syncStatus.items) || {};
  return Object.values(items).map(item => {
    const st = statusMap[item.itemId] || {};
    return {
      itemId: item.itemId,
      institutionId: item.institutionId || null,
      institutionName: item.institutionName || 'Connected Institution',
      status: item.status || st.status || 'connected',
      errorCode: item.errorCode || st.errorCode || null,
      errorMessage: item.errorMessage || st.errorMessage || null,
      accountMasks: item.accountMasks || [],
      createdAt: item.createdAt || null,
      lastSuccessfulSyncAt: item.lastSyncAt || st.lastSuccessfulSyncAt || null,
      underlyingDataFreshnessAt: item.lastDataFreshnessAt || st.underlyingDataFreshnessAt || null,
      balanceSource: st.balanceSource || item.balanceSource || 'cached',
      balanceUpdatedAt: st.balanceUpdatedAt || item.balanceUpdatedAt || st.underlyingDataFreshnessAt || item.lastDataFreshnessAt || null,
      lastRealtimeRefreshAt: st.lastRealtimeRefreshAt || item.lastRealtimeRefreshAt || null,
      balanceProductAvailable: st.balanceProductAvailable !== false,
      hasCursor: Boolean(item.cursor)
      // accessToken is NEVER exposed in views
    };
  });
}
