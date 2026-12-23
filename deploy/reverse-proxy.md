# Reverse Proxy & HTTPS Setup

The Daily Number binds to loopback (`127.0.0.1:8610`) by default and **must never be exposed directly over plain HTTP**. Place an HTTPS reverse proxy in front so passwords, session cookies (`Secure; HttpOnly; SameSite=Strict`), and financial data are encrypted in transit.

Because Plaid synchronization is **polling-only (no webhooks)**, your server does **not** need to be reachable from the public internet unless you choose to expose it behind HTTPS.

---

## Option 1: Caddy (Recommended — Automatic HTTPS)

Install Caddy and add this block to `/etc/caddy/Caddyfile`:

```caddyfile
budget.example.org {
    encode zstd gzip

    reverse_proxy 127.0.0.1:8610 {
        header_up X-Forwarded-Proto {scheme}
        header_up X-Forwarded-For {remote_host}
    }

    header {
        Strict-Transport-Security "max-age=31536000; includeSubDomains"
    }
}
```

Validate and reload:
```bash
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

---

## Option 2: nginx + Certbot (Let's Encrypt)

Create `/etc/nginx/sites-available/daily-number`:

```nginx
server {
    listen 80;
    listen [::]:80;
    server_name budget.example.org;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl http2;
    listen [::]:443 ssl http2;
    server_name budget.example.org;

    ssl_certificate     /etc/letsencrypt/live/budget.example.org/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/budget.example.org/privkey.pem;
    ssl_protocols       TLSv1.2 TLSv1.3;

    add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;

    location / {
        proxy_pass http://127.0.0.1:8610;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto https;
        proxy_read_timeout 60s;
    }
}
```

Enable, test, and reload:
```bash
sudo ln -sf /etc/nginx/sites-available/daily-number /etc/nginx/sites-enabled/daily-number
sudo nginx -t
sudo systemctl reload nginx
```

---

## Option 3: Private Home-Network Recipe (No Public Inbound Ports)

Because Plaid sync uses outbound HTTPS polling only (no webhooks), a home server (Raspberry Pi, mini PC, or NAS running Linux + systemd) needs **zero open router ports** and **no public DNS exposure**.

### Variant A — Private Overlay VPN (WireGuard or Tailscale) + HTTPS

1. Keep `BIND_ADDRESS=127.0.0.1` and `PORT=8610` in `/etc/daily-number/.env`.
2. Join your home server and your phone/laptop to your private WireGuard or Tailscale network.
3. Terminate HTTPS on the server's private VPN address:
   - With Tailscale: run `tailscale serve --bg https / http://127.0.0.1:8610` (provides valid HTTPS certificate on your private tailnet URL, unreachable from the public internet).
   - With WireGuard + Caddy: bind Caddy to your WireGuard interface IP with `tls internal` (or DNS-01 Let's Encrypt challenge so no port 80/443 needs to be exposed).
4. Set `COOKIE_SECURE=always` in `/etc/daily-number/.env` and restart `daily-number`.

### Variant B — Home LAN Only (Local Caddy Internal TLS)

1. Keep `BIND_ADDRESS=127.0.0.1` and `PORT=8610` in `/etc/daily-number/.env`.
2. On your home LAN server, configure Caddy to listen on your LAN hostname (e.g. `daily-number.home.arpa`) with `tls internal`:
   ```caddyfile
   daily-number.home.arpa {
       tls internal
       reverse_proxy 127.0.0.1:8610 {
           header_up X-Forwarded-Proto https
           header_up X-Forwarded-For {remote_host}
       }
   }
   ```
3. Install Caddy's local root CA certificate (`root.crt`) on the phones/laptops in your household so browsers trust the LAN HTTPS certificate without warnings.
4. Keep your router firewall closed — nothing inbound from the internet is required.

---

## Verification After Enabling the Proxy

1. Confirm the Node backend is still bound only to loopback:
   ```bash
   ss -tlnp | grep 8610
   ```
   Expected: `127.0.0.1:8610` (not `0.0.0.0:8610`).
2. Confirm HTTPS works and authentication is enforced:
   ```bash
   curl -sf https://budget.example.org/api/health
   # Expected: {"ok":true,"app":"the-daily-number","formulaVersion":"2.0"}

   curl -s -o /dev/null -w "%{http_code}\n" https://budget.example.org/api/state
   # Expected: 401
   ```
3. Confirm the login cookie carries `Secure; HttpOnly; SameSite=Strict` over HTTPS.
