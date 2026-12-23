# The Daily Number — Agent Install Runbook

**Governing rule:** *The kit defines the behavior; the installing agent executes and verifies it.* Do not improvise alternative formulas, bypass authentication, weaken file permissions, or edit data files directly.

## Supported Deployment Profile

- **OS:** Mainstream Linux (Debian, Ubuntu, Fedora, RHEL/Rocky, Arch) with `systemd`
- **Runtime:** Current Node.js LTS (v20+ / v22+ / v24+; zero external npm packages required)
- **Networking:** App bound to loopback (`127.0.0.1:8610`) behind an HTTPS reverse proxy (or the private home-network recipe in `deploy/reverse-proxy.md`)

## Hard Rules Throughout Installation

1. **Secrets hygiene:** Never place `DN_PASSWORD`, `PLAID_CLIENT_ID`, `PLAID_SECRET`, or Plaid `access_token` values in chat, prompts, command-line arguments, logs, screenshots, transcripts, or reports. Provision secrets directly on the server into a mode `0600` file or secret store.
2. **Honest privacy note:** Credentials and bank tokens are stored only on infrastructure the owner controls and transmitted to Plaid as Plaid requires. However, any financial data read by an external AI agent during installation or bookkeeping may be processed by that agent's provider — self-hosting alone does not make agent-assisted bookkeeping private.
3. **Never mix verification stages:** Demo, Sandbox, and Production MUST use separate `DATA_DIR` paths. Never point Production at a directory containing Demo or Sandbox data.
4. **Protect Plaid Production Item allowance:** Plaid's free Trial plan allows **10 Production Items created, ever** — deleting an Item does **not** restore the allowance. An Item is a bank connection, not a single account. Never create duplicate connections; always use Link update mode to reconnect an existing Item.
5. **Idempotency:** Every step below is safe to re-run. Re-running a step must never overwrite an existing `.env`, reseed live books, duplicate systemd services, or create another Plaid Item.
6. **Agent edits go through the CLI/API:** Never hand-edit `books.json` or `annotations.json`. Use `node app/cli.mjs` so every edit is serialized, atomic, recorded in `audit.jsonl` with before/after values, and labeled as an **Agent edit** in the UI.

---

## Step 1 — Prepare the Server and Directories

**Prerequisites:** Root or `sudo` access on a Linux host matching the supported profile; current Node LTS installed.

**Idempotency guard:** `id -u` check before user creation; `install -d` preserves existing directories and data.

**Commands:**
```bash
node -v
# Must be Node LTS >= 20.x

id -u dailynumber >/dev/null 2>&1 || sudo useradd --system --home /opt/daily-number --shell /usr/sbin/nologin dailynumber

sudo install -d -o dailynumber -g dailynumber -m 0755 /opt/daily-number
sudo install -d -o dailynumber -g dailynumber -m 0700 /etc/daily-number
sudo install -d -o dailynumber -g dailynumber -m 0700 /var/lib/daily-number-demo
sudo install -d -o dailynumber -g dailynumber -m 0700 /var/lib/daily-number-sandbox
sudo install -d -o dailynumber -g dailynumber -m 0700 /var/lib/daily-number
```

**Expected result:** `node -v` prints v20+, the `dailynumber` system user exists, and `/etc/daily-number` plus the three isolated stage data directories exist with `0700` permissions.

**Failure / retry:** If `node` is missing or older than v20, install current Node LTS from your distribution or NodeSource, then re-run Step 1.

---

## Step 2 — Unpack the Release and Initialize `.env` Template

**Prerequisites:** Step 1 complete; release kit unpacked or staged on the host.

**Idempotency guard:** Only copies `.env.example` if `/etc/daily-number/.env` does not already exist (`[ -f ... ] || cp ...`).

**Commands:**
```bash
# Copy kit contents into /opt/daily-number (adjust source path as needed)
sudo rsync -a --delete ./kit/ /opt/daily-number/
sudo chown -R dailynumber:dailynumber /opt/daily-number

# Create .env ONLY if it does not already exist (never overwrite existing config)
if [ ! -f /etc/daily-number/.env ]; then
  sudo install -o dailynumber -g dailynumber -m 0600 /opt/daily-number/.env.example /etc/daily-number/.env
  echo "Created /etc/daily-number/.env from template."
else
  echo "Existing /etc/daily-number/.env preserved (not overwritten)."
fi
```

**Expected result:** `/opt/daily-number/app/server.mjs` is present and `/etc/daily-number/.env` exists with mode `0600` owned by `dailynumber`.

**Failure / retry:** If `rsync` fails due to missing package, use `cp -a` into a clean staging directory and move atomically. Re-running never overwrites `.env`.

---

## Step 3 — Provision Secrets and App Password (Before First Startup)

**Prerequisites:** Step 2 complete. The owner is ready to enter `DN_PASSWORD` directly on the server (not in chat!).

**Idempotency guard:** Do not overwrite an already-configured password unless the owner explicitly asks to rotate it.

**Commands (executed by the human directly in a protected shell, or via server secret store):**
```bash
# Edit /etc/daily-number/.env directly on the server (never paste secrets in agent chat):
# Set at minimum:
#   DN_PASSWORD=<strong-password-at-least-8-chars>
#   DATA_DIR=/var/lib/daily-number-demo
#   BIND_ADDRESS=127.0.0.1
#   PORT=8610
#   TIMEZONE=<Owner IANA Timezone, e.g. America/New_York>
#   CURRENCY=USD
#   SYNC_INTERVAL=0
#   BALANCE_REFRESH_ENABLED=false   (optional; leave false unless Plaid Balance product is enabled)
# Leave PLAID_CLIENT_ID and PLAID_SECRET commented out for Stage A.
sudo -u dailynumber chmod 600 /etc/daily-number/.env

# Validate configuration (never prints secret values):
sudo -u dailynumber DN_ENV_FILE=/etc/daily-number/.env node /opt/daily-number/app/cli.mjs config check
```

**Expected result:** `Configuration OK` prints with `"isLoopback": true`, `"bindAddress": "127.0.0.1"`, `"plaidEnv": "demo"`, and NO secret values in stdout.

**Failure / retry:** If `config check` exits non-zero, fix the reported invalid/missing field in `/etc/daily-number/.env` and re-run `config check`. Do not start the server until `config check` passes.

---

## Step 4 — Stage A: Demo Verification (No Plaid Credentials Needed)

**Prerequisites:** Step 3 complete with `DATA_DIR=/var/lib/daily-number-demo` and no Plaid credentials set.

**Idempotency guard:** `--seed-demo` writes seed data ONLY if `DATA_DIR` is empty; it never overwrites existing books.

**Commands:**
```bash
# 1. Run the Stage 1 automated suite against the REAL formula (math.js) and server security checks:
cd /opt/daily-number
node test/stage1.test.mjs

# 2. Seed the isolated demo directory (idempotent — skips if already seeded) and verify boot:
sudo -u dailynumber DN_ENV_FILE=/etc/daily-number/.env node /opt/daily-number/app/server.mjs --seed-demo &
DEMO_PID=$!
sleep 1

# Verify health, authenticated status, and frozen snapshot on demo data:
curl -sf http://127.0.0.1:8610/api/health
sudo -u dailynumber DN_ENV_FILE=/etc/daily-number/.env node /opt/daily-number/app/cli.mjs status

kill "$DEMO_PID"
wait "$DEMO_PID" 2>/dev/null || true
```

**Expected result:**
- `test/stage1.test.mjs` exits `0` with **every fixture passing** against the real formula, plus passing checks for invalid-config refusal, unauthenticated rejection (data + Link-token creation), and loopback-only binding.
- `cli.mjs status` prints the demo daily number and operands cleanly.

**Failure / retry:** **STOP immediately on any fixture mismatch or failed security check.** Do not proceed to Sandbox or Production until every Stage A check passes.

---

## Step 5 — Stage B: Plaid Sandbox Verification

**Prerequisites:** Stage A passed. Owner has Plaid Sandbox credentials (`PLAID_CLIENT_ID` and Sandbox `PLAID_SECRET`).

**Idempotency guard:** Uses dedicated `/var/lib/daily-number-sandbox` directory; duplicate-Item prevention blocks accidental duplicate connections.

**Commands:**
```bash
# 1. Owner updates /etc/daily-number/.env directly on the server for Sandbox:
#    DATA_DIR=/var/lib/daily-number-sandbox
#    PLAID_ENV=sandbox
#    PLAID_CLIENT_ID=<sandbox-client-id>
#    PLAID_SECRET=<sandbox-secret>
#    SYNC_INTERVAL=1h
sudo -u dailynumber DN_ENV_FILE=/etc/daily-number/.env node /opt/daily-number/app/cli.mjs config check

# 2. Start server on loopback for Sandbox testing:
sudo -u dailynumber DN_ENV_FILE=/etc/daily-number/.env node /opt/daily-number/app/server.mjs &
SBX_PID=$!
sleep 1

# 3. Create a human-handoff Link URL (see Step 6 for human browser handoff):
sudo -u dailynumber DN_ENV_FILE=/etc/daily-number/.env node /opt/daily-number/app/cli.mjs plaid handoff
```

After the human connects a Plaid Sandbox test bank (`user_good` / `pass_good` on First Platypus Bank) on their own device:

```bash
# 4. Verify initial sync, cursor saved, and idempotent second sync (no double-apply):
sudo -u dailynumber DN_ENV_FILE=/etc/daily-number/.env node /opt/daily-number/app/cli.mjs plaid status
sudo -u dailynumber DN_ENV_FILE=/etc/daily-number/.env node /opt/daily-number/app/cli.mjs plaid sync
sudo -u dailynumber DN_ENV_FILE=/etc/daily-number/.env node /opt/daily-number/app/cli.mjs status
#    (Optional: if testing on-demand real-time balance refresh in Sandbox, set
#     BALANCE_REFRESH_ENABLED=true and run `cli.mjs plaid refresh-balance` once;
#     with BALANCE_REFRESH_ENABLED=false it returns a clear "not_enabled" result.)

# 5. Verify Link update-mode reconnection using the connected itemId:
#    (In Plaid Sandbox, trigger ITEM_LOGIN_REQUIRED via /sandbox/item/reset_login if desired,
#     confirm status reports login_required, then run update-mode handoff:)
sudo -u dailynumber DN_ENV_FILE=/etc/daily-number/.env node /opt/daily-number/app/cli.mjs plaid handoff --update <SANDBOX_ITEM_ID>

# 6. After verifying reconnection, disconnect Sandbox Items cleanly via Plaid API first:
sudo -u dailynumber DN_ENV_FILE=/etc/daily-number/.env node /opt/daily-number/app/cli.mjs plaid disconnect --all

kill "$SBX_PID"
wait "$SBX_PID" 2>/dev/null || true
```

**Expected result:**
- Sandbox bank connects via human handoff; `plaid status` shows `"hasCursor": true` and `"status": "connected"`.
- A second `plaid sync` succeeds idempotently without duplicating transactions.
- Update-mode reconnection clears `login_required` without creating a second Item.
- `plaid disconnect --all` confirms Plaid API removal before cleaning local state.

**Failure / retry:** If Sandbox credentials are rejected, verify `PLAID_ENV=sandbox` and check credentials in Plaid Dashboard. Re-running `plaid sync` is always safe and idempotent.

---

## Step 6 — Human Handoff Protocol (Used in Stage B & Stage C)

**Prerequisites:** Server is running on loopback (`127.0.0.1:8610`); agent has run `cli.mjs plaid handoff` (or `plaid handoff --update <itemId>`).

**Why:** Plaid Link **never** runs on the headless server. Bank sign-in, MFA, and consent happen exclusively on the human's own device.

**Procedure:**
1. Agent generates a short-lived handoff URL:
   ```bash
   sudo -u dailynumber DN_ENV_FILE=/etc/daily-number/.env node /opt/daily-number/app/cli.mjs plaid handoff
   ```
2. Agent reports status **"waiting for bank authorization"** and gives the human the path (`/connect.html?handoff=<id>`).
3. Before the public reverse proxy is opened (Step 10), the human accesses loopback safely from their own device using an SSH local port forward:
   ```bash
   # Run on the human's own laptop/workstation:
   ssh -L 8610:127.0.0.1:8610 <user>@<server-host>
   ```
   Then opens `http://127.0.0.1:8610/connect.html?handoff=<id>` in their browser, signs in with `DN_PASSWORD`, and completes Plaid Link.
4. Human tells the agent authorization is complete.
5. Agent verifies via `cli.mjs plaid status` (never displaying tokens).

**Failure / retry:** Handoff tickets expire after 30 minutes. If expired or cancelled, run `cli.mjs plaid handoff` again — it creates a fresh ticket without duplicating any Item.

---

## Step 7 — Stage C: Production Setup (Clean Data Directory)

**Prerequisites:** Stage A and Stage B passed. Owner has Plaid **Production** credentials. `/var/lib/daily-number` is completely clean (no Demo or Sandbox files).

**Idempotency guard:** Confirm `/var/lib/daily-number` has no Demo/Sandbox files before first start; duplicate-Item detection prevents creating duplicate Production Items.

**Commands:**
```bash
# Verify production DATA_DIR does not contain demo/sandbox files:
sudo ls -la /var/lib/daily-number

# Owner updates /etc/daily-number/.env directly on the server for Production:
#   DATA_DIR=/var/lib/daily-number
#   PLAID_ENV=production
#   PLAID_CLIENT_ID=<production-client-id>
#   PLAID_SECRET=<production-secret>
#   SYNC_INTERVAL=1h
#   BIND_ADDRESS=127.0.0.1
#   PORT=8610
sudo -u dailynumber DN_ENV_FILE=/etc/daily-number/.env node /opt/daily-number/app/cli.mjs config check

# Install and enable the systemd service (idempotent):
sudo install -m 0644 /opt/daily-number/deploy/daily-number.service /etc/systemd/system/daily-number.service
sudo systemctl daemon-reload
sudo systemctl enable --now daily-number
sudo systemctl status daily-number --no-pager

# Generate human-handoff URL for each real institution (remember: 10 Production Items lifetime cap on Plaid Trial!):
sudo -u dailynumber DN_ENV_FILE=/etc/daily-number/.env node /opt/daily-number/app/cli.mjs plaid handoff
```

Complete Step 6 (Human Handoff) for each real bank, then verify initial import:
```bash
sudo -u dailynumber DN_ENV_FILE=/etc/daily-number/.env node /opt/daily-number/app/cli.mjs plaid status
```

**Expected result:** `daily-number.service` is active on loopback, each real institution appears once in `plaid status` with `"status": "connected"` and `"hasCursor": true`, and real accounts/transactions are imported into `/var/lib/daily-number/bank-facts.json`.

**Failure / retry:** If an institution returns `ITEM_LOGIN_REQUIRED` or fails MFA, do **NOT** create a second Item — run `cli.mjs plaid handoff --update <itemId>` to reconnect the existing Item.

---

## Step 8 — Enter Books, Confirm Sync, and Run Frozen-Snapshot Formula Checkpoint

**Prerequisites:** Step 7 complete; real bank accounts imported.

**Idempotency guard:** Use deterministic `--id` flags when adding bills/debts/income via `cli.mjs`, so re-running updates the same entry rather than creating duplicates.

**Commands:**
```bash
# With the owner, enter cushion, payday schedule, cash account selections, bills, debts, and expected income
# ALWAYS through cli.mjs (never by editing JSON files directly):

sudo -u dailynumber DN_ENV_FILE=/etc/daily-number/.env node /opt/daily-number/app/cli.mjs \
  set-cushion 300 --actor setup-agent --actor-type agent --note "Initial cushion with owner"

sudo -u dailynumber DN_ENV_FILE=/etc/daily-number/.env node /opt/daily-number/app/cli.mjs \
  set-payday --next YYYY-MM-DD --cadence biweekly --actor setup-agent --actor-type agent

# Example bill (repeat with unique --id per bill):
sudo -u dailynumber DN_ENV_FILE=/etc/daily-number/.env node /opt/daily-number/app/cli.mjs \
  bill add --id bill-rent --name "Rent" --amount 1500 --due YYYY-MM-DD --cadence monthly --actor setup-agent --actor-type agent

# REQUIRED credit card check: Plaid Transactions does not provide card due dates.
# For EVERY connected credit card, set its payment mode and monthly due day (1–31)
# so cards with a balance do not emit a `card_due_date_missing` error warning:
sudo -u dailynumber DN_ENV_FILE=/etc/daily-number/.env node /opt/daily-number/app/cli.mjs \
  account card-mode <CARD_ACCOUNT_ID> --mode statement --due-day <1-31> --actor setup-agent --actor-type agent

# Confirm one live sync succeeds via polling (/transactions/sync — cached balances, never paid refresh):
sudo -u dailynumber DN_ENV_FILE=/etc/daily-number/.env node /opt/daily-number/app/cli.mjs plaid sync

# Optional (ONLY if the owner explicitly wants paid on-demand real-time balances):
#   1. Confirm the Plaid "Balance" product is enabled on the owner's Plaid account.
#   2. Warn the owner that Plaid Balance (/accounts/balance/get) is a PAID per-call product:
#      EACH manual refresh may incur a per-call charge on their Plaid account.
#   3. Set BALANCE_REFRESH_ENABLED=true in /etc/daily-number/.env and restart daily-number.
#   4. Test ONE manual refresh (never automatic, never on the sync timer):
#      sudo -u dailynumber DN_ENV_FILE=/etc/daily-number/.env node /opt/daily-number/app/cli.mjs plaid refresh-balance
#   If BALANCE_REFRESH_ENABLED is false or the Plaid account lacks the Balance product,
#   the CLI returns a clear "not_enabled" result and the kit stays cleanly in cached-only mode.

# Run the frozen-snapshot formula checkpoint (fixed date & timezone, all operands shown):
TODAY=$(date +%Y-%m-%d)
sudo -u dailynumber DN_ENV_FILE=/etc/daily-number/.env node /opt/daily-number/app/cli.mjs snapshot --date "$TODAY"
```

**Expected result:**
- One live sync completes with `"ok": true` and displays **Last Successful Sync** and **Underlying Freshness** separately.
- Every connected credit card has a due day set (zero `card_due_date_missing` warnings in `snapshot`).
- `snapshot` outputs the fixed date, timezone, every selected cash account's available balance, every reserved bill, cushion, days inclusive, net safe amount, daily number (or `$0` + shortfall), and any cash-location warnings.
- Owner verifies every operand matches reality. Agent reports explicit **PASS** or **FAIL**.

**Failure / retry:** If any operand disagrees with the owner's expectations (e.g., a savings account should be excluded, or a credit card should reserve minimum instead of statement), adjust via `cli.mjs account select` / `cli.mjs account card-mode` / `cli.mjs bill update` and re-run `snapshot` until **PASS**.

---

## Step 9 — Backup, Isolated Restore Test (Sync Disabled), and Service Restart Test

**Prerequisites:** Step 8 passed. A backup counts ONLY after a restore has been verified.

**Idempotency guard:** Restores into a temporary isolated directory with `SYNC_INTERVAL=0` on alternate loopback port `8611`, never touching live `/var/lib/daily-number`.

**Commands:**
```bash
# 1. Create an encrypted/restricted backup archive covering data, tokens, cursors, and config:
BACKUP_DIR=/var/backups/daily-number
sudo install -d -o root -g root -m 0700 "$BACKUP_DIR"
STAMP=$(date +%Y%m%d-%H%M%S)
sudo tar -C / -cpf "$BACKUP_DIR/dn-backup-$STAMP.tar" etc/daily-number/.env var/lib/daily-number
sudo chmod 0600 "$BACKUP_DIR/dn-backup-$STAMP.tar"

# 2. Extract into an isolated restore-test directory:
RESTORE_ROOT=$(mktemp -d /tmp/dn-restore-test.XXXXXX)
sudo tar -C "$RESTORE_ROOT" -xpf "$BACKUP_DIR/dn-backup-$STAMP.tar"
sudo chown -R dailynumber:dailynumber "$RESTORE_ROOT"

# 3. Boot restored copy on port 8611 with SYNC_INTERVAL=0 (sync DISABLED!):
sudo -u dailynumber \
  DN_ENV_FILE="$RESTORE_ROOT/etc/daily-number/.env" \
  DATA_DIR="$RESTORE_ROOT/var/lib/daily-number" \
  PORT=8611 \
  BIND_ADDRESS=127.0.0.1 \
  SYNC_INTERVAL=0 \
  node /opt/daily-number/app/server.mjs &
RESTORE_PID=$!
sleep 1

# 4. Verify restored snapshot matches live snapshot:
TODAY=$(date +%Y-%m-%d)
sudo -u dailynumber \
  DN_ENV_FILE="$RESTORE_ROOT/etc/daily-number/.env" \
  DATA_DIR="$RESTORE_ROOT/var/lib/daily-number" \
  PORT=8611 \
  node /opt/daily-number/app/cli.mjs snapshot --date "$TODAY"

# 5. Stop restore test instance and securely clean temporary copy:
kill "$RESTORE_PID"
wait "$RESTORE_PID" 2>/dev/null || true
sudo rm -rf "$RESTORE_ROOT"

# 6. Test clean service restart of the live production service:
sudo systemctl restart daily-number
sleep 1
curl -sf http://127.0.0.1:8610/api/health
sudo -u dailynumber DN_ENV_FILE=/etc/daily-number/.env node /opt/daily-number/app/cli.mjs status
```

**Expected result:**
- The isolated restore copy boots with `SYNC_INTERVAL=0` and produces the exact same formula operands and account/bill state as production.
- `systemctl restart daily-number` recovers cleanly within seconds and serves `/api/health` + `cli.mjs status`.

**Failure / retry:** If restore fails (missing files, bad permissions, corrupt JSON), inspect the tar archive and fix permissions before proceeding. Never skip the restore verification.

---

## Step 10 — Open HTTPS Access Path and Hand Over to Owner

**Prerequisites:** Steps 1–9 all passed. Backend remains bound strictly to `127.0.0.1:8610`.

**Idempotency guard:** Proxy config changes are validated (`caddy validate` or `nginx -t`) before reload.

**Commands:**
Configure HTTPS reverse proxy (Caddy or nginx) or the private home-network recipe using `deploy/reverse-proxy.md`, keeping `BIND_ADDRESS=127.0.0.1` in `/etc/daily-number/.env`.

Verify over HTTPS:
```bash
# Confirm backend is still listening ONLY on loopback:
ss -tlnp | grep 8610

# Confirm HTTPS endpoint responds and unauthenticated data requests are rejected (401):
curl -sf https://<your-domain>/api/health
curl -s -o /dev/null -w "%{http_code}\n" https://<your-domain>/api/state
# Expected: 401
```

**Final Handover Checklist to Deliver to the Human Owner:**
1. The HTTPS URL (confirming backend stays on `127.0.0.1:8610`).
2. Pointer to `README.md` for:
   - Password/login recovery
   - Where data and backups live (and that backups contain sensitive tokens)
   - How to read stale-data warnings and two-tier balance freshness (`Cached (Transactions sync)` vs optional on-demand `Real-time balance`, plus `Last successful sync` vs `Underlying bank data freshness`)
   - How `BALANCE_REFRESH_ENABLED` works (default `false`; requires the paid per-call Plaid Balance product; strictly on-demand, never on the sync timer; degrades cleanly to cached-only if unavailable)
   - How to reconnect a bank via Link update mode
   - How to disconnect/uninstall safely (**Plaid `/item/remove` FIRST via `cli.mjs plaid disconnect --all`, verify, THEN delete local files**).
3. Reminder: no secrets were printed in chat or logs; confirm the owner's SSH tunnel (if used in Step 6) is closed.
