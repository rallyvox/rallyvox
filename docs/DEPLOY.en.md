**[简体中文](DEPLOY.md)**

# Deployment Guide

Choose either **Docker** (Section 1, recommended) or **Linux Bare-Metal** (Section 2). The port, firewall, and kernel tuning in Section 3 apply to both methods. For more than 12 concurrent voice users, you must enable the built-in Rust audio relay (SFU).

## 1. Docker Deployment

### One-Line Installer (Recommended)

On a Linux server with Docker and Docker Compose v2 (your domain already points to this server and ports 80 / 443 are free), run as `root`:

```sh
curl -fsSL https://rallyvox.app/install.sh | sudo sh
```

The script (`deploy/install.sh`, byte-identical to `site/install.sh`) will:

1. Check Docker and Docker Compose v2; if Docker is missing, offer to install it via the official `get.docker.com` script.
2. Prompt for your domain, community name, and whether to enable the audio relay (auto-detecting public IPv4 when enabled, editable).
3. Generate a 48-hex-character owner recovery code and write `compose.yaml` (server + Caddy automatic HTTPS), `.env` (`0600`), and `Caddyfile` into `/opt/echo-guild`.
4. Write `/etc/sysctl.d/90-echo-guild.conf` to increase UDP socket buffers when SFU is enabled (see Section 3).
5. Pull the image, start the stack, wait until healthy, and print the access URL and owner recovery code.

- If `.env` already exists in the target directory, the script refuses to overwrite it. Back up and move it aside before reinstalling.
- Unattended / CI environment variables: `RV_DOMAIN`, `RV_NAME`, `RV_SFU` (`y` / `n`), `RV_PUBLIC_IP`, `RV_YES=1`; `RV_DIR` overrides the install directory; `RV_IMAGE` overrides the image (official release tags only: `:stable` or semantic versions like `:0.1.0`).
- If ports 80 / 443 are unavailable on your host, use Manual Deployment below with your own nginx reverse proxy.
- The installer does not configure a TURN relay; see the TURN section below if needed.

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

### Image Tags

Always use `ghcr.io/rallyvox/rallyvox:stable` for production deployments. It tracks official `v*` releases only and provides multi-arch images for `linux/amd64` and `linux/arm64`. Both `compose.yaml` and the one-line installer default to `:stable`. (`:latest` tracks every commit on `main` and is intended for internal developer testing only.)

### Multi-Community Switcher on One Domain (`HUB_DOMAIN`)

If you host multiple instances under subdomains of the same root domain (e.g. `eu.example.com`, `us.example.com:8443`), set the root domain in each instance's `.env`:

```ini
HUB_DOMAIN=example.com
```

- Visited instances are stored in a browser-side cross-subdomain cookie `rv_guilds` (host/port, community name, accent color; max 10 entries; **no credentials or session tokens**). Once 2+ instances are recorded, a switcher appears next to the community name in the top bar and on the login dialog. All jumps use `https://`.
- Accounts and sessions remain strictly isolated per instance.
- Only activates when the request `Host` matches `HUB_DOMAIN` or one of its subdomains. Invalid domain syntax causes the server to refuse startup.

### Server Admin & Community Creation

The server administrator is the account registered with the owner recovery code `OWNER_CODE` (when upgrading from `v0.2.x`, the existing owner becomes the server administrator automatically). The shield button above "+" in the community rail opens **Server admin**, visible to the server administrator only:

- Overview: communities, accounts, online, in voice.
- Server policy: default community (shown to signed-out visitors; also the community that `OWNER_CODE` sign-up and `INVITE_CODE` belong to), whether regular users may create communities, the per-user limit (1–20, default 3), and whether sign-up requires email verification.
- All communities: every community on the server, including ones the administrator has not joined, with open / delete actions.

By default only the server administrator can create communities and toggles this in the panel. Setting `ALLOW_USER_CREATE_GUILD=1` in `.env` forces it on (the panel shows it as on and locked).

### Sign-up Email Verification (SMTP, Optional)

Without `SMTP_HOST`, outgoing mail and email verification are off and sign-up is unchanged. To enable it, configure outgoing mail in `.env` (the server only needs outbound access to your mail provider's SMTP port; no extra components):

```ini
SMTP_HOST=smtp.example.com
SMTP_PORT=465
SMTP_USER=noreply@example.com
SMTP_PASS=<SMTP password or app password>
SMTP_FROM=noreply@example.com
```

- `SMTP_SECURE`: `1` for implicit TLS, `starttls` to upgrade a plain connection, `0` for plain text (internal relays only). When omitted it follows the port: 465 → `1`, 587 → `starttls`, anything else → `0`. Certificates are verified strictly against the system roots.
- Authentication runs only when both `SMTP_USER` and `SMTP_PASS` are set; leave both empty to skip it. `SMTP_FROM` defaults to `SMTP_USER`; with neither set, SMTP counts as not configured.
- After restarting, check the mail status under **Server admin → Overview & policy**, send a test email, then tick **Require email verification to sign up** and save. Alternatively set `SMTP_REQUIRE_VERIFY=1` in `.env` to force it on (it also requires a working SMTP setup and has no effect without one, so sign-up cannot be locked by mistake).
- Once on, new accounts that sign up with an invite must enter an email address and the 6-digit code sent to it: valid for 10 minutes, void after 5 wrong tries. A code is only sent after a valid invite code is entered; one email gets at most one code per 60 seconds, and one IP at most 10 per hour. Each email can register only one account. Sign-up with `OWNER_CODE` needs no verification, and EVE sign-in is unaffected.
- The email address is visible only to its owner under **Personal settings → Account**, never in member lists. Codes live in memory only; after a restart users request a new one.
- Many cloud providers block outbound port 25; use your mail provider's port 465 or 587.

### Enabling the Audio Relay / SFU (Required for > 12 Users)

The Docker image bundles `/usr/local/bin/rallyvox-sfu` (both `amd64` and `arm64`), disabled by default. Add two lines to `.env` and run `docker compose up -d`:

```ini
SFU_BIN=/usr/local/bin/rallyvox-sfu
SFU_PUBLIC_IP=<your-server-public-ip>
```

- `compose.yaml` maps UDP `3479–3486`. Open this UDP range in your cloud security group and host firewall.
- The SFU advertises its container port to clients, so host and container UDP ports must match (`3479–3486:3479–3486/udp`). If you change `SFU_PORT` in `.env`, update both sides of the port mapping in `compose.yaml`.
- Worker count defaults to CPU cores (capped at 8), one UDP port per worker. Unused mapped ports on smaller CPUs are harmless.

### Backup Directory

The container root filesystem is read-only; only `/app/data` is writable. Scheduled online backups default to `/app/data/backups`. Any custom `BACKUP_DIR` must remain inside `/app/data`. Copy backups off-host periodically:

```sh
docker compose cp echo-guild:/app/data/backups ./backups
```

### Automatic Updates (Docker)

When a `v*` release tag is published, CI updates `:stable`. Point `ECHO_IMAGE` in `.env` to `ghcr.io/rallyvox/rallyvox:stable` and install the updater script (requires `curl` on the host):

```sh
install -o root -g root -m 755 deploy/echo-guild-docker-deploy.sh /usr/local/bin/echo-guild-docker-deploy
```

On each run, the script pulls the image → exits immediately if unchanged (no backup or restart, zero voice interruption) → runs an online SQLite backup into `/app/data/backups/pre-deploy-<timestamp>.db` (keeps 5) → recreates only the app container (leaving Caddy / coturn untouched) → runs a 15-second health check; on failure, it re-tags and rolls back to the previous image and exits with code `1`.

- Rollback restores the previous container image only (**not** the database); restore `pre-deploy-*.db` manually via Section 4 if needed.
- Failed image digests are recorded in `/var/lib/echo-guild-docker-deploy/failed` so timers will not restart-loop on a broken release; pushing a new release automatically clears the block.
- Default settings are `COMPOSE_DIR=/opt/echo-guild`, `SERVICE=echo-guild`, and `HEALTH=http://127.0.0.1:7419/api/state`. Override them in `/etc/echo-guild-docker-deploy.env`:

  ```sh
  COMPOSE_DIR=/srv/my-voice
  SERVICE=echo-guild
  HEALTH=http://127.0.0.1:7419/api/state
  ```

- The script does not self-update; sync updates from the repository manually.

Choose one trigger method:

**Option A: GitHub Actions SSH Trigger** (when SSH is reachable from GitHub)

1. Generate a dedicated deploy key (`ssh-keygen -t ed25519 -f deploy_key -N ""`) and restrict it in the server's `authorized_keys`:

   ```
   command="sudo /usr/local/bin/echo-guild-docker-deploy",no-port-forwarding,no-X11-forwarding,no-agent-forwarding ssh-ed25519 AAAA... deploy
   ```

   Drop `sudo` if logging in as `root`; for non-root users, grant passwordless sudo only for `/usr/local/bin/echo-guild-docker-deploy`.
2. Add repository Secrets under **Settings → Secrets and variables → Actions**:

   | Secret | Required | Description |
   | --- | --- | --- |
   | `DEPLOY_HOST` | Yes | Server hostname or IP |
   | `DEPLOY_KEY` | Yes | Private key from step 1 |
   | `DEPLOY_USER` | No | SSH user (default `root`) |
   | `DEPLOY_PORT` | No | SSH port (default `22`) |
   | `DEPLOY_HOST_KEY` | No | Output of `ssh-keyscan -p <port> <host>` for strict host-key checking |
   | `DEPLOY_CMD` | No | Remote command (default `/usr/local/bin/echo-guild-docker-deploy`) |

**Option B: Systemd Pull Timer (Every 2 Minutes)** (no inbound SSH required)

```sh
install -m 644 deploy/echo-guild-docker-pull.service deploy/echo-guild-docker-pull.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now echo-guild-docker-pull.timer
```

Public images require no `docker login`. Check logs with `journalctl -u echo-guild-docker-pull`.

## 2. Linux Bare-Metal Deployment

Requires Node.js 22.9 or later (`/usr/bin/node`), with zero `npm install` needed.

1. Create a system user, data directory, and application directory:

   ```sh
   useradd --system --home /var/lib/echo-guild --shell /usr/sbin/nologin echoguild
   install -d -o echoguild -g echoguild -m 700 /var/lib/echo-guild
   install -d /opt/echo-guild
   # Copy server.mjs store.mjs package.json LICENSE server/ public/ plugins/ into /opt/echo-guild
   ```

2. Configuration: copy `.env.example` to `/etc/echo-guild.env` (`chmod 600`), set `PUBLIC_ORIGIN`, `OWNER_CODE`, `DATA_DIR=/var/lib/echo-guild`, and `TRUST_PROXY=1`.
3. Systemd service: copy `deploy/echo-guild.service` to `/etc/systemd/system/`, then run `systemctl daemon-reload && systemctl enable --now echo-guild`. The unit locks the filesystem read-only except `/var/lib/echo-guild` (add custom `BACKUP_DIR` paths to `ReadWritePaths`).
4. Reverse proxy: use `deploy/nginx.conf` with your domain and TLS certs. `/events` and `/overlay-events` disable buffering and raise idle timeouts to 1 hour so SSE streams stay alive.
5. Optional bare-metal auto-updater: install `deploy/echo-guild-pull.sh` and `deploy/echo-guild-deploy.sh` to `/usr/local/bin/` (without `.sh`) and enable `echo-guild-pull.timer`.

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
systemctl restart echo-guild
```

Set `SFU_BIN=/usr/local/bin/rallyvox-sfu` and `SFU_PUBLIC_IP=<public-ip>` in `/etc/echo-guild.env`.

## 3. 300-Player Voice: Network & Kernel Tuning

### Ports & Firewall

| Purpose | Ports | Notes |
| --- | --- | --- |
| Web & API | TCP 443 (or custom HTTPS port) | Proxied via nginx / Caddy to `127.0.0.1:7419`; do not expose 7419 publicly |
| Audio Relay (SFU) | UDP 3479–3486 | One port per worker starting at `SFU_PORT` |
| TURN Relay | UDP + TCP 3478, TCP 5349 (TLS) | Fallback when direct SFU UDP is blocked |
| TURN Media Range | UDP 49160–50160 | Matches `min-port` / `max-port` in `deploy/turnserver.conf` |

Open these in both your cloud security group and host firewall (`ufw` / `iptables` / `nftables`).

### `SFU_PUBLIC_IP` Must Be Your Public IP

The SFU advertises this IP in WebRTC ICE candidates. If unset, it defaults to `127.0.0.1` and remote players cannot connect to voice.

- On cloud VMs with private NICs behind 1:1 NAT, keep `SFU_BIND=0.0.0.0` and set `SFU_PUBLIC_IP` to the public IPv4 address.
- Use an IP address, not a hostname.
- If not using the SFU, remove or comment out the line — **do not leave `SFU_PUBLIC_IP=` blank**, or the SFU will exit on startup.

### UDP Socket Buffers

Linux defaults to ~200 KB UDP buffers, which causes packet drops during large fleet fights. Create `/etc/sysctl.d/90-echo-guild.conf` on the **host** (including Docker hosts):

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

- **Scheduled online backups**: runs every 24 hours without downtime or blocking writes, stored at `<data-dir>/backups/guild-<date>-<time>.db` (retains 7 copies). Configure via `BACKUP_INTERVAL_HOURS` (`0` disables), `BACKUP_KEEP`, and `BACKUP_DIR`.
- **Manual online backup** (safe while running):

  ```sh
  # Bare-metal:
  node --disable-warning=ExperimentalWarning /opt/echo-guild/server/backup.mjs /var/lib/echo-guild /root/guild-manual.db
  # Docker:
  docker compose exec echo-guild node --disable-warning=ExperimentalWarning server/backup.mjs /app/data /app/data/guild-manual.db
  ```

- **Never copy `guild.db` directly while the server is running** — recent writes reside in `guild.db-wal` and a raw copy can yield stale or corrupted data.
- Sync backups off-host via `rsync`, `scp`, or object storage.

### Restore

Stop the service first and remove old `-wal` / `-shm` files before replacing `guild.db`:

```sh
# Bare-metal:
systemctl stop echo-guild
rm -f /var/lib/echo-guild/guild.db-wal /var/lib/echo-guild/guild.db-shm
cp /var/lib/echo-guild/backups/guild-<date>-<time>.db /var/lib/echo-guild/guild.db
chown echoguild:echoguild /var/lib/echo-guild/guild.db
systemctl start echo-guild
```

```sh
# Docker:
docker compose stop echo-guild
docker compose run --rm --no-deps --entrypoint sh echo-guild -c \
  'rm -f /app/data/guild.db-wal /app/data/guild.db-shm && cp /app/data/backups/guild-<date>-<time>.db /app/data/guild.db'
docker compose up -d
```

## 5. Monitoring & Troubleshooting

- Create a read-only Bot API token with only `ops:read` under **Community Settings → Bot API Tokens** and poll `GET /api/v1/diagnostics` for online counts, SFU status/stats, backup health, config warnings (`checks`), and recent runtime errors (see [BOT-API.en.md](BOT-API.en.md) §3.7). It contains zero secrets, member names, or chat content.
- Set `SFU_STATS=1` to log SFU packet rates every 5 seconds.
- Systemd logs: `journalctl -u echo-guild` and `journalctl -u echo-guild-docker-pull`.

## 6. Pre-Launch Verification Checklist (Large Fleets)

Before running a 300-player op on a fresh deployment, verify on the real host:

1. **Graceful shutdown**: stopping the service finishes within 15 seconds with zero errors and no leftover `guild.db-wal` (or 0 bytes).
2. **SFU crash recovery**: while users are in voice, run `pkill -ABRT rallyvox-sfu`; logs should report an automatic 2-second restart, clients should reconnect automatically, and `sfu.restarts` in `/api/v1/diagnostics` increments by 1.
3. **Multi-network voice & TURN fallback**: test 3+ clients across different networks (including mobile hotspot), then verify voice still works with `ICE_RELAY_ONLY=1` or UDP blocked.
4. **EVE SSO & Sync** (if enabled): verify login, alt binding, main switching, and role mapping against CCP SSO.
5. **Windows desktop app**: test global push-to-talk, click-through overlay, and desktop notifications while a game is in the foreground.
6. **Multi-arch Docker**: verify `rallyvox-sfu` starts cleanly and scheduled backups write into `/app/data/backups` under `read_only: true`.
