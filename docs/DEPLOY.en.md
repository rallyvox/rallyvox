**[简体中文](DEPLOY.md)**

# Deployment Guide

Choose either **Docker** (Section 1, recommended) or **Linux Bare-Metal** (Section 2). The port, firewall, and kernel tuning in Section 3 apply to both methods. For more than 12 concurrent voice users, you must enable the built-in Rust audio relay (SFU).

## 1. Docker Deployment

### One-Line Installer (Recommended)

On a Linux server with Docker and Docker Compose v2, run as `root`:

```sh
curl -fsSL https://rallyvox.app/install.sh | sudo sh
```

The script (`deploy/install.sh`, byte-identical to `site/install.sh`) will:

1. Check Docker and Docker Compose v2; if Docker is missing, offer to install it via the official `get.docker.com` script.
2. Ask how people reach the server: **1) automatic HTTPS** (Caddy takes ports 80 / 443 and gets a certificate; default) or **2) local port `127.0.0.1:7419` only** (you already run Nginx or a hosting panel, use a non-standard port such as `:8443`, or sit behind Cloudflare; the address may include a port, e.g. `voice.example.com:8443`).
3. Ask for the domain, whether to enable the audio relay SFU (recommended for more than 10 users), and whether to also run a TURN relay on this server (off by default), detecting the public IPv4 when needed (editable). Community name, accent color and email are no longer asked in the terminal; they moved to the web setup wizard.
4. Check for port conflicts (the local port in both modes, TCP 80 / 443 for Caddy, 3478 with TURN) and stop with the owning process if one is taken; when an active `ufw` / `firewalld` does not allow the needed ports, offer to open them (unattended runs only print a reminder and never change the firewall).
5. Generate a 48-hex-character recovery code `OWNER_CODE` and write `compose.yaml`, `.env` (`0600`), `Caddyfile` (Caddy mode) and `turnserver.conf` (with TURN, including the anti-pivot private-range deny list) into `/opt/rallyvox`, recording the directory in `/etc/rallyvox.dir`.
6. Write `/etc/sysctl.d/90-rallyvox.conf` to increase UDP socket buffers when SFU is enabled (see Section 3).
7. Pull the image, start the stack, install the host command `/usr/local/bin/rallyvox`, and print a **one-time web setup link** `https://<domain>/?setup=<key>`.

- If `.env` already exists in the install directory (or in a legacy default directory), the script refuses to overwrite it; use `sudo rallyvox` to manage the existing install.
- Unattended / CI environment variables: `RV_PROXY` (`caddy` / `none`), `RV_PORT`, `RV_DOMAIN`, `RV_NAME` (optional), `RV_SFU` (`y` / `n`), `RV_PUBLIC_IP`, `RV_TURN` (`y` / `n`), `RV_FIREWALL` (`y` / `n`), `RV_YES=1`; `RV_DIR` overrides the install directory; `RV_IMAGE` overrides the image (official release tags only: `:stable` or semantic versions like `:0.1.0`); `RV_CLI_URL` overrides where the host command is downloaded from.
- In local-port mode the script ends with the key reverse-proxy settings: proxy to `http://127.0.0.1:<port>`, forward `X-Real-IP`, and disable buffering with `proxy_buffering off` (required for live updates); see `deploy/nginx.conf` for a full template.
- In your cloud security group, allow TCP 80 and 443 for Caddy, UDP and TCP 3479–3486 for the SFU, and UDP/TCP 3478 plus UDP 49160–50160 for local TURN.

### First-Time Web Setup Wizard

Open the link printed at the end of the install (the key is derived from `OWNER_CODE` and never contains the code itself; it is wiped from the address bar as soon as the page loads) and finish in 4 steps:

1. **Health check**: HTTPS, audio relay (or mesh mode), SQLite and automatic backups. **Test voice UDP connectivity** checks from your browser whether your cloud security group lets the relay ports through, without asking for microphone access.
2. **Admin account**: username, display name, password, optional email.
3. **Site & community**: an optional site name; then either **Also create my first community** (name, what members call the group, accent color, whether people on this server can find and join it via public search) or **No community yet, admin only** (optionally letting regular users create communities).
4. **Email & finish**: optionally set up SMTP (one-click presets such as Gmail, Zoho Mail and Resend), or skip it.

You are signed in afterwards and the setup endpoint is closed for good. With a community you get a 7-day member invite link and the 8-digit channel ID; without one, open the server admin panel directly. If you open the bare domain instead of the link, paste the printed key or `OWNER_CODE` from `.env` in step 1. Only a brand-new database (no account with a password yet) shows the wizard; upgraded servers are unaffected, and registering the owner with `OWNER_CODE` on the **Register** tab still works.

### Host Management Menu (`sudo rallyvox`)

The installer sets up `/usr/local/bin/rallyvox`. **Updating the container image does not update this host script.** On older servers, replace it once to get the fixes for restoring a stopped server:

```sh
tmp=$(mktemp) && curl -fsSL https://rallyvox.app/rallyvox.sh -o "$tmp" &&
  sudo install -m 755 "$tmp" /usr/local/bin/rallyvox && rm -f "$tmp"
```

`sudo rallyvox` finds the install directory (the first of `RV_DIR` → `/etc/rallyvox.dir` → `/opt/rallyvox` → the legacy default directories that has both `compose.yaml` and `.env`, so older servers need no migration) and opens a numbered menu when run without arguments:

| # | Action |
| --- | --- |
| 1 | Status and voice health check: image, build ID, build time, image digest (or short local ID), containers, local health probe, relay / TURN port listeners, local firewall, recent backups |
| 2 | Live logs (Ctrl+C returns to the menu) |
| 3 | Upgrade to the latest release: hot backup `pre-upgrade-<time>.db`, pull, recreate, wait until ready |
| 4 | Back up now without downtime: export inside the container to `/app/data/backups`, then copy to `<install dir>/backups/` on the host |
| 5 | Restore from a backup (`sudo rallyvox restore`). Lists host and volume snapshots. Even if the server is stopped or cannot start, a temporary container can list and restore volume backups. After stopping the server, the script saves the current database as `before-restore-<time>.db` before replacing it. |
| 6 | Change the domain / switch between Caddy HTTPS and local port only / update the relay public IP |
| 7 | TURN relay: toggle a local coturn, show its address and secret, print the standalone relay installer |
| 8 | Show (masked by default) or reset the recovery code `OWNER_CODE` |
| 9 | Restart |
| 10 | Remove unused old images of this product only (never a global `docker system prune`) |
| 11 | Uninstall: containers, config and the command only (data volume and backups kept), or wipe everything after typing `YES` |

Subcommands work too: `rallyvox status`, `logs`, `update`, `backup`, `restore`, `domain`, `turn`, `code`, `restart`, `clean`, `uninstall`. Before rewriting `compose.yaml` it keeps a copy as `compose.yaml.bak-<time>`.

### Upgrade and Rollback

Run `sudo rallyvox status` (menu 1) and record the install directory, current build ID and image digest. Run `sudo rallyvox upgrade` (menu 3). It creates a hot backup named `pre-upgrade-<time>.db` before pulling the image, recreating the containers and waiting for readiness. Resolve any backup failure before proceeding. Check status again, verify the build ID and test sign-in and voice.

To roll back, run `sudoedit .env` in the install directory and select an old version tag or `ghcr.io/rallyvox/rallyvox:sha-<previous-7-character-build>`. Prefer the recorded build ID when hotfixes share a version. Standard installs use `RALLYVOX_IMAGE=`, for example `RALLYVOX_IMAGE=ghcr.io/rallyvox/rallyvox:sha-a1b2c3d`. Change `IMAGE=` only if your custom Compose file references `${IMAGE}`. Replace the default directory below if needed.

**Roll back the image only** if the old version can read the current database. This preserves all changes since the upgrade.

```sh
cd /opt/rallyvox && sudo docker compose pull && sudo docker compose up -d
sudo rallyvox status
```

**Roll back the image and restore a database snapshot** if the upgrade failed or you need to undo database changes. Switch back to the old image as above, then pull and restore directly. This overwrites changes made after the snapshot.

```sh
cd /opt/rallyvox && sudo docker compose pull && sudo rallyvox restore
sudo rallyvox status
```

Menu 5 works even when the service is stopped. Choose the pre-upgrade `pre-upgrade-*.db` snapshot from the host or volume, or `pre-deploy-*.db` for automatic updates. After confirmation the script stops the service, saves the existing database as `before-restore-*.db` in the volume, restores the snapshot, removes the `-wal` and `-shm` files, restarts and waits for readiness.

Once the server is stable, set the same image variable in `.env` back to `ghcr.io/rallyvox/rallyvox:stable` before resuming normal upgrades.

### Manual Deployment

1. Download `compose.yaml`, `.env.example`, and the `deploy/` directory. Copy `.env.example` to `.env` and fill in `PUBLIC_ORIGIN`, `GUILD_NAME`, and `OWNER_CODE` (used to register the Channel Owner and reset their password; keep it unpredictable). Leave `INVITE_CODE` empty unless you want a permanent static code — in-app invite links are preferred. Generate a strong secret with:

   ```sh
   node -p "require('node:crypto').randomBytes(24).toString('hex')"
   ```

2. Choose a startup profile:

   | Scenario | Command |
   | --- | --- |
   | Server only (behind your own nginx / reverse proxy) | `docker compose up -d` |
   | With automatic HTTPS (Caddy, requires ports 80 / 443) | `docker compose --profile https up -d` |
   | With automatic HTTPS + TURN relay | `docker compose --profile https --profile turn up -d` |

   When using Caddy, set `DOMAIN`, `PUBLIC_ORIGIN=https://<DOMAIN>`, and `TRUST_PROXY=1` in `.env`. When using your own nginx, proxy to `127.0.0.1:7419`, disable buffering (`proxy_buffering off`) on `/events` and `/overlay-events`, and forward `X-Real-IP` (see `deploy/nginx.conf`).
3. Update: `docker compose pull && docker compose up -d`.
4. Non-standard HTTPS ports: if ports 80 / 443 are blocked by your host or ISP, skip Caddy, terminate TLS with nginx on a custom port (e.g. `8443`), include the port in `PUBLIC_ORIGIN`, and issue certificates via certbot DNS-01.

### TURN Relay

Cross-region and strict-NAT voice connectivity depends on WebRTC reachability. Direct connections are tried first; if players behind symmetric NATs or cross-continent links suffer drops, deploy the bundled coturn relay:

- Place TLS certificates in `deploy/certs/` (`fullchain.pem`, `privkey.pem`), adjust `deploy/turnserver.conf` if needed, and start with `--profile turn`. Open ports `3478` (UDP/TCP), `5349` (TCP), and `49160–50160` (UDP).
- Set `TURN_URLS`, `TURN_SECRET`, `TURN_REALM`, and (on NAT cloud VMs) `TURN_EXTERNAL_IP=<public-ip>/<private-ip>` in `.env`. The server mints 24-hour ephemeral credentials per user.
- Set `ICE_RELAY_ONLY=1` only if you want to force all traffic through TURN (not recommended on low-bandwidth VMs; leave `0` so TURN acts as a fallback).
- Players running full-tunnel VPN / TUN proxies should bypass the voice / TURN server IP to avoid extra latency or dropped UDP.
- **The admin panel takes precedence**: relay URLs, the shared secret and the relay-only switch can be set under **Server admin → Network & email → TURN relay** and apply immediately, without editing `.env` or restarting. Values saved in the panel override `TURN_URLS` / `TURN_SECRET` / `ICE_RELAY_ONLY`; **Use environment** falls back to `.env`.
- For a relay on the same server, answer yes in the one-line installer, or toggle the local coturn later with `sudo rallyvox` (menu 7).

### Standalone Relay Server (`install-turn.sh`)

When the main server runs elsewhere and a separate machine (e.g. in Hong Kong, Japan or Singapore) should only relay, run as `root` on that machine:

```sh
curl -fsSL https://rallyvox.app/install-turn.sh | sudo sh
```

The script (`deploy/install-turn.sh`, byte-identical to `site/install-turn.sh`) detects the public and private IPv4 (writing `external-ip=<public>/<private>` and `allowed-peer-ip` behind cloud NAT), generates a 48-character random shared secret and writes a config with the same security baseline as `deploy/turnserver.conf` (`use-auth-secret`, port 3478, relay ports 49160–50160, private ranges denied to prevent pivoting, per-user 12 / total 600 quotas). It prefers Docker (`coturn/coturn:4.6` in `/opt/rallyvox-turn`) and falls back to the system package (`apt` / `dnf` install of `coturn` plus systemd) when Docker is missing or Docker Hub is unreachable, then offers to open `ufw` / `firewalld`.

Copy both URLs as a single comma-separated value into **Server admin → Network & email → TURN relay** on the main server. The installer substitutes your public IP in `turn:<public-ip>:3478?transport=udp,turn:<public-ip>:3478?transport=tcp`. Paste the shared secret into its own field and save. Changes apply immediately. Allow UDP/TCP 3478 and UDP 49160–50160 in your cloud security group.

For unattended installs, use `RV_TURN_IP`, `RV_TURN_LOCAL_IP`, `RV_TURN_REALM`, `RV_TURN_SECRET`, `RV_TURN_METHOD=docker|native` and `RV_YES=1`.

### Image Tags

Always use `ghcr.io/rallyvox/rallyvox:stable` for production deployments. It tracks official `v*` releases and server-only fix releases published by maintainers (the `docker` workflow run manually with `publish_stable`, versioned from `package.json`) only, and provides multi-arch images for `linux/amd64` and `linux/arm64`. Both `compose.yaml` and the one-line installer default to `:stable`. (`:latest` tracks every commit on `main` and is intended for internal developer testing only.)

### Multi-Community Switcher on One Domain (`HUB_DOMAIN`)

If you host multiple instances under subdomains of the same root domain (e.g. `eu.example.com`, `us.example.com:8443`), set the root domain in each instance's `.env`:

```ini
HUB_DOMAIN=example.com
```

- Visited instances are stored in a browser-side cross-subdomain cookie `rv_guilds` (host/port, community name, accent color; max 10 entries; **no credentials or session tokens**). Once 2+ instances are recorded, a switcher appears next to the community name in the top bar and on the login dialog. All jumps use `https://`.
- Accounts and sessions remain strictly isolated per instance.
- Only activates when the request `Host` matches `HUB_DOMAIN` or one of its subdomains. Invalid domain syntax causes the server to refuse startup.

### Custom Community URLs (`/g/<prefix>` and Wildcard Subdomains with `BASE_DOMAIN`)

The server administrator can give any community a prefix (3–24 lowercase letters, digits or hyphens, e.g. `alpha`) under **Server admin → All communities → Domain prefix**. After ticking **Let channel owners set a custom domain prefix** under **Server policy**, each community's channel owner can also change it in **Community settings → Overview**.

- **Zero-config short path**: once a prefix is set, `https://ab.com/g/alpha` works right away (also on non-standard ports such as `:8443`). It opens that community's login / sign-up page, and invite links switch to this address automatically.
- **Wildcard subdomains (optional)**: enter `ab.com` under **Server policy → Wildcard root domain** (or set `BASE_DOMAIN=ab.com` in `.env`; the panel wins). After the two steps below, every prefix gets `https://alpha.ab.com`. Session cookies are scoped to `.ab.com`, so members stay signed in across subdomains. EVE SSO callbacks keep using `PUBLIC_ORIGIN`, so there is no need to register every subdomain with CCP. **Dedicate this root domain to RallyVox**: any other sensitive service under the same root domain (admin panels, webmail, other sites) would also receive this session cookie, so use a separate root domain for them (standalone portal mode only issues single-host cookies and is not affected).
- **Standalone portal mode**: when enabled for a community, opening its subdomain hides the community rail on the left (the server administrator still gets a shield button in the top bar). A standalone subdomain only issues a session cookie for itself (not for `.ab.com`), so separate servers under the same root domain (such as `us.ab.com`) never sign each other out; signing out there also clears any older `.ab.com` session.

> **On a `:8443` server without an ICP filing in mainland China, or behind your own Nginx without a wildcard certificate, just use `/g/prefix`**: no certificate, live as soon as the prefix is set; leave the root domain empty under Server policy. Wildcard subdomains below are optional.

Two steps for wildcard subdomains:

1. Add a wildcard DNS record `*.ab.com` → your server IP (keep the record for `ab.com` itself).
2. With Caddy, run `sudo rallyvox` → 6 (Domain / access mode / public IP) → 4, or edit your `Caddyfile` by hand (the global options block must come first in the file; append the `*.ab.com` site block at the end), then restart Caddy:

```caddyfile
{
	on_demand_tls {
		ask http://rallyvox:7419/internal/tls-ask
	}
}

*.ab.com {
	tls {
		on_demand
	}
	encode gzip
	reverse_proxy rallyvox:7419 {
		header_up X-Real-IP {remote_host}
		flush_interval -1
	}
}
```

`/internal/tls-ask` only answers requests sent directly from the same host or a private network (such as the Docker network) without `X-Forwarded-For` / `X-Real-IP` headers. It returns 200 for the main site domain and for existing `<prefix>.ab.com` names, and 404 for everything else, so Caddy never requests certificates for random subdomains and cannot be pushed into Let's Encrypt rate limits. If you run your own nginx, provide a `*.ab.com` wildcard certificate (certbot DNS challenge) and set `server_name ab.com *.ab.com`. Without Caddy, `sudo rallyvox` → 6 → 4 changes no files and only prints an Nginx block with your local port and a block for a shared external Caddy, ready to copy.

**Wildcard certificate for your own Nginx with Cloudflare DNS (3 steps)**: the Certbot DNS challenge does not need ports 80/443, so it also works on servers in mainland China without an ICP filing (replace `ab.com` with your root domain):

```bash
# 1. Install Certbot and the Cloudflare DNS plugin, then save an API token (permission: Zone → DNS → Edit)
sudo apt install -y certbot python3-certbot-dns-cloudflare
sudo mkdir -p /etc/letsencrypt && echo 'dns_cloudflare_api_token = YOUR_API_TOKEN' | sudo tee /etc/letsencrypt/cloudflare.ini >/dev/null && sudo chmod 600 /etc/letsencrypt/cloudflare.ini
# 2. Issue the main and wildcard certificate (DNS challenge)
sudo certbot certonly --dns-cloudflare --dns-cloudflare-credentials /etc/letsencrypt/cloudflare.ini -d ab.com -d '*.ab.com'
# 3. Renewal hook: Certbot renews on its own timer and reloads Nginx after each renewal
printf '%s\n' '#!/bin/sh' 'systemctl reload nginx' | sudo tee /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh >/dev/null && sudo chmod 755 /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh
```

The certificate lands in `/etc/letsencrypt/live/ab.com/`. In Nginx use `server_name ab.com *.ab.com;` and keep `proxy_set_header Host $host;` (the server recognises community subdomains by Host), then enter `ab.com` as the root domain under Server admin → Server policy.

### Server Admin & Community Creation

The server administrator (`superAdmin`) is the account created in the first-time setup wizard (or registered with the recovery code `OWNER_CODE`; when upgrading from `v0.2.x`, the existing owner becomes the server administrator automatically). Being the server administrator is separate from owning a community: the administrator may join no community at all, or join one as a regular member. The shield button above "+" in the community rail opens **Server admin**, visible to the server administrator only; with no community joined, the empty-community page also offers **Open server admin**:

- Overview & operations: communities, accounts, online, in voice; audio relay status and **Test voice UDP connectivity**; back up now / download snapshot; recent runtime errors.
- Network & email: hot configuration of SMTP and the TURN relay (see below).
- Server policy: site name (shown on the sign-in page of the bare domain), whether regular users may create communities, the per-user limit (1–20, default 3), and whether sign-up requires email verification.
- All communities: every community on the server, including ones the administrator has not joined, with open / delete actions.

If you forget the administrator password, use `OWNER_CODE` under **Server admin password recovery** on the sign-in page: it resets the server administrator first, and only falls back to the default community's owner on old databases without one.

By default only the server administrator can create communities and toggles this in the panel. Setting `ALLOW_USER_CREATE_GUILD=1` in `.env` forces it on (the panel shows it as on and locked).

### Sign-up Email Verification (SMTP, Optional)

The easiest way is step 4 of the setup wizard, or later **Server admin → Network & email**: saving applies immediately, without editing `.env` or restarting. **Settings saved in the panel take precedence over the environment variables below**; **Use environment** falls back to `.env`. With neither configured, outgoing mail and email verification are off and sign-up is unchanged. You can also configure outgoing mail in `.env` (the server only needs outbound access to your mail provider's SMTP port; no extra components):

```ini
SMTP_HOST=smtp.example.com
SMTP_PORT=465
SMTP_USER=noreply@example.com
SMTP_PASS=<SMTP password or app password>
SMTP_FROM=noreply@example.com
```

- `SMTP_SECURE`: `1` for implicit TLS, `starttls` to upgrade a plain connection, `0` for plain text (internal relays only). When omitted it follows the port: 465 → `1`, 587 → `starttls`, anything else → `0`. Certificates are verified strictly against the system roots.
- Authentication runs only when both `SMTP_USER` and `SMTP_PASS` are set; leave both empty to skip it. `SMTP_FROM` defaults to `SMTP_USER`; with neither set, SMTP counts as not configured.
- Check the mail status under **Server admin → Network & email** and send a test email, then tick the email verification option under **Server policy** and save. Alternatively set `SMTP_REQUIRE_VERIFY=1` in `.env` to force it on (it also requires a working SMTP setup and has no effect without one, so sign-up cannot be locked by mistake).
- Once on, new accounts that sign up with an invite must enter an email address and the 6-digit code sent to it: valid for 10 minutes, void after 5 wrong tries. A code is only sent after a valid invite code is entered; one email gets at most one code per 60 seconds, and one IP at most 10 per hour. Each email can register only one account. Sign-up with `OWNER_CODE` needs no verification, and EVE sign-in is unaffected.
- The email address is visible only to its owner under **Personal settings → Account**, never in member lists. Codes live in memory only; after a restart users request a new one.
- Many cloud providers block outbound port 25; use your mail provider's port 465 or 587.

### Enabling the Audio Relay / SFU (Required for > 12 Users)

The Docker image bundles `/usr/local/bin/rallyvox-sfu` (both `amd64` and `arm64`), disabled by default. Add two lines to `.env` and run `docker compose up -d`:

```ini
SFU_BIN=/usr/local/bin/rallyvox-sfu
SFU_PUBLIC_IP=<your-server-public-ip>
```

- Open `3479–3486/udp` and `3479–3486/tcp` in the cloud security group and host firewall. Each worker uses the same port number for both protocols. Keep host and container port numbers identical in `compose.yaml` when changing `SFU_PORT` or `SFU_WORKERS`. The default worker count is the CPU count capped at eight.
- UDP has higher priority. Passive ICE-TCP is enabled by default (`SFU_TCP=1`). Set `SFU_TCP=0` for UDP only. A worker that cannot bind its TCP port continues with UDP.
- Under **Voice & Network Diagnostics**, **Network compatibility mode (TCP / Relay)** reconnects this device through TCP/TLS TURN when available. Otherwise it uses the SFU's passive TCP candidate if direct connections are allowed. After two consecutive SFU connection failures, the client tries compatibility mode once per voice session. If the attempt fails, normal retries resume. A manually enabled preference stays on until you switch it off. The UDP connectivity probe still tests UDP.
- **Linux batch I/O**: on Linux, batched UDP I/O (`recvmmsg`/`sendmmsg`, `SFU_BATCH_IO=1`) and a higher per-loop transmit budget are enabled automatically with no extra configuration. To troubleshoot older kernels or restricted containers, set `SFU_BATCH_IO=0` in `.env` to fall back to single-packet syscalls.
- **Adaptive voice** is on by default. Set `SFU_ADAPTIVE=0` to disable room tiers and priority ducking. The room limits below count ordinary speakers per listener and are capped by `SFU_LOUDEST`. Pinned speakers use separate slots.

  | Users in room | Uplink target | Packet duration at negotiation | Ordinary speakers |
  | --- | --- | --- | --- |
  | Under 50 | 40 kbps | 20 ms | 6 |
  | 50-149 | 32 kbps | 20 ms | 4 |
  | 150 or more | 24 kbps | 40 ms | 3 |

  Tiers rise immediately and fall below 135 and 45 users. Bitrate changes live. Commanders, room managers and members with priority permission keep at least 32 kbps. During priority speech and for 300 ms after the last voiced packet (at or above `-60 dBov`, or without an audio-level header), `SFU_DUCK_LOUDEST=2` further limits ordinary speakers (range 0 to `SFU_LOUDEST`).
- **Outbound bandwidth** uses `SFU_EGRESS_MBPS` in decimal Mbps across all workers (default 0, disabled). It works independently of fleet protection. At 90% of the budget the SFU reduces ordinary speakers in busy rooms. Recovery starts after sustained use below 75%. This is a soft budget because pinned speakers remain eligible.
- **Upgrading**. The default `SFU_LOUDEST=4` caps even small rooms at four ordinary speakers. Both protection modes use `SFU_FLEET_MIN_LOUDEST` (default 1), clamped between 0 and `SFU_LOUDEST`. Refresh open browser tabs after upgrading to load live bitrate control.
- **High-load protection mode (`SFU_FLEET_PROTECT`, optional)**: off by default (`0`). For servers facing extreme concurrent cross-talk or tight CPU headroom, add the following to `.env` and restart:

  ```ini
  SFU_FLEET_PROTECT=1
  # Minimum normal concurrent speakers kept per degraded channel (default 1, range 0–SFU_LOUDEST)
  SFU_FLEET_MIN_LOUDEST=1
  ```

  When enabled, it works independently of CPU core count and stays idle until a worker detects sustained queue age, slow loops, ingress saturation, or write backpressure: it prioritizes commander voice across ingress and transmit queues and steps down normal speaker slots only for contested high-load channels without affecting quiet channels. Once load stays stable for ~1 second, degraded channels smoothly step back up to full `SFU_LOUDEST`.

#### Sizing and Linux tuning for large groups

We tested a 4 vCPU / 8 GB Linux cloud VM with a separate load generator on the same LAN. Check both outbound bandwidth and packets per second (PPS).

- For everyday calls with 50–300 users, 2 vCPUs and 2 GB suffice. The 4 vCPU / 8 GB VM handled 500 users in one room with 25 simultaneous speakers plus two commanders (229 Mbps, 200,000 PPS) or 1,000 across rooms with 29 speakers (~220 Mbps, 190,000 PPS). For heavy cross-talk in a single room of 800–1,000 users, choose at least 400,000 PPS.
- For large groups on Linux Docker, use `network_mode: host` on the `rallyvox` service to bypass bridge NAT. At 1,000 users, CPU time spent on `softirq` under heavy load fell from 27.6% to ~2.4%. Relay P95 with two commanders fell from 7.46 ms to 6.33 ms. Remove the service’s `ports` mappings, restrict port 7419 to the reverse proxy and point the proxy upstream at the host.
- On four cores, the default `SFU_WORKERS=4` outperformed 3. For overload, consider `SFU_FLEET_PROTECT=1`. With 1,000 users in one room and 25 competing speakers, command audio maintained 100% delivery and its relay P95 fell from 21.34 ms to 12.01 ms.

### Multiple Entry Nodes and Hiding the Origin (`EXTRA_ORIGINS`, `SFU_PUBLIC_IPS`, Optional)

To let members connect through nearby entry nodes (for example one in Asia and one in North America) that forward web and voice traffic to a single origin server without exposing the origin's IP, add to the origin's `.env`:

```ini
# Extra allowed entry origins (comma-separated full origins); they pass the same-origin check for write requests just like PUBLIC_ORIGIN, others are still rejected
EXTRA_ORIGINS=https://cn.voice.example.com,https://us.voice.example.com
# Advertise the matching entry IP for both UDP and TCP host candidates.
SFU_PUBLIC_IPS=cn.voice.example.com=1.2.3.4,us.voice.example.com=5.6.7.8
```

- Forward UDP and TCP `3479–3486` unchanged from each entry node to the origin. Reverse-proxy HTTPS to the origin with the original `Host` header. Nginx needs `proxy_set_header Host $host;` and Caddy preserves the header by default.
- `SFU_PUBLIC_IPS` matches the request `Host` (port removed, case-insensitive). On a match, the UDP and TCP host candidates in the voice answer are rewritten to that entry's IP. Other host names (including `PUBLIC_ORIGIN` itself) keep using `SFU_PUBLIC_IP`. The server refuses to start if either setting is malformed.
- Sign-ins are not shared between entries on different domains, so switching entries means signing in again. EVE SSO callbacks and the activation and temporary guest links returned by the API still use `PUBLIC_ORIGIN`.

### Soft Limits (`MEMBER_MAX`, `ROOM_MAX`, `LISTEN_MAX`, `MAX_ONLINE`, Optional)

Unset values keep the defaults; out-of-range values are clamped. Restart to apply.

| Variable | Meaning | Default | Range |
| --- | --- | --- | --- |
| `MEMBER_MAX` | Permanent members per community (enforced for invite sign-ups, joining by channel number, API sync and EVE sign-in; temporary guests do not count) | 500 | 50–5000 |
| `ROOM_MAX` | Channels per community (including second- and third-level channels) | 40 | 10–200 |
| `LISTEN_MAX` | Channels each person can monitor at once (only with the SFU enabled) | 2 | 1–8 |
| `MAX_ONLINE` | Accounts online at the same time across the whole server: all communities combined, temporary guests included; new real-time connections beyond it are rejected | 500 with the SFU, 12 in mesh mode | Not clamped; size it to your server |

If you raise the limits, also review the server size and the SFU slot count (`SFU_SLOTS`). For 16 workers (`SFU_WORKERS=16`), extend the Compose mappings and firewall rules to `3479-3494/udp` and `3479-3494/tcp`.

### Hardening the External API (`BOT_API_LOCAL_ONLY`, `BOT_DELETE_ORPHAN`, Optional)

- `BOT_API_LOCAL_ONLY=1`: the external API (`/api/v1/*`) only answers requests sent directly from this machine or the local network. Requests through a reverse proxy (carrying `X-Forwarded-For` / `X-Real-IP`) or from a public address get 403 before the token is checked. Your membership system must then call a local or internal address (`http://127.0.0.1:7419` on the same host, `http://rallyvox:7419` on the same Docker network).
- `BOT_DELETE_ORPHAN=1`: after the API removes a member, the account is physically deleted together with its sessions if it belongs to no community and is not the site admin. Off by default (the global account is kept, so a later sync reattaches it with its voice time). Override per call with `?deleteOrphan=1` / `0`; see [BOT-API.en.md](BOT-API.en.md).

### Backup Directory

The container root filesystem is read-only; only `/app/data` is writable. Scheduled online backups default to `/app/data/backups`. Any custom `BACKUP_DIR` must remain inside `/app/data`. Copy backups off-host periodically:

```sh
docker compose cp rallyvox:/app/data/backups ./backups
```

### Automatic Updates (Docker)

When a `v*` release tag is published, CI updates `:stable`. Point `RALLYVOX_IMAGE` in `.env` to `ghcr.io/rallyvox/rallyvox:stable` and install the updater script (requires `curl` on the host):

```sh
install -o root -g root -m 755 deploy/rallyvox-docker-deploy.sh /usr/local/bin/rallyvox-docker-deploy
```

On each run, the script pulls the image → exits immediately if unchanged (no backup or restart, zero voice interruption) → runs an online SQLite backup into `/app/data/backups/pre-deploy-<timestamp>.db` (keeps 5) → recreates only the app container (leaving Caddy / coturn untouched) → runs a 15-second health check; on failure, it re-tags and rolls back to the previous image and exits with code `1`.

- Rollback restores the previous container image only (**not** the database); restore `pre-deploy-*.db` manually via Section 4 if needed.
- Failed image digests are recorded in `/var/lib/rallyvox-docker-deploy/failed` so timers will not restart-loop on a broken release; pushing a new release automatically clears the block.
- Default settings are `COMPOSE_DIR=/opt/rallyvox`, `SERVICE=rallyvox`, and `HEALTH=http://127.0.0.1:7419/api/state`. Override them in `/etc/rallyvox-docker-deploy.env`:

  ```sh
  COMPOSE_DIR=/srv/my-voice
  SERVICE=rallyvox
  HEALTH=http://127.0.0.1:7419/api/state
  ```

- The script does not self-update; sync updates from the repository manually.

Choose one trigger method:

**Option A: GitHub Actions SSH Trigger** (when SSH is reachable from GitHub)

1. Generate a dedicated deploy key (`ssh-keygen -t ed25519 -f deploy_key -N ""`) and restrict it in the server's `authorized_keys`:

   ```
   command="sudo /usr/local/bin/rallyvox-docker-deploy",no-port-forwarding,no-X11-forwarding,no-agent-forwarding ssh-ed25519 AAAA... deploy
   ```

   Drop `sudo` if logging in as `root`; for non-root users, grant passwordless sudo only for `/usr/local/bin/rallyvox-docker-deploy`.
2. Add repository Secrets under **Settings → Secrets and variables → Actions**:

   | Secret | Required | Description |
   | --- | --- | --- |
   | `DEPLOY_HOST` | Yes | Server hostname or IP |
   | `DEPLOY_KEY` | Yes | Private key from step 1 |
   | `DEPLOY_USER` | No | SSH user (default `root`) |
   | `DEPLOY_PORT` | No | SSH port (default `22`) |
   | `DEPLOY_HOST_KEY` | Yes | The server's host key, i.e. the output of `ssh-keyscan -p <port> <host>` (verify the fingerprint on the server with `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub`). Host keys are always checked strictly; if `DEPLOY_HOST` and `DEPLOY_KEY` are set but this is empty, the deploy step fails instead of trusting a first-seen key |
   | `DEPLOY_CMD` | No | Remote command (default `/usr/local/bin/rallyvox-docker-deploy`) |

**Option B: Systemd Pull Timer (Every 2 Minutes)** (no inbound SSH required)

```sh
install -m 644 deploy/rallyvox-docker-pull.service deploy/rallyvox-docker-pull.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now rallyvox-docker-pull.timer
```

Public images require no `docker login`. Check logs with `journalctl -u rallyvox-docker-pull`.

## 2. Linux Bare-Metal Deployment

Requires Node.js 22.13 or later (`/usr/bin/node`), with zero `npm install` needed.

1. Create a system user, data directory, and application directory:

   ```sh
   useradd --system --home /var/lib/rallyvox --shell /usr/sbin/nologin rallyvox
   install -d -o rallyvox -g rallyvox -m 700 /var/lib/rallyvox
   install -d /opt/rallyvox
   # Copy server.mjs store.mjs package.json LICENSE server/ public/ plugins/ into /opt/rallyvox
   ```

2. Configuration: copy `.env.example` to `/etc/rallyvox.env` (`chmod 600`), set `PUBLIC_ORIGIN`, `OWNER_CODE`, `DATA_DIR=/var/lib/rallyvox`, and `TRUST_PROXY=1`.
3. Systemd service: copy `deploy/rallyvox.service` to `/etc/systemd/system/`, then run `systemctl daemon-reload && systemctl enable --now rallyvox`. The unit locks the filesystem read-only except `/var/lib/rallyvox` (add custom `BACKUP_DIR` paths to `ReadWritePaths`).
4. Reverse proxy: use `deploy/nginx.conf` with your domain and TLS certs. `/events` and `/overlay-events` disable buffering and raise idle timeouts to 1 hour so SSE streams stay alive.
5. Optional bare-metal auto-updater: install `deploy/rallyvox-pull.sh` and `deploy/rallyvox-deploy.sh` to `/usr/local/bin/` (without `.sh`) and enable `rallyvox-pull.timer`. Only stable `vX.Y.Z` tags qualify. The updater stops after three consecutive deployment failures for the same tag. A new stable tag resets the counter. Remove `/var/lib/rallyvox-deploy/version.failed` to retry the same tag immediately.

### Installing & Updating the SFU Binary (Bare-Metal)

Avoid compiling Rust on low-RAM VMs. Extract the static musl binary from the official image (works on any matching-arch Linux):

```sh
docker create --name sfu-tmp ghcr.io/rallyvox/rallyvox:stable
docker cp sfu-tmp:/usr/local/bin/rallyvox-sfu .
docker rm sfu-tmp
```

Or build from source on a matching-arch build host (`cd sfu && cargo build --release`, output at `sfu/target/release/rallyvox-sfu`). Install atomically and restart:

```sh
install -m 755 rallyvox-sfu /usr/local/bin/rallyvox-sfu.new
mv /usr/local/bin/rallyvox-sfu.new /usr/local/bin/rallyvox-sfu
systemctl restart rallyvox
```

Set `SFU_BIN=/usr/local/bin/rallyvox-sfu` and `SFU_PUBLIC_IP=<public-ip>` in `/etc/rallyvox.env`.

## 3. 300-Player Voice: Network & Kernel Tuning

### Ports & Firewall

| Purpose | Ports | Notes |
| --- | --- | --- |
| Web & API | TCP 443 (or custom HTTPS port) | Proxied via nginx / Caddy to `127.0.0.1:7419`; do not expose 7419 publicly |
| Audio Relay (SFU) | UDP + TCP 3479–3486 | One port per worker starting at `SFU_PORT` |
| TURN Relay | UDP + TCP 3478, TCP 5349 (TLS) | Fallback when direct SFU UDP is blocked |
| TURN Media Range | UDP 49160–50160 | Matches `min-port` / `max-port` in `deploy/turnserver.conf` |

Open these in both your cloud security group and host firewall (`ufw` / `iptables` / `nftables`).

### `SFU_PUBLIC_IP` Must Be Your Public IP

The SFU advertises this IP in WebRTC ICE candidates. If unset, it defaults to `127.0.0.1` and remote players cannot connect to voice.

- On cloud VMs with private NICs behind 1:1 NAT, keep `SFU_BIND=0.0.0.0` and set `SFU_PUBLIC_IP` to the public IPv4 address.
- Use an IP address, not a hostname.
- If not using the SFU, remove or comment out the line — **do not leave `SFU_PUBLIC_IP=` blank**, or the SFU will exit on startup.

### UDP Socket Buffers

Linux defaults to ~200 KB UDP buffers, which causes packet drops during large fleet fights. Create `/etc/sysctl.d/90-rallyvox.conf` on the **host** (including Docker hosts):

```ini
net.core.rmem_max=16777216
net.core.wmem_max=16777216
net.core.rmem_default=2097152
```

Apply with `sysctl --system` and restart the service.

### TURN Quota

`deploy/turnserver.conf` configures `total-quota=600` across 1,001 relay ports to leave headroom for 300 users. On bandwidth-constrained hosts, keep TURN as a fallback (`ICE_RELAY_ONLY=0`).

## 4. Backup & Restore

All persistent data (accounts, channels, chat history, uploaded images) lives in a single SQLite file `guild.db` inside your data directory.

- `MAX_IMAGE_STORAGE_MB` caps total chat image storage at 256 MiB by default. Set it to `0` to disable the cap. If your server already stores more than 256 MiB of chat images, raise or disable the cap before upgrading. Existing images remain available, but new uploads return HTTP 507 until they fit within the limit.
- `DISK_LOW_MB` defaults to 256 MiB. Diagnostics reports `disk_low` when free space falls below this threshold on the data volume or the scheduled backup volume. Set it to `0` to disable the warning. The backup free-space check remains active.
- **Scheduled online backups**: runs every 24 hours without downtime or blocking writes, stored at `<data-dir>/backups/guild-<date>-<time>.db` (retains 7 copies). Configure via `BACKUP_INTERVAL_HOURS` (`0` disables), `BACKUP_KEEP`, and `BACKUP_DIR`.
- **Manual online backup** (safe while running):

  ```sh
  # Bare-metal:
  node --disable-warning=ExperimentalWarning /opt/rallyvox/server/backup.mjs /var/lib/rallyvox /root/guild-manual.db
  # Docker:
  docker compose exec rallyvox node --disable-warning=ExperimentalWarning server/backup.mjs /app/data /app/data/guild-manual.db
  ```

- **Never copy `guild.db` directly while the server is running** — recent writes reside in `guild.db-wal` and a raw copy can yield stale or corrupted data.
- Sync backups off-host via `rsync`, `scp`, or object storage.
- **One-step Docker backup and restore**: `sudo rallyvox` menu 4 makes a hot backup and copies it to `<install dir>/backups/` on the host; menu 5 restores a chosen snapshot (stops the server, saves the current database, removes stale `-wal` / `-shm`, then starts again), equivalent to the manual steps below.

### Restore

Stop the service first and remove old `-wal` / `-shm` files before replacing `guild.db`:

```sh
# Bare-metal:
systemctl stop rallyvox
rm -f /var/lib/rallyvox/guild.db-wal /var/lib/rallyvox/guild.db-shm
cp /var/lib/rallyvox/backups/guild-<date>-<time>.db /var/lib/rallyvox/guild.db
chown rallyvox:rallyvox /var/lib/rallyvox/guild.db
systemctl start rallyvox
```

```sh
# Docker:
docker compose stop rallyvox
docker compose run --rm --no-deps --entrypoint sh rallyvox -c \
  'rm -f /app/data/guild.db-wal /app/data/guild.db-shm && cp /app/data/backups/guild-<date>-<time>.db /app/data/guild.db'
docker compose up -d
```

## 5. Monitoring & Troubleshooting

- Create a read-only Bot API token with only `ops:read` under **Community settings → Integrations → API tokens** and poll `GET /api/v1/diagnostics` for online counts, SFU status/stats, backup health, config warnings (`checks`), and recent runtime errors (see [BOT-API.en.md](BOT-API.en.md) §3.7). It contains zero secrets, member names, or chat content.
- Each worker reports `txBytes` as successful UDP payload bytes in each roughly 5-second window, excluding IP and UDP headers. `egressBps` is the latest roughly 100 ms rate in bytes per second (not bits per second; multiply by 8 / 1,000,000 for Mbps), including an estimated 28 bytes per packet for IPv4 and UDP. The budget uses a 500 ms moving average of the combined rate. `egressLimited` indicates budget pressure or a reduced room limit while the budget is enabled.
- Set `SFU_STATS=1` to log SFU packet rates every 5 seconds (including `rxCalls`/`txCalls` batch syscall counts and high-load protection counters `fleetProtect`, `protectLevel`, `protectRooms`, `protectDrops`, and `cmdIngressSaved`).
- Systemd logs: `journalctl -u rallyvox` and `journalctl -u rallyvox-docker-pull`.

## 6. Pre-Launch Verification Checklist (Large Fleets)

Before running a 300-player op on a fresh deployment, verify on the real host:

1. **Graceful shutdown**: stopping the service finishes within 15 seconds with zero errors and no leftover `guild.db-wal` (or 0 bytes).
2. **SFU crash recovery**: while users are in voice, run `pkill -ABRT rallyvox-sfu`; logs should report an automatic 2-second restart, clients should reconnect automatically, and `sfu.restarts` in `/api/v1/diagnostics` increments by 1.
3. **Multi-network voice & TURN fallback**: test 3+ clients across different networks (including mobile hotspot), then verify voice still works with `ICE_RELAY_ONLY=1` or UDP blocked.
4. **EVE SSO & Sync** (if enabled): verify login, alt binding, main switching, and role mapping against CCP SSO.
5. **Windows desktop app**: test global push-to-talk, click-through overlay, and desktop notifications while a game is in the foreground.
6. **Multi-arch Docker**: verify `rallyvox-sfu` starts cleanly and scheduled backups write into `/app/data/backups` under `read_only: true`.
