**[简体中文](BOT-API.md)**

# External Bot API (`/api/v1/*`)

For **Alliance Auth**, **SeAT**, **Neucore**, or custom community portals to synchronize members, map roles, dispatch fleet pings, and monitor instance health. Replace `https://voice.example.com` below with your own instance URL.

## 1. Tokens

- Created under **Community settings → Integrations → API tokens** (channel owner or site admin only: a token sees the whole community, including every hidden channel and private group). Up to 10 tokens per instance.
- Since v0.8.1 only the channel owner or the site admin can create, view and revoke tokens. Tokens created earlier by a Head Admin (VP) or Server Admin (MA) keep working after the upgrade; channel owners should review the token list after upgrading and revoke any token they do not recognize.
- Plaintext format: `rvx_bot_<43 chars>`, **shown once at creation time**. The server stores only the SHA-256 digest and displays the first 12 characters in the token list.
- Scopes (at least one required):

| Scope | Allowed Endpoints |
| --- | --- |
| `members:read` | `GET /api/v1/meta`, `GET /api/v1/members`, `GET /api/v1/bans`, `GET /api/v1/temp-links`, `GET /api/v1/alerts` |
| `members:write` | `POST /api/v1/members/sync`, `POST /api/v1/members/sync-batch`, `POST /api/v1/members/activate`, `DELETE /api/v1/members/:id`, `POST /api/v1/bans`, `DELETE /api/v1/bans/:id`, `POST /api/v1/temp-links`, `DELETE /api/v1/temp-links/:id`, `POST /api/v1/temp-links/purge`, `POST /api/v1/groups`, `DELETE /api/v1/groups/:id`, `POST /api/v1/role-names`, `POST /api/v1/rooms/:id/access` |
| `alerts:write` | `POST /api/v1/alerts`, `GET /api/v1/alerts` |
| `ops:read` | `GET /api/v1/diagnostics` (read-only operational health; unchecked by default) |
| `audit:read` | `GET /api/v1/alts`, `GET /api/v1/logs`, `GET /api/v1/voice-logs` (read-only security audit; unchecked by default) |

Scopes are strictly isolated: an `ops:read`-only token cannot read members or channels, and a `members:read` token cannot read diagnostics or audit data. Create a dedicated `ops:read` token for monitoring dashboards, and a dedicated `audit:read` token for SeAT / AA security pages.

- Revocation takes effect immediately. Token creation, revocation, member sync/removal, and alert broadcasts are recorded in the admin audit log (without plaintext tokens).

## 2. Authentication, Rate Limits & Security Boundaries

```http
Authorization: Bearer rvx_bot_xxxxxxxx
Content-Type: application/json
```

- Uses the `Authorization` header only; ignores cookies and `Origin`.
- **60 requests / minute** per token (a whole `sync-batch` counts as one); `POST /api/v1/alerts` is additionally capped at **3 requests / minute**.
- Request bodies are limited to 32 KB, or 256 KB for `sync-batch`; larger bodies return `413 err.tooLarge`.
- Bots can **only assign**: `ca` (Channel Admin), `ca2` (Subchannel Admin), `member`, `vip`, and `guest`.
- High-privilege accounts (`owner`, `vp`, `ma`) are protected: bots cannot remove or activate them (`403`); syncing preserves their role and scope while refreshing display name, external identities and access groups (`groups` follows your portal when passed explicitly; `protected: true` in response). When the community turns on **Allow the API to remove Head Admins and Server Admins**, `DELETE /api/v1/members/:id` can remove or ban VP and MA members (see 3.5); the channel owner can never be removed, and bots can never grant, change or activate these three roles.
- Set `BOT_API_LOCAL_ONLY=1` to answer Bot API requests only when they come directly from this machine or the local network: requests carrying `X-Forwarded-For` / `X-Real-IP` (i.e. through a reverse proxy) or coming from a public address get `403 err.botLocalOnly` before the token is checked, so nobody on the internet can probe whether a token is valid. Your portal must then bypass the reverse proxy and call a local or internal address (`http://127.0.0.1:7419` on the same host, `http://rallyvox:7419` on the same Docker network).
- Error format: `{ "error": "<localized message>", "code": "err.xxx" }`.

| HTTP | Code | Meaning |
| --- | --- | --- |
| 400 | `err.params` | Missing/invalid parameters (including attempting to assign protected roles) |
| 400 | `err.caScope` / `err.ca2Scope` | `ca` requires a top-level channel id; `ca2` requires a second-level channel id (third-level channels cannot be scopes) |
| 401 | `err.botToken` | Missing, invalid, or revoked token |
| 403 | `err.botScope` | Token lacks the required scope |
| 400 | `err.groupName` | Empty access group name |
| 400 | `err.roleName` | Role display name longer than 20 characters or containing control characters or `` < > & " ' ` `` (see 3.15) |
| 400 | `err.seeNeedHidden` / `err.hiddenNeedRole` | A channel with a visibility rule cannot be unhidden / a channel without join or visibility rules cannot be hidden (see 3.16) |
| 400 | `err.reception` | The reception channel cannot have join or visibility limits, and none of its parents can be hidden (see 3.16) |
| 400 | `err.alertScope` | Invalid alert scope (for example an empty group list or a group from another community; see 3.6) |
| 403 | `err.botLocalOnly` | `BOT_API_LOCAL_ONLY=1` is set and the request came through a reverse proxy or from a public address |
| 403 | `err.botProtectedRole` | Target member is OW / VP / MA (VP / MA can be removed when the community allows it; see 3.5) |
| 403 | `err.botCrossGuild` | Issuing an activation link for a member who also belongs to other communities (or is the site admin); see 3.4 |
| 403 | `err.botNoIdentity` | Issuing an activation link for a member with no linked external identity (a local-only account); see 3.4 |
| 403 | `err.banned` | The synced account, nickname or external identity is on this community's ban list (stops scheduled syncs from bringing banned players back) |
| 404 | `err.banMissing` | Ban entry not found |
| 404 | `err.memberMissing` | Member not found |
| 404 | `err.groupMissing` | The access group to rename or delete does not exist |
| 404 | `err.roomMissing` | Channel not found |
| 409 | `err.eveBoundOther` | An external character is already bound to another member (including more than one holder, or a holder in another community or the site admin; see 3.3) |
| 409 | `err.groupDuplicate` / `err.groupLimit` | Duplicate access group name / already 100 groups |
| 409 | `err.groupInUse` | The access group to delete is still used by channel rules (see 3.17) |
| 409 | `err.roleNameDuplicate` | Two roles would share a display name (see 3.15) |
| 409 | `err.memberLimit` | The community is full (500 members by default; the server can change it with `MEMBER_MAX`) |
| 413 | `err.tooLarge` | Request body too large |
| 429 | `err.botRate` | Rate limit exceeded |

Alert endpoints return the same validation codes as the web UI (`err.alertTitle`, `err.alertRoom`, `err.alertStart`, `err.alertScope`, `err.alertNobody`, `err.alertRate`).

## 3. Endpoints

### 3.1 `GET /api/v1/meta` (`members:read`)

```json
{
  "guild": { "name": "Alpha Fleet", "number": 12345678, "reception": "<room-id>", "lang": "en", "timeZone": "UTC" },
  "rooms": [{ "id": "<id>", "num": 1001, "name": "Lobby", "parent": null, "mode": "free", "hidden": false, "minRole": null, "allowedGroups": [], "seeMinRole": null, "seeGroups": [], "peekMinRole": null, "peekGroups": [] }],
  "groups": [{ "id": "<group-id>", "name": "Supers" }],
  "roles": [{ "id": "ca", "name": "子频道管理员", "nameEn": "Channel Admin" }],
  "roleNames": { "ma": "Commander" }
}
```

`rooms` lists every channel in the community, including channels hidden from members who cannot join them (bot tokens are created by the channel owner or site admin only and treated as server-side integrations, so this list is not filtered by role). Do not forward it to regular members as is.

`groups` lists every access group of the community (created under Community settings → Access & invites → Groups & permissions, up to 100), so SeAT `seat-connector:sync:sets` / AA can map their own groups or roles one to one; `rooms[].allowedGroups` holds the group ids allowed to join (empty = no limit) and `hidden` marks channels hidden from members who cannot join; `seeMinRole` / `seeGroups` and `peekMinRole` / `peekGroups` are the channel's visibility and occupancy rules (see 3.16). `roleNames` holds this community's custom role display names (see 3.15), `{}` when none are set.

In the web UI a group can also be turned into a **custom group**; its `groups[]` item then carries up to 4 optional fields (omitted when not set, so plain access groups stay `{ "id", "name" }`): `color` (badge color, lowercase `#rrggbb`), `showBadge: true` (shown as a badge in the member list), `priority` (management weight 1–99; within the same base role a higher weight can manage a lower one) and `permissions` (an array of permission keys: `prioritySpeak` / `shout` / `moveMembers` / `muteMembers` / `publishAlerts` / `manageInvites` / `kickMembers` / `manageRooms` / `viewAudit` / `assignGroups` / `record`). These fields are edited in the web UI only and are read-only for the API; groups held by guests and temporary guests grant no permissions, and OW / VP / MA always outrank members who only gain powers through groups.

`roles` lists only the 5 bot-assignable roles. Use `rooms[].id` for `ca` / `ca2` `scope` (`parent: null` indicates a top-level channel).

### 3.2 `GET /api/v1/members` (`members:read`)

Optional query parameters (can be combined):

- `?provider=eve&externalId=9001` exact lookup (both parameters must be present together, otherwise `400`; matches any bound identity including alts);
- `?online=1` (or `true`) returns only members who are online now;
- `?room=<room-id>` returns only members currently in that voice channel (a live roster of the fleet channel for voice PAP; an unknown room returns an empty array).

```json
{
  "members": [{
    "id": "<uuid>", "name": "[ALPHA] Xerxes", "role": "member", "scope": null, "muted": false,
    "online": true, "room": "<room-id or null>", "joinedAt": 1763900000000,
    "groups": ["<group-id>"], "voiceSeconds": 45296, "weekVoiceSeconds": 12030, "active": true, "level": 3,
    "identities": [{
      "provider": "eve", "id": "9001", "name": "Xerxes",
      "corpId": "1001", "corpName": "Alpha Corp", "corpTicker": "ALPHA",
      "allianceId": "5001", "allianceName": "Alpha Alliance", "allianceTicker": "AAA",
      "main": true, "syncedAt": 1763900000000
    }]
  }]
}
```

- `groups`: access group ids the member holds in this community;
- `voiceSeconds` / `weekVoiceSeconds`: total / last-7-days voice time in whole seconds (not rounded to hours, for activity stats and pruning inactive accounts);
- `active`: at least 3 hours of voice in the last 7 days; `level`: activity level from total voice time.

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
- `name` is optional: the member's display nickname, up to 128 characters (longer values are cut). When omitted, a new member is named after `externalId` and an existing member keeps their nickname.
- `groups` is optional: up to 100 access group ids of this community (unknown ids return `400`). Omit it to keep the current groups; pass an array to replace them. A member who loses access to the channel they are in is moved back to the reception channel at once and stops talking.
- `identities` is optional (max 20 entries) and replaces the stored list. Only the first `main: true` entry stays primary (defaults to the first item). If omitted when creating a new member, a primary identity is generated from `externalId`.
- Matches an existing member by `(provider, externalId)` or any entry in `identities`; returns `409` if identities conflict across multiple existing members.
- **Created**: returns `201 { member, created: true }`. Duplicate nicknames get a `#2`–`#9` suffix. Synced accounts have no local password and sign in via one-time activation links.
- Before creating or updating, the ban list is checked (account, nickname, the primary external id and every entry in `identities`); a hit returns `403 err.banned`.
- **Updated**: returns `200 { member, created: false, protected }` (protected OW / VP / MA keep their role and scope, but an explicit `groups` is still applied). Demoting to `guest` stops active speaking and moves the member back to the reception channel if guest restriction is enabled.
- **Orphaned accounts are reattached automatically**: after `DELETE /members/:id`, the global account (with its external identities) remains but belongs to no community. On the next sync, if no member of this community holds those identities but exactly one account on the server does, that account belongs to no community, is not the site admin and is not on this community's ban list, it is brought back into the community with its account id, username, password and voice time intact, and then updated from this request (role, name, identities, groups). Returns `200 { member, created: false, reattached: true }`. More than one holder, or a holder that is still in another community or is the site admin, still returns `409 err.eveBoundOther`; a ban hit returns `403 err.banned`.

The primary identity's ticker and character name appear in the channel tree and member list (e.g. `[ALPHA] Xerxes / Jay`).

### 3.4 `POST /api/v1/members/activate` (`members:write`)

Send `{ "memberId": "<uuid>" }` or `{ "provider": "eve", "externalId": "9001" }`. Returns:

```json
{ "url": "https://voice.example.com/api/auth/activate?token=<one-time-token>", "expiresAt": 1763900900000 }
```

- Valid for **15 minutes**, **single-use**, held in server memory only (invalidated on server restart).
- Protected roles (`OW` / `VP` / `MA`) cannot be activated (`403 err.botProtectedRole`). Neither can accounts that also belong to other communities or the site admin (`403 err.botCrossGuild`): one community's token must not issue a link that signs in to other communities, so these members sign in with their own username and password. Members with no linked external identity (local-only accounts that do not belong to the external system) cannot be activated either (`403 err.botNoIdentity`); any other member with a linked external identity can, including those who already set a local password. These rules are checked again against the latest data when the player confirms; if they no longer pass, the page redirects to `/#eve_err=state`.
- **Members who forgot their password**: just issue a new activation link. For accounts with a username, the confirmation page shows an optional **New password** field (8–128 characters): fill it in to reset the password and sign in, or leave it blank to only sign in. The account id, voice time, external identities and groups are kept, so there is no need to delete and recreate the account. Synced accounts without a username do not see the field; they can set a username and password under Account and security after signing in.
- Opening the link renders a confirmation page (`GET`, does **not** consume the token, preventing chat link-preview bots from burning it). Clicking Confirm submits a same-origin `POST /api/auth/activate` (`token` and the optional `password` form fields), which consumes the token, sets the login session cookie (signing out other sessions for that account), and redirects to `/`. An invalid new password returns `400 err.passwordLength` without using up the token.
- On error after submission: expired/used redirects to `/#eve_err=state`; banned name/device redirects to `/#eve_err=banned`.
- Always deliver activation links privately (e.g. DM or authenticated portal), **never in public channels**.

### 3.5 `DELETE /api/v1/members/:id` (`members:write`)

Removes the member and their avatar, disconnects active sessions, and notifies them. Returns `{ "ok": true }`. The channel owner always returns `403 err.botProtectedRole`. VP / MA return `403` by default; once the community turns on **Allow the API to remove Head Admins and Server Admins** under Community settings → Integrations → External management (only the channel owner or the server admin can turn it on), they can be removed or banned.

Add `?ban=1` (or `true`, optionally `&reason=<up to 80 chars>`) to ban at the same time: the account, nickname, devices and all external identities go on the ban list, the admin log records the ban, and the member is told they were banned. Returns `{ "ok": true, "ban": { ... } }` (same shape as 3.9, without devices).

Add `?deleteOrphan=1` (or `true`) to **physically delete** the account together with its sessions when, after removal, it belongs to no community and is not the site admin; the response then also carries `"accountDeleted": true`. A later sync of the same external identity creates a new account (voice time starts from zero). Without the parameter, the `BOT_DELETE_ORPHAN=1` deployment setting decides (off by default: the member is only removed and the global account is kept, so a later sync reattaches it; see 3.3). `?deleteOrphan=0` turns it off for one call when `BOT_DELETE_ORPHAN` is on.

### 3.6 `POST /api/v1/alerts` (`alerts:write`)

```json
{
  "title": "Saturday 20:00 Fleet Formup", "note": "Bring doctrine ships",
  "room": "<target-room-id>", "startAt": 1763990000000, "level": "urgent",
  "scope": { "type": "roles", "roles": ["member", "vip"] }, "external": true
}
```

- Omit `scope` to notify everyone; or use `{ "type": "roles", "roles": [...] }` , `{ "type": "rooms", "rooms": ["<room-id>"] }` (online members in those channels and their second- and third-level subchannels), or `{ "type": "groups", "groups": ["<group-id>"] }` (members holding any of the chosen groups; the list must be non-empty and contain only this community's groups, otherwise `400 err.alertScope`).
- Omit `startAt` for immediate formup; allowed range is 5 minutes in the past to 7 days ahead. `level` is `normal` or `urgent`.
- `external: true` also dispatches to configured Discord / Telegram / Slack / WeCom / DingTalk / Feishu webhooks.
- Publisher name is the token name. Returns `201 { "alert": "<id>" }`.

### 3.7 `GET /api/v1/diagnostics` (`ops:read`)

Read-only runtime summary for monitoring dashboards and troubleshooting. Contains **no** secrets, tokens, member names/IDs, chat messages, webhook URLs, server hostnames, or filesystem paths.

```json
{
  "version": "0.8.7", "build": "a1b2c3d", "builtAt": "2026-12-14T08:00:00Z",
  "node": "v24.11.0", "uptimeSec": 3600,
  "memoryMb": { "rss": 64, "heapUsed": 28 },
  "counts": { "members": 120, "online": 45, "inVoice": 38, "streams": 45, "overlays": 4, "rooms": 12 },
  "sfu": {
    "enabled": true, "running": true, "workers": 4, "port": 3479,
    "restarts": 0, "lastExitCode": null, "lastExitAt": null,
    "stats": { "updatedAt": 1763990000000, "peers": 38, "inPps": 150, "outPps": 900, "udpIn": 160, "droppedMedia": 0,
      "fleetProtect": true, "protectLevel": 4, "protectRooms": 2, "protectDrops": 18, "cmdIngressSaved": 3 }
  },
  "backup": { "enabled": true, "intervalHours": 24, "keep": 7, "lastAt": 1763980000000, "lastSize": 5242880, "lastError": null },
  "checks": [{ "id": "trust_proxy", "level": "warn", "detail": "PUBLIC_ORIGIN is https but TRUST_PROXY is not 1; rate limits see the proxy address" }],
  "recentErrors": [{ "at": 1763985000000, "source": "sfu", "message": "SFU exited (SIGABRT)" }]
}
```

- `version` is the server package version. Hotfixes can share a version. Use `build` to distinguish them (the first seven characters of the commit SHA in lowercase, a custom build ID, or `dev` if unavailable). `builtAt` is the build time (UTC ISO 8601 for official images) or `null` if unavailable.
- `counts`: this token's community only. Registered `members`, `online` members, `inVoice` users in this community's voice channels, active SSE `streams`, OBS `overlays`, and `rooms`.
- `sfu`: whether `SFU_BIN` is configured (`enabled`), currently `running`, `workers` count, base UDP `port`, abnormal `restarts` since boot, `lastExitCode` (`null` if terminated by signal), and aggregated 5-second packet `stats` (`null` until first frame or right after exit). `stats.droppedMedia` counts cross-worker voice batches dropped in that 5-second window because the SFU fell behind; it is normally 0, and a sustained non-zero value means the SFU is overloaded (add CPU or reduce simultaneous speakers).
- `sfu.stats.txBytes` sums successful UDP payload bytes across workers in their latest roughly 5-second windows. `egressBps` sums the latest wire rates in bytes per second (not bits per second; multiply by 8 / 1,000,000 for Mbps), including an estimated 28 bytes per packet for IPv4 and UDP. `egressLimited` is true if any worker reports budget pressure or a reduced room limit with a bandwidth budget enabled.
- `sfu.stats.fleetProtect` reports whether fleet protection is enabled. `protectLevel` is the lowest ordinary-speaker limit reported by any worker, or `null` if a report lacks a numeric limit. `protectRooms` sums the protected room counts across workers. `protectDrops` counts media packets dropped by protection and `cmdIngressSaved` counts priority packets spared from ingress drops in the latest 5-second window. The three sums treat missing counters as zero. When `SFU_EGRESS_MBPS` is active, `protectRooms` and `protectDrops` can be nonzero even if `fleetProtect` is false.
- `backup`: schedule settings, last backup timestamp/size (`null` after restart until next run), and `lastError` (cleared on next success).
- `checks`: active warnings/errors only (empty array when healthy):

  | ID | Level | Meaning |
  | --- | --- | --- |
  | `sfu_public_ip` | `warn` | SFU enabled with public `PUBLIC_ORIGIN`, but `SFU_PUBLIC_IP` is missing or loopback |
  | `sfu_down` | `error` | `SFU_BIN` is set, but the SFU process is not running |
  | `trust_proxy` | `warn` | `PUBLIC_ORIGIN` uses `https://` without `TRUST_PROXY=1` |
  | `disk_low` | `warn` | Free space on the data or scheduled backup volume is below `DISK_LOW_MB` (default 256 MiB, `0` disables the warning) |
  | `backup_failed` | `warn` | Most recent scheduled backup failed |
  | `turn_partial` | `warn` | Only one of `TURN_URLS` or `TURN_SECRET` is configured |

- `recentErrors`: last 30 runtime errors in memory (`source`: `sfu`, `backup`, or `timer`), message capped at 160 chars with file paths scrubbed to `<path>`. Always an empty array when the server hosts more than one community, so a community token never sees other communities' errors.
- Shares the 60 req/min per-token rate limit; poll at 5-second intervals or slower.

### 3.8 `POST /api/v1/members/sync-batch` (`members:write`)

Syncs 1–100 members in one call, for SeAT `seat-connector:apply:policies` / AA scheduled jobs, so a full roster sync does not hit the 60 requests / minute limit. The whole batch counts as one request; the body limit is 256 KB.

```json
{ "members": [ { "provider": "eve", "externalId": "9001", "role": "member", "groups": ["<group-id>"] }, { "...": "each item exactly as in 3.3" } ] }
```

- Items are processed in order, and each item sees the members created or updated by earlier ones (duplicate names in one batch get a suffix; the same character twice is not created twice).
- **One failing item never stops the batch**: invalid parameters (400), identity conflicts (409), the 500-member limit (409) and ban hits (403) are reported on that item only.
- The batch is saved once and pushed once; if anything was created or changed role, **one** summary admin-log entry is written ("API batch sync: N created, M role changes"); nothing is logged when nothing changed.
- Returns `200`, with `results` in the same order as the input:

```json
{
  "results": [
    { "index": 0, "ok": true, "created": true, "protected": false, "member": { "...": "as in 3.2" } },
    { "index": 1, "ok": true, "created": false, "protected": true, "sharedAccount": true, "member": { "...": "as in 3.2" } },
    { "index": 2, "ok": false, "status": 409, "code": "err.eveBoundOther", "error": "This external character is bound to another member." }
  ],
  "summary": { "total": 3, "created": 1, "updated": 0, "unchanged": 1, "failed": 1 }
}
```

`summary.unchanged` counts successful items with no real change (name, identities, role and groups all unchanged). When the same member appears several times, `member` shows the final state after the batch is saved. Items that reattached an orphaned account (see 3.3) carry `"reattached": true` and count toward `summary.updated`.

### 3.9 Ban list: `GET /api/v1/bans` (`members:read`), `POST /api/v1/bans`, `DELETE /api/v1/bans/:id` (`members:write`)

Ban lists are per community; a banned account cannot join or be synced into the community again. Entries can carry external identities in `externalIds` (`"<provider>:<id>"`), so SeAT / AA can ban characters **before they ever join voice**. Banning an existing member from the web UI also stores all of their external identities.

```json
{ "bans": [{ "id": "<uuid>", "name": "Spy 007", "userId": null, "externalIds": ["eve:9001"], "reason": "spy", "by": "SeAT", "at": 1763900000000 }] }
```

- Entries **never include device fingerprints**.
- `POST` accepts two forms:
  - `{ "memberId": "<uuid>", "reason": "left corp" }`: bans an existing member (removed and disconnected; OW / VP / MA return `403 err.botProtectedRole`, unknown ids `404 err.memberMissing`);
  - `{ "provider": "eve", "externalId": "9001", "name": "Spy 007", "reason": "spy" }`: bans by external identity. A member bound to that character is removed as well (their account, devices and all external identities are recorded); otherwise a **pre-ban** entry is created (`userId: null`; `name` is up to 128 characters and defaults to `externalId`).
  - A new entry returns `201 { ban, created: true }`; if that identity is already banned, the call is idempotent and returns `200 { ban, created: false }`.
- `DELETE /api/v1/bans/:id` lifts a ban (logged as an unban) and returns `{ "ok": true }`; unknown ids return `404 err.banMissing`.
- **No sneaking back in**: `sync` / `sync-batch` return `403 err.banned` for banned accounts, nicknames or external identities; EVE SSO sign-in, one-time activation and joining by invite are blocked by external identity as well.

### 3.10 `GET /api/v1/alts` (`audit:read`)

Members of this community who used the same device, grouped (an anti-spy hint); each group has at least 2 members, ordered by join time:

```json
{ "groups": [[
  { "id": "<uuid>", "name": "Member A", "role": "member", "joinedAt": 1763900000000, "identities": [] },
  { "id": "<uuid>", "name": "Member B", "role": "guest", "joinedAt": 1763901000000, "identities": [] }
]] }
```

Computed within this community only; **never** includes device fingerprints, sessions, emails or password data.

### 3.11 `GET /api/v1/logs` (`audit:read`)

Read-only admin log of this community (the server keeps the latest 500 entries per community).

- `?limit=1..500`, default 100, clamped to 1..500;
- without `since`, returns up to `limit` entries **newest first**; with `?since=<ms timestamp>`, returns only entries with `at > since`, **oldest first**, up to `limit` — use the last entry's `at` as the next `since` for incremental archiving.

```json
{ "logs": [{ "id": "<uuid>", "at": 1763900000000, "actor": "<member id, null for API tokens>", "actorName": "SeAT", "actionCode": "log.ban", "action": "永久拉黑", "targetName": "Spy 007", "detail": "spy" }] }
```

`action` and `detail` are stored in Chinese; use `actionCode` to translate.

### 3.12 Temporary guest links: `GET /api/v1/temp-links` (`members:read`), `POST /api/v1/temp-links`, `DELETE /api/v1/temp-links/:id`, `POST /api/v1/temp-links/purge` (`members:write`)

Lets SeAT / AA / custom sites issue time-limited guest links: outsiders open the link, enter a nickname and join voice without an account. They **can only see and enter the single bound channel**, do not count toward the 500-member limit (at most 200 temporary guests per community at a time), and the temporary account is physically deleted when the link expires, is revoked, its channel is deleted, or the guest stays offline for more than 10 minutes.

- `POST /api/v1/temp-links`: body `{ "roomId": "<channel id>", "hours": 6, "label": "Joint event", "maxUses": 0, "allowTalk": true }`. `hours` is an integer from 1 to 24 (default 6; links always expire); `maxUses` is 0–200 (0 = unlimited); `label` is up to 24 characters; `allowTalk` defaults to `true`, `false` means listen only. Each community keeps at most 20 unexpired temporary links (`409 err.tempLinkLimit`); unknown channel `404 err.roomMissing`; out-of-range values `400 err.params`. Returns `201`:

```json
{ "link": { "id": "<uuid>", "code": "x1y2z3", "roomId": "<channel id>", "label": "Joint event", "allowTalk": true, "maxUses": 0, "uses": 0, "expiresAt": 1763921600000, "by": "SeAT", "at": 1763900000000, "online": 0 },
  "url": "https://voice.example.com/g/<prefix>#temp=x1y2z3" }
```

  `url` uses `/g/<prefix>` when the community has a custom domain prefix, otherwise the site root `/#temp=<code>`.
- `GET /api/v1/temp-links`: `{ "links": [ …as above… ] }`, unexpired links only; `online` is the number of temporary guests online right now.
- `DELETE /api/v1/temp-links/:id`: revokes the link; with `?purge=1` it also removes the guests who joined with it. Returns `{ "ok": true, "purged": 1 }`; unknown link `404 err.tempLinkMissing`.
- `POST /api/v1/temp-links/purge`: clears temporary guests. An empty body removes every temporary guest in the community (add `"revokeAll": true` to also revoke all temporary links); `{ "linkId": "<link id>", "revoke": true }` removes only the guests from that link (`revoke` also revokes it). Returns `{ "ok": true, "purged": 3, "revoked": 0 }` and writes one summary audit log entry.

Removed guests are disconnected from voice and the live connection right away and receive `notice.tempPurged` (automatic cleanup after expiry or revocation sends `notice.tempExpired`).

### 3.13 `POST /api/v1/groups` (`members:write`)

Creates or renames access groups in bulk, so your portal can set up its groups once and then assign them with `sync` / `sync-batch`. Deleting uses `DELETE /api/v1/groups/:id` (see 3.17); groups still used by channel rules are not deleted.

```json
{ "groups": [{ "name": "Supers" }, { "id": "<group-id>", "name": "Scouts" }] }
```

- `groups` has 1–100 items. Without `id`, a group is created by name; a group with the same name (case-insensitive) counts as already there and is skipped (idempotent). With `id`, that group is renamed; its color, badge, management weight and permissions are kept.
- Names are 1–20 characters (longer values are cut). Renaming to another group's name returns `409 err.groupDuplicate`, an unknown `id` returns `404 err.groupMissing`, going over 100 groups returns `409 err.groupLimit`, and an empty name returns `400 err.groupName`. Nothing is saved unless every item is valid.
- When anything was created or renamed, one summary admin-log entry is written ("API synced access groups: N created, M renamed"). Returns `200`:

```json
{ "groups": [{ "id": "<group-id>", "name": "Supers" }, { "id": "<group-id>", "name": "Scouts" }], "created": 1, "renamed": 1 }
```

`groups` lists all access groups of the community after the change (same as `groups` in 3.1).

### 3.14 `GET /api/v1/voice-logs` (`audit:read`)

Incrementally pulls this community's voice join / move / leave records for attendance and voice PAP archives. The server keeps the last 30 days and at most 5000 records per community.

- Records come in write order, **oldest first**; `seq` is an increasing cursor. `?after=<seq>` returns only records after it (start from the oldest record when omitted); `?limit=1..500`, default 100, clamped to 1..500.
- Use the last record's `seq` as the next `after`; fewer records than `limit` means you have caught up.

```json
{ "logs": [{ "seq": 1024, "id": "<uuid>", "userId": "<member id>", "userName": "[ALPHA] Xerxes", "action": "move", "roomId": "<channel id>", "roomName": "Squad A", "fromRoomId": "<channel id>", "fromRoomName": "Lobby", "at": 1763900000000 }] }
```

- `action`: `join` joined voice, `move` switched channels in the same community (`fromRoomId` / `fromRoomName` are the previous channel, `null` for other actions), `leave` left voice, `record_start` / `record_stop` started / stopped recording that channel (recordings stay on the recorder's device; the server only logs these two events).
- `userName` / `roomName` are the names at the time of the record. As in 3.1, records from hidden channels are included; do not forward them to regular members as is.

### 3.15 `POST /api/v1/role-names` (`members:write`)

Shows roles under your external system's names in this community's UI (for example, MA shown as a squad name). **Display only; permissions do not change.** Custom names are sent only in the signed-in snapshot of this community's members (`guild.roleNames`). Signed-out pages, public static files, other communities and temporary guests never receive them.

```json
{ "roleNames": { "ma": "Commander", "ca": "Squad Lead", "member": "" } }
```

- Keys are `owner` / `vp` / `ma` / `ca` / `ca2` / `member` / `vip` / `guest`; only the roles you send change. An empty string restores the default name. Unknown keys or non-string values return `400 err.params`.
- After trimming, names are at most 20 characters and cannot contain control characters or `` < > & " ' ` ``; otherwise `400 err.roleName`.
- No two roles may end up with the same display name (case-insensitive). Roles still using their default are compared by their Chinese and English full and short names (such as 全频道管理员, Server Admin, MA); otherwise `409 err.roleNameDuplicate`. Nothing is saved unless the whole request is valid.
- Short codes such as OW / VP / MA / CA / CA2 are not replaced in the UI. Each change writes one audit log entry. Returns `200`:

```json
{ "roleNames": { "ma": "Commander", "ca": "Squad Lead" }, "changed": ["ma", "ca"] }
```

`roleNames` is the community's full set of custom names after the change; `changed` lists the roles this request actually changed.

### 3.16 `POST /api/v1/rooms/:id/access` (`members:write`)

Sets a channel's three independent access rules. Each rule is a minimum role plus access groups: every condition you set must be met, and holding any one of the listed groups is enough. A rule with neither set is off.

| Rule | Fields | Meaning |
| --- | --- | --- |
| Join | `minRole`, `allowedGroups` | Who can join the channel; same as Who can join and Only these access groups can join on the web (admins who manage the channel are not limited) |
| Visible | `seeMinRole`, `seeGroups` | Who can see a hidden channel. When set, it alone decides visibility, so members can see a channel they cannot join. The channel owner always sees it; other admins are not exempt. Subchannels of a channel you cannot see stay hidden too |
| Occupants | `peekMinRole`, `peekGroups` | Who can see how many people are in the channel and who they are. Overrides the community-wide setting for other channels' members, stricter or looser; the channel owner and members already in the channel always see them |

```json
{ "minRole": "ma", "seeGroups": ["<group id>"], "peekMinRole": "vp", "peekGroups": ["<group id>"] }
```

- Only the fields you send change. Roles take `owner` / `vp` / `ma` / `ca` / `ca2` / `member` / `vip` (not `guest`); `""` or `null` clears them. Groups take an array of existing group ids in this community (up to 100); `[]` clears them. `hidden` is a boolean. Invalid values return `400 err.params`; an unknown channel returns `404 err.roomMissing`.
- Consistency: a channel with a visibility rule is hidden automatically, and `hidden: false` then returns `400 err.seeNeedHidden` (on the web, Hide this channel is greyed out and stays checked, and the external rules are shown read-only). Hiding needs a join or visibility rule; `hidden: true` without either returns `400 err.hiddenNeedRole`, and clearing all rules unhides the channel.
- The reception channel cannot have join or visibility limits, and none of its parents can be hidden (`400 err.reception`); occupancy rules are allowed.
- After saving, anyone in the channel or its subchannels (second and third level) who may no longer stay is moved back to the reception channel with a notice, and online members' views update live. Each change writes one audit log entry (entries about hidden channels are shown only to members who can see them).
- Access groups used by any of the three rules cannot be deleted on the web (`409 err.groupInUse`). Returns `200`:

```json
{ "room": { "id": "<channel id>", "name": "War Room", "hidden": true, "minRole": "ma", "allowedGroups": [], "seeMinRole": null, "seeGroups": ["<group id>"], "peekMinRole": "vp", "peekGroups": ["<group id>"] }, "changed": true }
```

### 3.17 `DELETE /api/v1/groups/:id` (`members:write`)

Deletes an access group.

- Unknown group: `404 err.groupMissing`. A group still used by any channel's join, visibility or occupancy rule returns `409 err.groupInUse` (groups in use are never force-deleted; remove the group from those rules with 3.16 or on the web first).
- The group is removed from every member. Anyone talking thanks to the group's "shout across channels" or "priority speaker" permission, and anyone currently shouting to this group, is stopped on the spot. One audit log entry "API deleted access group" is written (entries about secret groups are shown only to members who can see them). Returns `200 { "ok": true }`.

### 3.18 `GET /api/v1/alerts` (`alerts:write` or `members:read`)

Lists this community's Rally Alerts, for bots that relay them incrementally or for dashboards.

- `?active=1` (or `true`): only alerts still running (not closed, and within 2 hours after the start time).
- `?since=<ms timestamp>`: only alerts published after `since` (`at > since`), oldest first (pass the last `at` as the next `since`). Without `since`, newest first.
- `?limit=1–100`, default 50; non-numeric values return `400 err.params`. A community keeps its latest 50 alerts.
- Only counts are returned, never the member IDs of targets or responses. Returns `200`:

```json
{ "alerts": [{ "id": "<alert-id>", "title": "Saturday 20:00 form-up", "note": "Bring your gear", "room": "<room-id>", "roomName": "Lobby", "startAt": 1763990000000, "level": "urgent",
  "scope": { "type": "groups", "groups": ["<group-id>"] }, "byName": "Token name", "at": 1763980000000, "closedAt": null, "counts": { "ack": 3, "omw": 1, "no": 0, "pending": 8 } }] }
```

`scope` is the one used when publishing (`all` / `roles` / `rooms` / `groups`); `closedAt` is when the alert was closed by hand, or `null`.

## 4. Integration Guides

> **Official plugins (Beta)**: if you run Alliance Auth 4/5 or SeAT 5, you can install the official plugins directly instead of building from scratch:
> - Alliance Auth 4/5: [rallyvox/aa-rallyvox](https://github.com/rallyvox/aa-rallyvox)
> - SeAT 5 (`warlof/seat-connector ^3.0`): [rallyvox/seat-connector-rallyvox](https://github.com/rallyvox/seat-connector-rallyvox)
>
> See [Plugins & integrations](https://rallyvox.app/plugins.html?lang=en) for all integrations. The steps below outline the API flow if you are building your own integration:

If you also use built-in EVE SSO, set the role authority under **EVE Integration** to **External system managed** so your portal controls roles while RALLYVOX refreshes character affiliations.

### Alliance Auth (`ServiceHook`)

1. Create a token with `members:read`, `members:write`, and `alerts:write`; create a separate `audit:read`-only token for security pages.
2. Implement `ServiceHook` in your AA service module:
   - **Activate**: call `POST /api/v1/members/sync` (`provider: "eve"`, `externalId` = main character ID, `role` mapped from AA state, `groups` mapped from AA groups to `GET /api/v1/meta` `groups[].id`), then `POST /api/v1/members/activate` and redirect/show the one-time link to the user.
   - **`update_groups` / `validate_user`**: re-sync with the updated role, groups and full `identities` list; scheduled full syncs should use `POST /api/v1/members/sync-batch` in batches of 100.
   - **`delete_user`**: look up the member ID via `GET /api/v1/members?provider=eve&externalId=<char-id>` and call `DELETE /api/v1/members/:id`; for blacklisted players use `DELETE /api/v1/members/:id?ban=1&reason=...`, and pre-ban characters who never joined with `POST /api/v1/bans`.
3. Fleet pings: invoke `POST /api/v1/alerts` from your Fleet Operations plugin; for voice PAP, fetch the live roster with `GET /api/v1/members?room=<fleet-channel-id>`.

### SeAT 5 (`eveseat/web: ^5.0` + `warlof/seat-connector: ^3.0`; 2.x only supports SeAT 4)

1. Create a token with the same scopes as above.
2. Implement a `seat-connector` driver client:
   - **`seat-connector:sync:sets`**: `GET /api/v1/meta` `groups[]` are the sets to map; map SeAT roles / corporations / titles one to one to access groups (Supers, Scouts, ...). `rooms[].allowedGroups` / `hidden` show which channels each group opens.
   - **Registration**: `POST /api/v1/members/sync` followed by `POST /api/v1/members/activate`, returning the activation link to SeAT.
   - **`seat-connector:apply:policies`** (scheduled): compute each member's `role` and `groups` from SeAT policies and send them with `POST /api/v1/members/sync-batch` in batches of 100 (one rate-limit hit per batch; check `results[].code` to retry or alert on failures).
   - **Revocation and blacklist**: when a character leaves the corp/alliance, call `DELETE /api/v1/members/:id` (or sync role to `guest` to keep the account); ban with `DELETE /api/v1/members/:id?ban=1` or pre-ban with `POST /api/v1/bans`, and lift bans with `DELETE /api/v1/bans/:id`. Syncing a banned character returns `403 err.banned`, so the scheduler cannot bring them back.
   - **Activity and audit**: `voiceSeconds` / `weekVoiceSeconds` / `active` from `GET /api/v1/members` drive activity stats and inactive-account cleanup; security pages use an `audit:read` token for `GET /api/v1/alts` (shared devices) and `GET /api/v1/logs?since=<last at>` (incremental admin-log archive).
3. Multi-corp alliance instances: issue a separate token per corp so audit logs distinguish each source.

### Custom Portals / Neucore

Follow the §3.3 → §3.4 → §3.5 flow. `POST /api/v1/members/sync` is idempotent, so periodic full syncs will not create duplicates or spam audit logs.
