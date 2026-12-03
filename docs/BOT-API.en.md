**[简体中文](BOT-API.md)**

# External Bot API (`/api/v1/*`)

For **Alliance Auth**, **SeAT**, **Neucore**, or custom community portals to synchronize members, map roles, dispatch fleet pings, and monitor instance health. Replace `https://voice.example.com` below with your own instance URL.

## 1. Tokens

- Created under **Community Settings → Bot API Tokens** (Server Admin `MA` and above). Up to 10 tokens per instance.
- Plaintext format: `rvx_bot_<43 chars>`, **shown once at creation time**. The server stores only the SHA-256 digest and displays the first 12 characters in the token list.
- Scopes (at least one required):

| Scope | Allowed Endpoints |
| --- | --- |
| `members:read` | `GET /api/v1/meta`, `GET /api/v1/members` |
| `members:write` | `POST /api/v1/members/sync`, `POST /api/v1/members/activate`, `DELETE /api/v1/members/:id` |
| `alerts:write` | `POST /api/v1/alerts` |
| `ops:read` | `GET /api/v1/diagnostics` (read-only operational health; unchecked by default) |

Scopes are strictly isolated: an `ops:read`-only token cannot read members or channels, and a `members:read` token cannot read diagnostics. Create a dedicated `ops:read` token for monitoring dashboards.

- Revocation takes effect immediately. Token creation, revocation, member sync/removal, and alert broadcasts are recorded in the admin audit log (without plaintext tokens).

## 2. Authentication, Rate Limits & Security Boundaries

```http
Authorization: Bearer rvx_bot_xxxxxxxx
Content-Type: application/json
```

- Uses the `Authorization` header only; ignores cookies and `Origin`.
- **60 requests / minute** per token; `POST /api/v1/alerts` is additionally capped at **3 requests / minute**.
- Bots can **only assign**: `ca` (Channel Admin), `ca2` (Subchannel Admin), `member`, `vip`, and `guest`.
- High-privilege accounts (`owner`, `vp`, `ma`) are protected: bots cannot remove or activate them (`403`); syncing preserves their role and scope while refreshing display name and external identities (`protected: true` in response).
- Error format: `{ "error": "<localized message>", "code": "err.xxx" }`.

| HTTP | Code | Meaning |
| --- | --- | --- |
| 400 | `err.params` | Missing/invalid parameters (including attempting to assign protected roles) |
| 400 | `err.caScope` / `err.ca2Scope` | `ca` requires a top-level channel id; `ca2` requires a subchannel id |
| 401 | `err.botToken` | Missing, invalid, or revoked token |
| 403 | `err.botScope` | Token lacks the required scope |
| 403 | `err.botProtectedRole` | Target member is OW / VP / MA |
| 404 | `err.memberMissing` | Member not found |
| 409 | `err.eveBoundOther` | An external character is already bound to another member |
| 409 | `err.memberLimit` | Instance reached the 500-member limit |
| 429 | `err.botRate` | Rate limit exceeded |

Alert endpoints return the same validation codes as the web UI (`err.alertTitle`, `err.alertRoom`, `err.alertStart`, `err.alertScope`, `err.alertNobody`, `err.alertRate`).

## 3. Endpoints

### 3.1 `GET /api/v1/meta` (`members:read`)

```json
{
  "guild": { "name": "Alpha Fleet", "number": 12345678, "reception": "<room-id>", "lang": "en", "timeZone": "UTC" },
  "rooms": [{ "id": "<id>", "num": 1001, "name": "Lobby", "parent": null, "mode": "free", "minRole": null }],
  "roles": [{ "id": "ca", "name": "子频道管理员", "nameEn": "Channel Admin" }]
}
```

`rooms` lists every channel in the community, including channels hidden from members who cannot join them (bot tokens are created by MA or above and treated as server-side integrations, so this list is not filtered by role). Do not forward it to regular members as is.

`roles` lists only the 5 bot-assignable roles. Use `rooms[].id` for `ca` / `ca2` `scope` (`parent: null` indicates a top-level channel).

### 3.2 `GET /api/v1/members` (`members:read`)

Optional exact lookup via `?provider=eve&externalId=9001` (both parameters must be present together, otherwise `400`; matches any bound identity including alts).

```json
{
  "members": [{
    "id": "<uuid>", "name": "[ALPHA] Xerxes", "role": "member", "scope": null, "muted": false,
    "online": true, "room": "<room-id or null>", "joinedAt": 1763900000000,
    "identities": [{
      "provider": "eve", "id": "9001", "name": "Xerxes",
      "corpId": "1001", "corpName": "Alpha Corp", "corpTicker": "ALPHA",
      "allianceId": "5001", "allianceName": "Alpha Alliance", "allianceTicker": "AAA",
      "main": true, "syncedAt": 1763900000000
    }]
  }]
}
```

Never exposes password hashes, sessions, devices, or overlay keys.

### 3.3 `POST /api/v1/members/sync` (`members:write`, idempotent)

```json
{
  "provider": "eve", "externalId": "9001", "name": "[ALPHA] Xerxes", "role": "member", "scope": null,
  "identities": [
    {
      "provider": "eve", "id": "9001", "name": "Xerxes",
      "corpId": "1001", "corpName": "Alpha Corp", "corpTicker": "ALPHA",
      "allianceId": "5001", "allianceName": "Alpha Alliance", "allianceTicker": "AAA",
      "main": true
    }
  ]
}
```

- `provider` must match `^[a-z0-9_-]{2,20}$`; `externalId` must be 1–64 characters (both required).
- `identities` is optional (max 20 entries) and replaces the stored list. Only the first `main: true` entry stays primary (defaults to the first item). If omitted when creating a new member, a primary identity is generated from `externalId`.
- Matches an existing member by `(provider, externalId)` or any entry in `identities`; returns `409` if identities conflict across multiple existing members.
- **Created**: returns `201 { member, created: true }`. Duplicate nicknames get a `#2`–`#9` suffix. Synced accounts have no local password and sign in via one-time activation links.
- **Updated**: returns `200 { member, created: false, protected }`. Demoting to `guest` stops active speaking and moves the member back to the reception channel if guest restriction is enabled.

The primary identity's ticker and character name appear in the channel tree and member list (e.g. `[ALPHA] Xerxes / Jay`).

### 3.4 `POST /api/v1/members/activate` (`members:write`)

Send `{ "memberId": "<uuid>" }` or `{ "provider": "eve", "externalId": "9001" }`. Returns:

```json
{ "url": "https://voice.example.com/api/auth/activate?token=<one-time-token>", "expiresAt": 1763900900000 }
```

- Valid for **15 minutes**, **single-use**, held in server memory only (invalidated on server restart).
- Protected roles (`OW` / `VP` / `MA`) cannot be activated (`403 err.botProtectedRole`).
- Opening the link renders a confirmation page (`GET`, does **not** consume the token, preventing chat link-preview bots from burning it). Clicking Confirm submits a same-origin `POST /api/auth/activate` (`token` form field), which consumes the token, sets the login session cookie (signing out other sessions for that account), and redirects to `/`.
- On error after submission: expired/used redirects to `/#eve_err=state`; banned name/device redirects to `/#eve_err=banned`.
- Always deliver activation links privately (e.g. DM or authenticated portal), **never in public channels**.

### 3.5 `DELETE /api/v1/members/:id` (`members:write`)

Removes the member and their avatar, disconnects active sessions, and notifies them. Returns `{ "ok": true }`. Protected roles (`OW` / `VP` / `MA`) return `403`.

### 3.6 `POST /api/v1/alerts` (`alerts:write`)

```json
{
  "title": "Saturday 20:00 Fleet Formup", "note": "Bring doctrine ships",
  "room": "<target-room-id>", "startAt": 1763990000000, "level": "urgent",
  "scope": { "type": "roles", "roles": ["member", "vip"] }, "external": true
}
```

- Omit `scope` to notify everyone; or use `{ "type": "roles", "roles": [...] }` or `{ "type": "rooms", "rooms": ["<room-id>"] }` (online members in those channels and their subchannels).
- Omit `startAt` for immediate formup; allowed range is 5 minutes in the past to 7 days ahead. `level` is `normal` or `urgent`.
- `external: true` also dispatches to configured Discord / Telegram / Slack / WeCom / DingTalk / Feishu webhooks.
- Publisher name is the token name. Returns `201 { "alert": "<id>" }`.

### 3.7 `GET /api/v1/diagnostics` (`ops:read`)

Read-only runtime summary for monitoring dashboards and troubleshooting. Contains **no** secrets, tokens, member names/IDs, chat messages, webhook URLs, server hostnames, or filesystem paths.

```json
{
  "version": "0.1.0", "node": "v24.11.0", "uptimeSec": 3600,
  "memoryMb": { "rss": 64, "heapUsed": 28 },
  "counts": { "members": 120, "online": 45, "inVoice": 38, "streams": 45, "overlays": 4, "rooms": 12 },
  "sfu": {
    "enabled": true, "running": true, "workers": 4, "port": 3479,
    "restarts": 0, "lastExitCode": null, "lastExitAt": null,
    "stats": { "updatedAt": 1763990000000, "peers": 38, "inPps": 150, "outPps": 900, "udpIn": 160 }
  },
  "backup": { "enabled": true, "intervalHours": 24, "keep": 7, "lastAt": 1763980000000, "lastSize": 5242880, "lastError": null },
  "checks": [{ "id": "trust_proxy", "level": "warn", "detail": "PUBLIC_ORIGIN is https but TRUST_PROXY is not 1; rate limits see the proxy address" }],
  "recentErrors": [{ "at": 1763985000000, "source": "sfu", "message": "SFU exited (SIGABRT)" }]
}
```

- `counts`: registered `members`, `online` members, `inVoice` users, active SSE `streams`, OBS `overlays`, and `rooms`.
- `sfu`: whether `SFU_BIN` is configured (`enabled`), currently `running`, `workers` count, base UDP `port`, abnormal `restarts` since boot, `lastExitCode` (`null` if terminated by signal), and aggregated 5-second packet `stats` (`null` until first frame or right after exit).
- `backup`: schedule settings, last backup timestamp/size (`null` after restart until next run), and `lastError` (cleared on next success).
- `checks`: active warnings/errors only (empty array when healthy):

  | ID | Level | Meaning |
  | --- | --- | --- |
  | `sfu_public_ip` | `warn` | SFU enabled with public `PUBLIC_ORIGIN`, but `SFU_PUBLIC_IP` is missing or loopback |
  | `sfu_down` | `error` | `SFU_BIN` is set, but the SFU process is not running |
  | `trust_proxy` | `warn` | `PUBLIC_ORIGIN` uses `https://` without `TRUST_PROXY=1` |
  | `backup_failed` | `warn` | Most recent scheduled backup failed |
  | `turn_partial` | `warn` | Only one of `TURN_URLS` or `TURN_SECRET` is configured |

- `recentErrors`: last 30 runtime errors in memory (`source`: `sfu`, `backup`, or `timer`), message capped at 160 chars with file paths scrubbed to `<path>`.
- Shares the 60 req/min per-token rate limit; poll at 5-second intervals or slower.

## 4. Integration Guides

If you also use built-in EVE SSO, set the role authority under **EVE Integration** to **External system managed** so your portal controls roles while RALLYVOX refreshes character affiliations.

### Alliance Auth (`ServiceHook`)

1. Create a token with `members:read`, `members:write`, and `alerts:write`.
2. Implement `ServiceHook` in your AA service module:
   - **Activate**: call `POST /api/v1/members/sync` (`provider: "eve"`, `externalId` = main character ID, `role` mapped from AA groups), then `POST /api/v1/members/activate` and redirect/show the one-time link to the user.
   - **`update_groups` / `validate_user`**: re-call `POST /api/v1/members/sync` with updated role and full `identities` list.
   - **`delete_user`**: look up the member ID via `GET /api/v1/members?provider=eve&externalId=<char-id>` and call `DELETE /api/v1/members/:id`.
3. Fleet pings: invoke `POST /api/v1/alerts` from your Fleet Operations plugin.

### SeAT (`warlof/seat-connector`)

1. Create a token with the same scopes as above.
2. Implement a `seat-connector` driver client:
   - **Registration**: `POST /api/v1/members/sync` followed by `POST /api/v1/members/activate`, returning the activation link to SeAT.
   - **Policy sync (`seat-connector:apply:policies`)**: map SeAT corp titles/roles to `member` / `vip` / `ca` and call `POST /api/v1/members/sync`; fetch channel IDs from `GET /api/v1/meta` for `ca` / `ca2` scopes.
   - **Instant revocation**: when a character leaves the corp/alliance, call `DELETE /api/v1/members/:id` (or sync role to `guest` to keep the account).
3. Multi-corp alliance instances: issue a separate token per corp so audit logs distinguish each source.

### Custom Portals / Neucore

Follow the §3.3 → §3.4 → §3.5 flow. `POST /api/v1/members/sync` is idempotent, so periodic full syncs will not create duplicates or spam audit logs.
