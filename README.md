# The Daily Number — Owner's Manual

**Support the project:** The Daily Number is free to download and use. If it helps you, you can support its development on Ko-fi: https://ko-fi.com/redeyelabs

The Daily Number is a small, self-hosted budget app built around one clear figure: **safe to spend today**.

You run it on your own Linux server, connected to your own Plaid account. Nothing routes through any third-party hosted service.

---

## What This App Does — and Never Does

**What it does:**
- Mirrors read-only account balances and transactions from your banks via Plaid.
- Reserves unpaid bills due from today through the day before your next payday (plus any overdue unpaid bills) and holds back your chosen safety cushion.
- Divides what remains across the days left until payday to show one honest daily number.
- Keeps your debts and credit card balances visible.
- Labels any edit made by an AI agent clearly as an **Agent edit** and records before/after history in an audit log.

**What it NEVER does:**
- **Never moves money.** It is strictly read-only against your accounts. It cannot initiate payments, transfers, or withdrawals — by design. (Optional biller links simply open your biller's own `https://` website in a new tab.)
- **Never sends analytics, telemetry, or phone-home traffic.** Your credentials and bank tokens are stored only on infrastructure you control and transmitted only to Plaid as Plaid requires. *(Note: Plaid Link loads Plaid-hosted resources in your browser during bank login, and any financial data you ask an external AI agent to inspect may be processed by that agent's provider.)*
- **Never embeds tracking widgets.** If you set `DONATE_URL` in `.env`, the app renders a plain outbound link in the footer; otherwise nothing is shown.

---

## How the Daily Number Is Calculated

One deterministic formula, computed in integer cents:

1. **Spendable cash** = sum of **available balances** across your selected cash accounts (checking accounts are included by default; savings accounts are excluded unless you explicitly opt them in). Credit card limits and credit card balances never count as cash.
2. **Pending charges are never subtracted twice.** Your bank's available balance already reflects pending holds. For example, if current balance is $1,000 and available balance is $900 because of a $100 pending debit, spendable cash starts at **$900**, not $800.
3. **Reserved obligations** = every unpaid bill due from **today through the day before your next payday**, plus **every overdue unpaid bill**. A bill stops being reserved the moment its payment posts at the bank (or you mark it paid). Expected income never raises your number before it lands.
4. **Credit cards:** the card balance shows under Debts; the next payment (statement balance, minimum payment, or custom amount, per your setting on that card) is reserved as a bill. Card purchases do not reduce spendable cash until a payment leaves a cash account.
5. **The number** = `floor((spendable cash − reserved obligations − cushion) ÷ days)` where `days` counts from today through the day before next payday inclusive.
   - If the result is negative, the app displays **$0** and shows the exact **shortfall**.
   - If a selected cash account is missing its available balance, the app refuses to guess and displays a **Balance missing** alert.
   - **Cash-location warning:** if your pooled daily number is positive, but one specific account cannot cover the bills assigned to it before payday, the app warns you — it never moves money to fix it.

---

## Login & Password Recovery

Your app password (`DN_PASSWORD`) is set on the server in `/etc/daily-number/.env`.

**If you forget your password or want to rotate it:**
1. Sign in to your server over SSH.
2. Edit `/etc/daily-number/.env` as root or `dailynumber` and update `DN_PASSWORD=` to a new strong password (at least 8 characters):
   ```bash
   sudo chmod 600 /etc/daily-number/.env
   sudo nano /etc/daily-number/.env
   ```
3. Restart the service (this also immediately invalidates all existing browser sessions):
   ```bash
   sudo systemctl restart daily-number
   ```
4. Sign in again in your browser with the new password.

*Note: Repeated failed login attempts are temporarily throttled (HTTP 429) to protect against guessing.*

---

## Where Your Data Lives

| Path | Contents | Sensitivity |
|---|---|---|
| `/etc/daily-number/.env` | App password, Plaid credentials, timezone, port, `DATA_DIR` | **Secret** (mode `0600`) |
| `<DATA_DIR>/books.json` | Your bills, debts, cushion, payday schedule, expected income | Personal financial data |
| `<DATA_DIR>/bank-facts.json` | Imported bank balances, transactions, sync timestamps (owned by sync) | Personal financial data |
| `<DATA_DIR>/annotations.json` | Your/agent transaction categories, notes, and account settings (never overwritten by sync) | Personal financial data |
| `<DATA_DIR>/plaid-state.json` | Plaid Item IDs, `access_token`s, and `/transactions/sync` cursors | **Secret** (mode `0600`) |
| `<DATA_DIR>/audit.jsonl` | Bounded audit trail of edits (actor, agent/human label, timestamp, before/after) | Personal financial data |

Every write uses serialized, atomic write-temp-then-rename so the web UI, scheduled sync, and CLI cannot corrupt your files.

---

## Backups & Recovery

**What to back up:** Back up **both** `/etc/daily-number/.env` and the entire `<DATA_DIR>` directory (so books, annotations, bank facts, Plaid tokens, and sync cursors stay together).

**Treat backups as sensitive secrets** — they contain your Plaid access tokens and app password. Store them encrypted (e.g. `age`, `gpg`, or encrypted off-site backup storage) with `0600` permissions.

**Creating a backup:**
```bash
sudo tar -C / -cpf /var/backups/daily-number/dn-backup-$(date +%Y%m%d).tar \
  etc/daily-number/.env var/lib/daily-number
sudo chmod 0600 /var/backups/daily-number/dn-backup-*.tar
```

**Testing a restore safely (always test restores with sync disabled):**
1. Extract the backup into a temporary directory (`/tmp/dn-restore-test`).
2. Start the server pointing at the extracted copy on an alternate loopback port with `SYNC_INTERVAL=0` so it never touches Plaid or your live cursors:
   ```bash
   sudo -u dailynumber \
     DN_ENV_FILE=/tmp/dn-restore-test/etc/daily-number/.env \
     DATA_DIR=/tmp/dn-restore-test/var/lib/daily-number \
     PORT=8611 BIND_ADDRESS=127.0.0.1 SYNC_INTERVAL=0 \
     node /opt/daily-number/app/server.mjs
   ```
3. Verify your numbers via `cli.mjs snapshot` against port `8611`, then stop the test process and delete `/tmp/dn-restore-test`.

**Recovering production from a backup:**
1. Stop the service: `sudo systemctl stop daily-number`
2. Restore `/etc/daily-number/.env` and `/var/lib/daily-number` with `dailynumber:dailynumber` ownership and `0600`/`0700` permissions.
3. Start the service: `sudo systemctl start daily-number`

---

## Understanding Stale-Data Warnings & Two-Tier Balance Freshness

The Daily Number supports two distinct tiers of balance freshness and always tells you honestly which one you are looking at:

1. **Default tier — Cached balances from Transactions sync (`SYNC_INTERVAL`, default hourly):**
   - Your server polls Plaid's `/transactions/sync` endpoint on the schedule you configure.
   - Plaid checks most banks roughly **1 to 4 times per day**. Hourly polling picks up Plaid's updates promptly without needing inbound webhooks, and does **not** trigger paid per-request calls.
   - The Today and Bank tabs always show **Last successful sync** and **Underlying bank data freshness** separately, and label these balances **Cached (Transactions sync)**.
   - If underlying data freshness is older than 24 hours (and no newer real-time pull has been run), the app displays a stale-data notice.

2. **Optional tier — On-demand real-time balance refresh (`BALANCE_REFRESH_ENABLED=true`):**
   - When you want an up-to-the-second balance check directly from your bank, you can trigger **Refresh now (real-time)** in the UI (Today or Bank tab) or via the authenticated CLI (`node app/cli.mjs plaid refresh-balance`).
   - This calls Plaid's real-time Balance endpoint (`POST /accounts/balance/get`), which queries your institution live at call time.
   - **Per-call charge warning:** Plaid **Balance** is a **paid per-call product** that must be enabled on your own Plaid account. **EACH manual refresh may incur a per-call charge on your Plaid account.**
   - **Strictly on-demand only:** real-time refresh is **never** called on the sync timer, **never** triggered automatically, and **never** placed in a retry loop.
   - **Honest wait and display:** live bank queries typically take ~3 seconds median, ~11 seconds p95, and occasionally 30+ seconds. The UI shows a clear pending state while waiting (never a fake instant update). After a manual refresh succeeds, the app labels the balances **Real-time balance · just now** (with exact timestamp). After the next ordinary Transactions sync runs, the label honestly returns to **Cached (Transactions sync)** — cached data is never presented as real-time.
   - **Graceful degradation to cached-only:** `BALANCE_REFRESH_ENABLED` defaults to `false`. When it is `false`, or when your Plaid account does not have the Balance product enabled (Plaid returns a product-not-enabled error), the app degrades cleanly to cached-only mode: the UI disables the Refresh button with a short explanation, the CLI/API returns a clear `"not_enabled"` result, and ordinary Transactions sync keeps working without error or retries.

**To enable or disable on-demand real-time refresh:**
1. Confirm the **Balance** product is enabled on your own Plaid account (and review Plaid's per-call pricing).
2. In `/etc/daily-number/.env`, set `BALANCE_REFRESH_ENABLED=true` (or `false` to disable) and restart the service:
   ```bash
   sudo systemctl restart daily-number
   ```

---

## Reconnecting a Bank (Routine Maintenance)

Banks periodically expire consent or require a fresh MFA challenge (Plaid reports `ITEM_LOGIN_REQUIRED` or `USER_PERMISSION_REVOKED`). When that happens:

1. The app keeps showing your last known figures (it never wipes your books) and displays a reconnection banner on the Today and Bank tabs.
2. Open the **Bank** tab and tap **Reconnect (update mode)** next to that institution (or run `cli.mjs plaid handoff --update <itemId>`).
3. Complete your bank's MFA/login in Plaid Link on your own device.

Always use **Reconnect (update mode)** instead of connecting the bank as a brand-new institution — this preserves your sync cursor and avoids consuming another Item from Plaid's 10-Item Trial lifetime limit.

---

## Updating the Kit

1. Create a backup first (see Backups & Recovery above).
2. Stop the service:
   ```bash
   sudo systemctl stop daily-number
   ```
3. Replace the application files in `/opt/daily-number/` — **do not overwrite `/etc/daily-number/.env` or `/var/lib/daily-number/`**.
4. Run the Stage 1 formula check before restarting:
   ```bash
   cd /opt/daily-number && node test/stage1.test.mjs
   ```
5. Restart and check health:
   ```bash
   sudo systemctl start daily-number
   curl -sf http://127.0.0.1:8610/api/health
   ```

---

## Shutdown & Complete Removal (Plaid Disconnect FIRST)

> **IMPORTANT:** Do **not** just delete files or shut down the server while Plaid Items are still active. An active Plaid Item can continue billing on your Plaid account as long as its access token remains valid, even if your server never makes another API call.

Follow these steps **in order**:

1. **Remove every connected Item through Plaid FIRST** (while the server is still running):
   ```bash
   sudo -u dailynumber DN_ENV_FILE=/etc/daily-number/.env \
     node /opt/daily-number/app/cli.mjs plaid disconnect --all
   ```
   Confirm the output reports `"plaidApiVerified": true` for every Item.
2. **Verify zero active Items remain:**
   ```bash
   sudo -u dailynumber DN_ENV_FILE=/etc/daily-number/.env \
     node /opt/daily-number/app/cli.mjs plaid status
   ```
   Confirm `"items": []`. (You can also double-check in your Plaid Dashboard.)
3. **Stop and disable the systemd service:**
   ```bash
   sudo systemctl disable --now daily-number
   sudo rm -f /etc/systemd/system/daily-number.service
   sudo systemctl daemon-reload
   ```
4. **Remove your reverse proxy route** (Caddy or nginx config) and reload the proxy.
5. **Delete local data, credentials, backups, and application files:**
   ```bash
   sudo rm -rf /var/lib/daily-number /var/lib/daily-number-demo /var/lib/daily-number-sandbox
   sudo rm -rf /etc/daily-number /opt/daily-number /var/backups/daily-number
   ```
   *(Optionally remove the system user: `sudo userdel dailynumber`.)*
