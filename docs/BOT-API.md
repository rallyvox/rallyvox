**[English](BOT-API.en.md)**

# 外部管理 Bot API(`/api/v1/*`)

供 Alliance Auth、SeAT、Neucore 或自研站点管理成员与发布作战通知。下文示例地址为 `https://voice.example.com`,替换成你的实例地址。

## 1. 令牌

- 在「社区设置 → 外部对接与推送 → 外部接口令牌」创建(仅频道所有者或站长:令牌拿到的是社区完整视角,含全部隐藏频道与私密组)。每个实例最多 10 个。
- 从 v0.8.1 起只有频道所有者或站长能创建、查看和吊销令牌;此前由总管理(VP)或全频道管理员(MA)创建的令牌升级后照常可用,请频道所有者升级后在令牌列表里核对,吊销不认识的令牌。
- 明文格式 `rvx_bot_<43 位>`,**只在创建时显示一次**;服务端只存 SHA-256 摘要,列表里只显示前 12 位。
- 权限范围(至少选一项):

| scope | 允许 |
| --- | --- |
| `members:read` | `GET /api/v1/meta`、`GET /api/v1/members`、`GET /api/v1/bans`、`GET /api/v1/temp-links`、`GET /api/v1/alerts` |
| `members:write` | `POST /api/v1/members/sync`、`POST /api/v1/members/sync-batch`、`POST /api/v1/members/activate`、`DELETE /api/v1/members/:id`、`POST /api/v1/bans`、`DELETE /api/v1/bans/:id`、`POST /api/v1/temp-links`、`DELETE /api/v1/temp-links/:id`、`POST /api/v1/temp-links/purge`、`POST /api/v1/groups`、`DELETE /api/v1/groups/:id`、`POST /api/v1/role-names`、`POST /api/v1/rooms/:id/access` |
| `alerts:write` | `POST /api/v1/alerts`、`GET /api/v1/alerts` |
| `ops:read` | `GET /api/v1/diagnostics`(只读运维诊断;创建令牌时默认不勾选) |
| `audit:read` | `GET /api/v1/alts`、`GET /api/v1/logs`、`GET /api/v1/voice-logs`(安全审计只读;创建令牌时默认不勾选) |

各范围互相独立:只有 `ops:read` 的令牌读不了成员与频道,只有 `members:read` 的令牌读不了诊断数据与审计信息。给监控面板单独建一个只勾 `ops:read` 的令牌,给 SeAT / AA 的安全审计页单独建一个勾 `audit:read` 的令牌。

- 吊销后立即失效。创建、吊销、同步、移出、发通知都会记入管理日志(不记令牌明文)。

## 2. 鉴权、限流与安全边界

```http
Authorization: Bearer rvx_bot_xxxxxxxx
Content-Type: application/json
```

- 只认 `Authorization` 头,不接受 Cookie,也不检查 `Origin`。
- 每个令牌 **60 次 / 分钟**(`sync-batch` 整批只算 1 次);发布作战通知另受 3 次 / 分钟限制。
- 请求体默认最大 32 KB,`sync-batch` 放宽到 256 KB,超出返回 `413 err.tooLarge`。
- Bot **只能授予** `ca`(子频道管理员)、`ca2`(二级子频道管理员)、`member`、`vip`、`guest`。
- 已是 `owner` / `vp` / `ma` 的成员受保护:不能被 Bot 移出(403),同步时保留原身份与管辖频道,只刷新昵称、外部身份与权限组(`groups` 以外部系统为准,显式传入时照常刷新),响应带 `protected: true`。社区开了「允许外部接口移出总管理与全频道管理员」后,`DELETE /api/v1/members/:id` 可以移出 / 拉黑 VP 与 MA(见 3.5);频道所有者始终不能被移出,Bot 也始终不能授予、修改或激活这三种身份。
- 部署时设 `BOT_API_LOCAL_ONLY=1`,Bot API 只答本机或内网直连的请求:带 `X-Forwarded-For` / `X-Real-IP` 头(经反向代理)或来自公网地址的请求在校验令牌之前就返回 `403 err.botLocalOnly`,公网无法探测令牌是否有效。外部系统须绕过反向代理、走本机或内网地址调用(同机部署用 `http://127.0.0.1:7419`,同一 Docker 网络用 `http://rallyvox:7419`)。
- 错误统一为 `{ "error": "按社区默认语言的说明", "code": "err.xxx" }`。

| HTTP | code | 含义 |
| --- | --- | --- |
| 400 | `err.params` | 参数缺失或不合法(含授予高阶身份) |
| 400 | `err.caScope` / `err.ca2Scope` | `ca` 须给顶级子频道,`ca2` 须给二级子频道(三级频道不能当管辖频道) |
| 401 | `err.botToken` | 令牌缺失、无效或已吊销 |
| 403 | `err.botScope` | 令牌没有该权限范围 |
| 400 | `err.groupName` | 权限组名称为空 |
| 400 | `err.roleName` | 身份显示名超过 20 字或含控制字符、`` < > & " ' ` ``(见 3.15) |
| 400 | `err.seeNeedHidden` / `err.hiddenNeedRole` | 设了可见规则的频道不能取消隐藏 / 没有进入或可见规则的频道不能隐藏(见 3.16) |
| 400 | `err.reception` | 接待频道不能设进入或可见限制,它的任一上级不能隐藏(见 3.16) |
| 400 | `err.alertScope` | 通知范围不合法(如按身份组发布时组为空或不是本社区的组,见 3.6) |
| 403 | `err.botLocalOnly` | 开了 `BOT_API_LOCAL_ONLY=1`,而请求经过反向代理或来自公网 |
| 403 | `err.botProtectedRole` | 目标是 OW / VP / MA(VP / MA 在社区允许时可移出,见 3.5) |
| 403 | `err.botCrossGuild` | 签发激活链接时,对方还加入了其他社区(或是站长),见 3.4 |
| 403 | `err.botNoIdentity` | 签发激活链接时,对方没有绑定任何外部身份(纯本地注册的账号),见 3.4 |
| 403 | `err.banned` | 同步的账号、昵称或外部身份在本社区黑名单里(防止定时同步把已拉黑的人拉回来) |
| 404 | `err.banMissing` | 黑名单条目不存在 |
| 404 | `err.memberMissing` | 成员不存在 |
| 404 | `err.groupMissing` | 要改名或删除的权限组不存在 |
| 404 | `err.roomMissing` | 频道不存在 |
| 409 | `err.eveBoundOther` | 某个外部角色已绑定到其他成员(含持有者不止一个、还在其他社区或是站长的情况,见 3.3) |
| 409 | `err.groupDuplicate` / `err.groupLimit` | 权限组重名 / 已满 100 个 |
| 409 | `err.groupInUse` | 要删除的权限组仍被频道规则引用(见 3.17) |
| 409 | `err.roleNameDuplicate` | 生效后两个身份显示成同一个名字(见 3.15) |
| 409 | `err.memberLimit` | 成员已满(默认 500 人,服务器可用 `MEMBER_MAX` 调整) |
| 413 | `err.tooLarge` | 请求体超过上限 |
| 429 | `err.botRate` | 调用太频繁 |

作战通知的错误码与网页发布一致(`err.alertTitle`、`err.alertRoom`、`err.alertStart`、`err.alertScope`、`err.alertNobody`、`err.alertRate`)。

## 3. 接口

### 3.1 `GET /api/v1/meta`(`members:read`)

```json
{
  "guild": { "name": "Alpha 军团", "number": 12345678, "reception": "<频道 id>", "lang": "zh-CN", "timeZone": "Asia/Shanghai" },
  "rooms": [{ "id": "<id>", "num": 1001, "name": "大厅", "parent": null, "mode": "free", "hidden": false, "minRole": null, "allowedGroups": [], "seeMinRole": null, "seeGroups": [], "peekMinRole": null, "peekGroups": [] }],
  "groups": [{ "id": "<组 id>", "name": "超旗组" }],
  "roles": [{ "id": "ca", "name": "子频道管理员", "nameEn": "Channel Admin" }],
  "roleNames": { "ma": "指挥官" }
}
```

`rooms` 列出社区的全部频道,包括设了「对无权进入者隐藏此频道」的隐藏频道(机器人令牌仅由频道所有者或站长创建,按服务器侧集成看待,不按身份过滤);请勿把这份清单原样转发给普通成员。

`groups` 是社区的全部横向频道权限组(在「社区设置 → 准入与邀请 → 身份组与权限」里建,最多 100 个),供 SeAT `seat-connector:sync:sets` / AA 把自己的组或角色一对一映射过来;`rooms[].allowedGroups` 为限定准入的组 id(空数组为不限),`hidden` 表示对无权进入者隐藏;`seeMinRole` / `seeGroups`、`peekMinRole` / `peekGroups` 是频道的可见与看人数规则(见 3.16)。`roleNames` 是本社区的自定义身份显示名(见 3.15),没设时为 `{}`。

组在网页里还可以设成**自定义身份组**,这时 `groups[]` 的元素按需多出 4 个可选字段(没设的不出现,纯准入组仍是 `{ "id", "name" }`):`color`(徽章颜色,`#rrggbb` 小写)、`showBadge: true`(在成员列表显示徽章)、`priority`(管理权重 1–99,同一基础身份下高的可以管理低的)、`permissions`(能力键数组,取值 `prioritySpeak` / `shout` / `moveMembers` / `muteMembers` / `publishAlerts` / `manageInvites` / `kickMembers` / `manageRooms` / `viewAudit` / `assignGroups` / `record`)。这些字段只在网页里改,外部接口只读;游客与临时访客持有的组不生效任何能力,OW / VP / MA 始终高于只靠身份组获得能力的成员。

`roles` 只列 Bot 可授予的 5 个身份。`ca` / `ca2` 的 `scope` 取 `rooms[].id`(`parent` 为 `null` 的是顶级子频道)。

### 3.2 `GET /api/v1/members`(`members:read`)

可选查询参数(可叠加):

- `?provider=eve&externalId=9001` 精确查找(两个参数须同时给出,否则 400;匹配成员任一外部身份,含小号);
- `?online=1`(或 `true`)只返回当前在线的成员;
- `?room=<频道 id>` 只返回此刻在该语音频道里的成员(作战频道实时花名册,用于记语音 PAP;频道不存在时返回空数组)。

```json
{ "members": [{ "id": "<uuid>", "name": "[ALPHA] Xerxes", "role": "member", "scope": null, "muted": false, "online": true, "room": "<频道 id 或 null>", "joinedAt": 1763900000000,
  "groups": ["<组 id>"], "voiceSeconds": 45296, "weekVoiceSeconds": 12030, "active": true, "level": 3,
  "identities": [{ "provider": "eve", "id": "9001", "name": "Xerxes", "corpId": "1001", "corpName": "Alpha Corp", "corpTicker": "ALPHA", "allianceId": "5001", "allianceName": "Alpha Alliance", "allianceTicker": "AAA", "main": true, "syncedAt": 1763900000000 }] }] }
```

- `groups`:成员在本社区持有的权限组 id;
- `voiceSeconds` / `weekVoiceSeconds`:累计 / 近 7 天语音在线整秒数(不按小时取整,便于统计活跃、清理僵尸号);
- `active`:近 7 天语音满 3 小时;`level`:按累计在线时长算的活跃等级。

不含密码、会话、设备、叠加页密钥等字段。

### 3.3 `POST /api/v1/members/sync`(`members:write`,幂等)

```json
{
  "provider": "eve", "externalId": "9001", "name": "[ALPHA] Xerxes", "role": "member", "scope": null,
  "identities": [
    { "provider": "eve", "id": "9001", "name": "Xerxes", "corpId": "1001", "corpName": "Alpha Corp", "corpTicker": "ALPHA", "allianceId": "5001", "allianceName": "Alpha Alliance", "allianceTicker": "AAA", "main": true }
  ]
}
```

- `provider` 匹配 `^[a-z0-9_-]{2,20}$`,`externalId` 1–64 字符,均必填。
- `name` 可选,成员的显示昵称,最长 128 字符(超出部分截断);省略时新建的成员以 `externalId` 为昵称,已有成员不改昵称。
- `groups` 可选,最多 100 个本社区已有的权限组 id(不存在的 id 返回 400);省略时不动原分组,传数组则整体替换。撤掉组后若对方正在已无权进入的频道里,当场移回接待频道并停麦。
- `identities` 可选,最多 20 条,整体替换原列表;只保留第一条 `main: true`,都没有时首条为主角色。省略且为新建时自动补一条以 `externalId` 为 id 的主身份。
- 按 `(provider, externalId)` 或 `identities` 中任一角色查找成员;命中多个不同成员时返回 409。
- **新建**:返回 `201 { member, created: true }`;昵称重名时自动加 `#2…#9` 后缀。新成员没有密码,用激活链接登录。
- 同步前会查本社区黑名单(账号、昵称、主外部身份与 `identities` 里的每个角色),命中返回 `403 err.banned`。
- **更新**:返回 `200 { member, created: false, protected }`(受保护的 OW / VP / MA 保持原身份与管辖频道,但显式传入的 `groups` 照常刷新);降为 `guest` 时清说话状态,开启「游客只能进接待频道」时移回接待频道。
- **孤儿账号自动接回**:被 `DELETE /members/:id` 移出后,全局账号(带着外部身份)还在,只是不属于任何社区。再同步时若本社区没人持有这些外部身份,而全服恰好 1 个账号持有、它不属于任何社区、不是站长、也不在本社区黑名单里,就把它接回本社区,保留原账号 id、用户名、密码与语音时长,再按本次请求刷新身份、昵称、外部身份与组;返回 `200 { member, created: false, reattached: true }`。持有者不止一个、持有者还在其他社区或是站长时照旧 `409 err.eveBoundOther`;命中黑名单 `403 err.banned`。

主角色的展示信息(角色名、军团缩写)会显示在频道树、成员列表等处,如 `[ALPHA] Xerxes / 老张`。

### 3.4 `POST /api/v1/members/activate`(`members:write`)

请求 `{ "memberId": "<uuid>" }` 或 `{ "provider": "eve", "externalId": "9001" }`,返回:

```json
{ "url": "https://voice.example.com/api/auth/activate?token=<一次性令牌>", "expiresAt": 1763900900000 }
```

- 链接 **15 分钟内有效、只能用一次**;仅存在服务端内存,服务重启后作废。
- 频道所有者、总管理、全频道管理员(OW / VP / MA)不能被激活,返回 `403 err.botProtectedRole`;还加入了其他社区(或是站长)的账号也不能,返回 `403 err.botCrossGuild`(一个社区的令牌不能签发可登录其他社区的链接,请本人用自己的账号密码登录);没有绑定任何外部身份的成员(纯本地注册的账号,不属于外部系统)也不能,返回 `403 err.botNoIdentity`;其余已绑定外部身份的成员(含已设本地密码的)都可以。玩家点确认时按最新数据再核一遍以上条件,不满足则跳 `/#eve_err=state`。
- **忘记密码的老成员**:给他重新签发一次激活链接即可。有登录名的账号在确认页会多一个选填的「新密码」(8–128 位):填了就同时重设密码并登录,留空只登录;账号 id、语音时长、外部身份与权限组都保留,不用删号重建。没有登录名的外部同步账号确认页不显示该项,登录后可在「账号与安全」设置用户名和密码。
- 浏览器打开链接先看到一个**确认页**(`GET`,不消费令牌,所以聊天软件的链接预览不会把它用掉);玩家点「确认登录」后由页面提交 `POST /api/auth/activate`(表单字段 `token` 与选填的 `password`,校验同源),这时才消费令牌、签发登录 Cookie 并跳到首页(同账号其他已登录页面会被顶下线)。新密码不合规时返回 `400 err.passwordLength`,令牌不会被用掉。
- 提交后:失效 / 已用过跳 `/#eve_err=state`;昵称或设备在黑名单中跳 `/#eve_err=banned`。
- 请通过私信等私密渠道发给本人,**不要发到公开频道**。

### 3.5 `DELETE /api/v1/members/:id`(`members:write`)

等同「踢出社区」:删除成员与头像,断开在线连接,对方收到被移出提示。返回 `{ "ok": true }`。频道所有者始终返回 `403 err.botProtectedRole`;VP / MA 默认也返回 403,社区在「社区设置 → 外部对接与推送 → 外部系统接管」开了「允许外部接口移出总管理与全频道管理员」(只有频道所有者或站长能开)后可以移出 / 拉黑。

加 `?ban=1`(或 `true`,可带 `&reason=<最多 80 字>`)时同时拉黑:写入黑名单(账号、昵称、设备与全部外部身份),记「永久拉黑」日志,对方收到被拉黑提示;返回 `{ "ok": true, "ban": { ... } }`(格式同 3.9,不含设备)。

加 `?deleteOrphan=1`(或 `true`)时,移出后该账号若已不属于任何社区、也不是站长,就连同其会话一并**物理删除**账号,响应多带 `"accountDeleted": true`;之后同一外部身份再同步会新建账号(语音时长从零算)。不带这个参数时按部署的 `BOT_DELETE_ORPHAN=1` 决定(默认关,只移出、保留全局账号以便再同步时自动接回,见 3.3);`?deleteOrphan=0` 可在开了 `BOT_DELETE_ORPHAN` 时单次关掉。

### 3.6 `POST /api/v1/alerts`(`alerts:write`)

```json
{ "title": "周六 20:00 集合", "note": "带好船", "room": "<集合频道 id>", "startAt": 1763990000000, "level": "urgent",
  "scope": { "type": "roles", "roles": ["member", "vip"] }, "external": true }
```

- `scope` 省略时为全员;也可 `{ "type": "roles", "roles": [...] }`、`{ "type": "rooms", "rooms": ["<频道 id>"] }`(发布时在这些频道及其二级、三级子频道的在线成员)或 `{ "type": "groups", "groups": ["<组 id>"] }`(持有任一所选身份组的成员;须非空且都是本社区已有的组,否则 `400 err.alertScope`)。
- `startAt` 省略为立即;可设 5 分钟前到 7 天后。`level` 为 `normal` 或 `urgent`。
- `external: true` 同时推送到已配置的 Discord / Telegram / Slack / 企业微信 / 钉钉 / 飞书。
- 发布者显示为令牌名称。返回 `201 { "alert": "<id>" }`。

### 3.7 `GET /api/v1/diagnostics`(`ops:read`)

只读的运行状态摘要,给监控面板和故障排查用。响应里**没有**任何密钥、令牌、成员名或 id、聊天内容、外推地址、服务器地址和目录路径。

```json
{
  "version": "0.8.7", "build": "a1b2c3d", "builtAt": "2026-12-14T08:00:00Z",
  "node": "v24.11.0", "uptimeSec": 3600,
  "memoryMb": { "rss": 64, "heapUsed": 28 },
  "counts": { "members": 120, "online": 45, "inVoice": 38, "streams": 45, "overlays": 4, "rooms": 12 },
  "sfu": { "enabled": true, "running": true, "workers": 4, "port": 3479, "restarts": 0, "lastExitCode": null, "lastExitAt": null,
    "stats": { "updatedAt": 1763990000000, "peers": 38, "inPps": 150, "outPps": 900, "udpIn": 160, "droppedMedia": 0,
      "fleetProtect": true, "protectLevel": 4, "protectRooms": 2, "protectDrops": 18, "cmdIngressSaved": 3 } },
  "backup": { "enabled": true, "intervalHours": 24, "keep": 7, "lastAt": 1763980000000, "lastSize": 5242880, "lastError": null },
  "checks": [{ "id": "trust_proxy", "level": "warn", "detail": "PUBLIC_ORIGIN is https but TRUST_PROXY is not 1; rate limits see the proxy address" }],
  "recentErrors": [{ "at": 1763985000000, "source": "sfu", "message": "转发服务退出(SIGABRT)" }]
}
```

- `version` 是服务端包版本号。同一版本的热修可用 `build` 区分（提交哈希前 7 位小写或自定义构建标识，缺失时为 `dev`）。`builtAt` 为构建时间（官方镜像使用 UTC ISO 8601），未记录时为 `null`。
- `counts`:只统计令牌所属社区。`members` 注册成员数;`online` 在线成员数;`inVoice` 在本社区语音频道里的人数;`streams` 实时连接数;`overlays` OBS 叠加页连接数;`rooms` 频道数。
- `sfu`:`enabled` 是否配置了 `SFU_BIN`;`running` 转发服务是否就绪;`workers` / `port` 工作线程数与起始 UDP 端口;`restarts` 本次启动以来异常退出的次数;`lastExitCode` 最近一次的退出码(被信号结束时为 `null`);`stats` 是各工作线程最近一次统计(每 5 秒一帧)的合计——连接数、每秒收 / 发的音频包数、每秒收到的 UDP 包数,以及 `droppedMedia`(这 5 秒里因积压丢弃的跨线程语音批次数,正常为 0,持续大于 0 说明转发服务过载,要加 CPU 或减少同时说话的人),还没收到统计或转发服务刚退出时为 `null`。
- `sfu.stats.txBytes` 为各工作线程最近约 5 秒窗口内成功发送的 UDP 载荷字节数之和(不含 IP/UDP 头);`egressBps` 为各线程最近含头出口字节率之和(字节/秒,非比特/秒;乘以 8 / 1,000,000 换算为 Mbps,每包按 IPv4+UDP 加 28 字节估算);`egressLimited` 为布尔值,表示开启出口预算后任一线程处于带宽压力或存在降档房间。
- `sfu.stats.fleetProtect` 表示是否开启舰队保护。`protectLevel` 为各工作线程上报的普通发言路数上限中的最小值，任一统计帧未提供数字时为 `null`。`protectRooms` 为各线程受保护房间数之和。`protectDrops` 和 `cmdIngressSaved` 分别为最近 5 秒内保护机制丢弃的媒体包数和入站拥塞时保住的优先包数。三项求和时缺失值按 0 计。开启 `SFU_EGRESS_MBPS` 后，即使 `fleetProtect` 为 `false`，`protectRooms` 与 `protectDrops` 也可能非零。
- `backup`:定时在线备份的开关、间隔、保留份数,最近一次成功的时间与文件字节数;`lastError` 是最近一次失败的原因(成功后清空)。服务端重启后 `lastAt` 回到 `null`,直到下一次备份。
- `checks`:只列当前命中的告警,没有问题时为空数组。`id` 是稳定标识,`level` 为 `warn` 或 `error`,`detail` 是一句英文说明。

  | id | level | 含义 |
  | --- | --- | --- |
  | `sfu_public_ip` | warn | 已启用转发服务、`PUBLIC_ORIGIN` 是公网地址,但 `SFU_PUBLIC_IP` 没填或是本机地址:外网成员连不上语音 |
  | `sfu_down` | error | 配置了 `SFU_BIN`,但转发服务当前没在运行(正在重启或启动失败) |
  | `trust_proxy` | warn | `PUBLIC_ORIGIN` 是 `https://` 但没设 `TRUST_PROXY=1`:限流看到的都是反向代理的地址 |
  | `disk_low` | warn | 数据卷或定时备份卷的可用空间低于 `DISK_LOW_MB`(默认 256 MiB,设为 `0` 关闭告警) |
  | `backup_failed` | warn | 最近一次定时备份失败 |
  | `turn_partial` | warn | `TURN_URLS` 与 `TURN_SECRET` 只配了一个:中继不会生效 |

- `recentErrors`:最近 30 条运行错误(只在内存里,重启清空;服务器上有多个社区时恒为空数组,别的社区的报错不给社区令牌看),`source` 为 `sfu`(转发服务退出)、`backup`(备份失败)或 `timer`(其他定时任务出错);`message` 最长 160 字符,其中的文件路径已替换为 `<path>`。
- 与其他接口共用每个令牌 60 次 / 分钟的限流,轮询间隔建议不低于 5 秒。

### 3.8 `POST /api/v1/members/sync-batch`(`members:write`)

一次同步 1–100 名成员,给 SeAT `seat-connector:apply:policies` / AA 全团定时任务用,免得逐人调用撞 60 次 / 分钟限流。整批只算 1 次限流,请求体上限 256 KB。

```json
{ "members": [ { "provider": "eve", "externalId": "9001", "role": "member", "groups": ["<组 id>"] }, { "...": "每项与 3.3 完全相同" } ] }
```

- 逐条按顺序处理,后一条看得到前一条刚建 / 改的成员(同批重名自动加后缀,同一角色出现两次不会重复建号)。
- **单条失败不中断整批**:参数非法(400)、外部身份冲突(409)、满 500 人(409)、命中黑名单(403)都只记在该条结果里。
- 整批只写一次库、只推送一次;有新建或身份变更时只记 **1 条**汇总管理日志(「外部接口批量同步:新建 N 人,身份变更 M 人」),全无变更不记。
- 返回 `200`,`results` 与输入一一对应:

```json
{
  "results": [
    { "index": 0, "ok": true, "created": true, "protected": false, "member": { "...": "同 3.2" } },
    { "index": 1, "ok": true, "created": false, "protected": true, "sharedAccount": true, "member": { "...": "同 3.2" } },
    { "index": 2, "ok": false, "status": 409, "code": "err.eveBoundOther", "error": "这个外部角色已绑定到其他成员。" }
  ],
  "summary": { "total": 3, "created": 1, "updated": 0, "unchanged": 1, "failed": 1 }
}
```

`summary.unchanged` 是成功但没有任何实质变化(昵称、外部身份、身份、分组都没变)的条数;同一成员在批内出现多次时,`member` 按整批写库后的最终状态输出。接回孤儿账号(见 3.3)的条目带 `"reattached": true`,计入 `summary.updated`。

### 3.9 黑名单:`GET /api/v1/bans`(`members:read`)、`POST /api/v1/bans`、`DELETE /api/v1/bans/:id`(`members:write`)

黑名单按社区隔离,命中时该账号不能再加入或被同步进本社区;条目可带外部身份 `externalIds`(`"<provider>:<id>"`),SeAT / AA 可以预先拉黑**还没进过语音**的角色。网页「拉黑」已有成员时也会顺带记下其全部外部身份。

```json
{ "bans": [{ "id": "<uuid>", "name": "007间谍", "userId": null, "externalIds": ["eve:9001"], "reason": "间谍", "by": "SeAT", "at": 1763900000000 }] }
```

- 返回的条目**不含设备指纹**。
- `POST` 两种写法:
  - `{ "memberId": "<uuid>", "reason": "退团" }`:拉黑社区内已有成员(同时移出并断开;OW / VP / MA 返回 `403 err.botProtectedRole`,不存在 `404 err.memberMissing`);
  - `{ "provider": "eve", "externalId": "9001", "name": "007间谍", "reason": "间谍" }`:按外部身份拉黑。社区里有绑定该角色的成员就一并移出(记下其账号、设备与全部外部身份);还没加入的写**预拉黑**记录(`userId: null`,`name` 最长 128 字符,缺省为 `externalId`)。
  - 新建返回 `201 { ban, created: true }`;该外部身份已在黑名单里时幂等返回 `200 { ban, created: false }`。
- `DELETE /api/v1/bans/:id` 解封,记「解除拉黑」日志,返回 `{ "ok": true }`;不存在 `404 err.banMissing`。
- **防回流**:`sync` / `sync-batch` 遇到黑名单里的账号、昵称或外部身份一律 `403 err.banned`;EVE SSO 登录、一次性激活、凭邀请加入社区同样按外部身份拦截。

### 3.10 `GET /api/v1/alts`(`audit:read`)

本社区内用过同一设备的成员分组(反 007 提示),每组至少 2 人,组内按入群先后:

```json
{ "groups": [[
  { "id": "<uuid>", "name": "成员A", "role": "member", "joinedAt": 1763900000000, "identities": [] },
  { "id": "<uuid>", "name": "成员B", "role": "guest", "joinedAt": 1763901000000, "identities": [] }
]] }
```

只在本社区成员范围内计算;**不含**设备指纹、会话、邮箱或密码信息。

### 3.11 `GET /api/v1/logs`(`audit:read`)

只读拉取本社区管理日志(服务端每个社区保留最近 500 条)。

- `?limit=1..500`,默认 100,超出范围夹到 1..500;
- 不带 `since` 时按时间**倒序**(最新在前)取 `limit` 条;带 `?since=<毫秒时间戳>` 时只取 `at > since` 的条目,按时间**正序**(从旧到新)取 `limit` 条,下次用最后一条的 `at` 作为新的 `since` 即可增量归档。

```json
{ "logs": [{ "id": "<uuid>", "at": 1763900000000, "actor": "<成员 id,外部接口为 null>", "actorName": "SeAT", "actionCode": "log.ban", "action": "永久拉黑", "targetName": "007间谍", "detail": "间谍" }] }
```

### 3.12 临时访客链接:`GET /api/v1/temp-links`(`members:read`)、`POST /api/v1/temp-links`、`DELETE /api/v1/temp-links/:id`、`POST /api/v1/temp-links/purge`(`members:write`)

供 SeAT / AA / 自研站生成限时访客链接:外部人员打开链接免注册、填个昵称即进语音,**只看得到、只进得去绑定的这 1 个频道**,不占社区 500 人成员名额(每社区同时最多 200 名临时访客);链接到期、被吊销、绑定频道被删,或访客离线超过 10 分钟,临时账号即被物理删除。

- `POST /api/v1/temp-links`:请求体 `{ "roomId": "<频道 id>", "hours": 6, "label": "联合活动", "maxUses": 0, "allowTalk": true }`。`hours` 为 1–24 的整数(默认 6,不能永不过期);`maxUses` 为 0–200(0 表示不限);`label` 最长 24 字;`allowTalk` 默认 `true`,`false` 为仅收听。每社区未过期的临时链接最多 20 条(超出 `409 err.tempLinkLimit`),频道不存在 `404 err.roomMissing`,参数越界 `400 err.params`。回 `201`:

```json
{ "link": { "id": "<uuid>", "code": "x1y2z3", "roomId": "<频道 id>", "label": "联合活动", "allowTalk": true, "maxUses": 0, "uses": 0, "expiresAt": 1763921600000, "by": "SeAT", "at": 1763900000000, "online": 0 },
  "url": "https://voice.example.com/g/<前缀>#temp=x1y2z3" }
```

  `url` 在社区设了专属域名前缀时走 `/g/<前缀>`,否则为站点根地址 `/#temp=<码>`。
- `GET /api/v1/temp-links`:`{ "links": [ …同上… ] }`,只列未过期的,`online` 为此刻在线的临时访客数。
- `DELETE /api/v1/temp-links/:id`:吊销链接;带 `?purge=1` 时同时清退经它进来的临时访客。回 `{ "ok": true, "purged": 1 }`,链接不存在 `404 err.tempLinkMissing`。
- `POST /api/v1/temp-links/purge`:一键清场。请求体可空(清退本社区全部临时访客,带 `"revokeAll": true` 顺带吊销全部临时链接),或 `{ "linkId": "<链接 id>", "revoke": true }` 只清退某条链接进来的访客(`revoke` 顺带吊销它)。回 `{ "ok": true, "purged": 3, "revoked": 0 }`,并记 1 条汇总管理日志。

被清退的访客立即断开语音与实时连接,收到 `notice.tempPurged`(到期 / 吊销后的自动清理为 `notice.tempExpired`)。

### 3.13 `POST /api/v1/groups`(`members:write`)

按列表批量新建或改名横向权限组,供外部系统把自己的组一次建好再用 `sync` / `sync-batch` 分配。删组单独走 `DELETE /api/v1/groups/:id`(见 3.17,仍被频道规则引用的组不删)。

```json
{ "groups": [{ "name": "超旗组" }, { "id": "<组 id>", "name": "侦察组" }] }
```

- `groups` 为 1–100 项:不带 `id` 按名称新建,已有同名(不分大小写)的组视为已存在、跳过(幂等);带 `id` 把该组改成新名称,组的颜色、徽章、管理权重与能力原样保留。
- 名称 1–20 字(超出截断);改名撞上其他组的名称 `409 err.groupDuplicate`,`id` 不存在 `404 err.groupMissing`,超过 100 个组 `409 err.groupLimit`,名称为空 `400 err.groupName`。整批全部校验通过才写库,任一项出错都不改动。
- 有新建或改名时只记 1 条汇总管理日志(「外部接口同步权限组:新建 N 个,改名 M 个」)。返回 `200`:

```json
{ "groups": [{ "id": "<组 id>", "name": "超旗组" }, { "id": "<组 id>", "name": "侦察组" }], "created": 1, "renamed": 1 }
```

`groups` 是本社区改动后的全部权限组(同 3.1 的 `groups`)。

### 3.14 `GET /api/v1/voice-logs`(`audit:read`)

增量拉取本社区的语音进出记录(进入 / 换频道 / 离开),给考勤与语音 PAP 归档用。服务端每个社区保留最近 30 天、最多 5000 条。

- 按写入顺序**从旧到新**;`seq` 是自增游标。`?after=<seq>` 只取它之后的记录(不带时从最早一条开始),`?limit=1..500`,默认 100,超出范围夹到 1..500。
- 下次用本次最后一条的 `seq` 作为新的 `after` 即可增量拉取;返回条数少于 `limit` 说明已经拉完。

```json
{ "logs": [{ "seq": 1024, "id": "<uuid>", "userId": "<成员 id>", "userName": "[ALPHA] Xerxes", "action": "move", "roomId": "<频道 id>", "roomName": "一队作战室", "fromRoomId": "<频道 id>", "fromRoomName": "大厅", "at": 1763900000000 }] }
```

- `action`:`join` 进入语音、`move` 同社区换频道(`fromRoomId` / `fromRoomName` 为原频道,其余动作为 `null`)、`leave` 离开语音、`record_start` / `record_stop` 在该频道开启 / 停止频道录音(录音只在开启者本机,服务器只记这两条)。
- `userName` / `roomName` 是记录当时的名称;与 3.1 一样包含隐藏频道的记录,请勿原样转发给普通成员。

### 3.15 `POST /api/v1/role-names`(`members:write`)

把身份在本社区界面上的显示名改成外部系统的叫法(如把 MA 显示成小队名)。**只改显示,不改权限**。自定义名只随本社区成员登录后的快照下发(`guild.roleNames`),未登录页面、公开静态文件、其他社区与临时访客都拿不到。

```json
{ "roleNames": { "ma": "指挥官", "ca": "分队长", "member": "" } }
```

- 键为 `owner` / `vp` / `ma` / `ca` / `ca2` / `member` / `vip` / `guest`,只改传了的身份;空字符串恢复默认名。键不认识或值不是字符串 `400 err.params`。
- 名称去掉首尾空白后最多 20 字,不能含控制字符与 `` < > & " ' ` ``,否则 `400 err.roleName`。
- 生效后不能有两个身份显示成同一个名字(不分大小写);仍用默认名的身份按中英文的全称与简称一起比(如「全频道管理员」「Server Admin」「MA」),否则 `409 err.roleNameDuplicate`。整批全部校验通过才写库。
- 界面里 OW / VP / MA / CA / CA2 这类简称代号不被替换。有变化时记 1 条管理日志。返回 `200`:

```json
{ "roleNames": { "ma": "指挥官", "ca": "分队长" }, "changed": ["ma", "ca"] }
```

`roleNames` 是改动后本社区的全部自定义名,`changed` 是这次实际改了的身份。

### 3.16 `POST /api/v1/rooms/:id/access`(`members:write`)

设置频道的三条相互独立的访问规则。每条规则由「最低身份 + 权限组」组成:设了的条件都要满足,组之间满足其一即可;两项都没设表示这条规则不启用。

| 规则 | 字段 | 含义 |
| --- | --- | --- |
| 进入 | `minRole`、`allowedGroups` | 谁能进频道,与网页的「进入权限」「仅限指定权限组进入」相同(管辖该频道的管理者不受限) |
| 可见 | `seeMinRole`、`seeGroups` | 隐藏频道对谁可见。设了它就只按它判断,可以「看得见、进不去」;频道所有者始终可见,其他管理者不例外;上级频道看不到时二级频道一并看不到 |
| 看人数 | `peekMinRole`、`peekGroups` | 谁能看到频道里有几个人、是谁。覆盖社区级的「其他频道成员可见范围」,可以更严也可以更宽;频道所有者与已在频道里的人始终看得到 |

```json
{ "minRole": "ma", "seeGroups": ["<组 id>"], "peekMinRole": "vp", "peekGroups": ["<组 id>"] }
```

- 只改传了的字段。身份传 `owner` / `vp` / `ma` / `ca` / `ca2` / `member` / `vip`(不能是 `guest`),传 `""` 或 `null` 清除;组传本社区已有的组 id 数组(最多 100 个),`[]` 清除;`hidden` 为布尔值。不合法 `400 err.params`,频道不存在 `404 err.roomMissing`。
- 一致性:设了可见规则的频道自动隐藏,这时传 `hidden: false` 回 `400 err.seeNeedHidden`(网页上「隐藏此频道」也置灰保持勾选,外部规则只读显示);隐藏须有进入或可见规则,都没有时传 `hidden: true` 回 `400 err.hiddenNeedRole`,规则清空后自动取消隐藏。
- 接待频道不能设进入或可见限制,它的任一上级不能隐藏(`400 err.reception`);看人数规则可以设。
- 写库后,本频道与其下级(二级、三级)频道里已无权留下的人当场移回接待频道并收到提示,在线成员的界面实时更新。有变化时记 1 条管理日志(涉及隐藏频道的只给看得到它的人)。
- 被三条规则引用的权限组不能在网页里删除(`409 err.groupInUse`)。返回 `200`:

```json
{ "room": { "id": "<频道 id>", "name": "密室", "hidden": true, "minRole": "ma", "allowedGroups": [], "seeMinRole": null, "seeGroups": ["<组 id>"], "peekMinRole": "vp", "peekGroups": ["<组 id>"] }, "changed": true }
```

### 3.17 `DELETE /api/v1/groups/:id`(`members:write`)

删除一个身份组(权限组)。

- 组不存在 `404 err.groupMissing`;仍被任一频道的进入 / 可见 / 看人数规则引用 `409 err.groupInUse`(不强删在用组,先用 3.16 或网页把频道规则里的这个组去掉)。
- 删除时成员身上的这个组一并清掉;靠这个组的「跨频道喊话」「优先发言」能力正在说话的人、以及正在对这个组组内喊话的人当场停麦。记 1 条管理日志「外部接口删除权限组」(私密组的日志只给看得到它的人)。返回 `200 { "ok": true }`。

### 3.18 `GET /api/v1/alerts`(`alerts:write` 或 `members:read` 任一)

拉取本社区的作战通知,供外部机器人增量外推或看板展示。

- `?active=1`(或 `true`):只要进行中的(没结束、且没过开始时间后 2 小时的有效期)。
- `?since=<毫秒时间戳>`:只要发布时间 `at > since` 的,按发布时间从旧到新(增量拉取时把最后一条的 `at` 当下次的 `since`);不带 `since` 时最新在前。
- `?limit=1–100`,默认 50;参数不是数字 `400 err.params`。社区最多保留最近 50 条通知。
- 只给统计数字,不含目标与响应的成员 id。返回 `200`:

```json
{ "alerts": [{ "id": "<通知 id>", "title": "周六 20:00 集合", "note": "带好装备", "room": "<集合频道 id>", "roomName": "大厅", "startAt": 1763990000000, "level": "urgent",
  "scope": { "type": "groups", "groups": ["<组 id>"] }, "byName": "外部令牌名称", "at": 1763980000000, "closedAt": null, "counts": { "ack": 3, "omw": 1, "no": 0, "pending": 8 } }] }
```

`scope` 与发布时一致(`all` / `roles` / `rooms` / `groups`);`closedAt` 为手动结束的时间,没结束为 `null`。

## 4. 接入步骤

> **现成官方插件（Beta）**：如果使用 Alliance Auth 4/5 或 SeAT 5，可以直接安装官方插件，无需从零手写：
> - Alliance Auth 4/5：[rallyvox/aa-rallyvox](https://github.com/rallyvox/aa-rallyvox)
> - SeAT 5（`warlof/seat-connector ^3.0`）：[rallyvox/seat-connector-rallyvox](https://github.com/rallyvox/seat-connector-rallyvox)
>
> 更多集成见官网 [插件与集成](https://rallyvox.app/plugins.html?lang=zh)。以下为自行开发接入时的接口调用流程：

建议先在「EVE 集成」里把权限来源设为 **外部系统接管**,由外部系统决定马甲,本系统只刷新角色归属。

### Alliance Auth(`ServiceHook`)

1. 创建令牌,勾选 `members:read`、`members:write`、`alerts:write`;安全审计页另建一个只勾 `audit:read` 的令牌。
2. 在 AA 服务插件中实现 `ServiceHook`:
   - **激活**(玩家点「Activate」):`POST /members/sync` 建号(`provider: "eve"`、`externalId` 为主角色 ID、`role` 按 AA 状态映射、`groups` 按 AA 组映射到 `GET /meta` 的 `groups[].id`),再 `POST /members/activate` 拿链接展示给玩家。
   - **`update_groups` / `validate_user`**:按 AA 状态与组重新同步,`identities` 带上玩家全部角色;全团定时任务用 `POST /members/sync-batch` 每 100 人一批。
   - **`delete_user`**(退团、失去资格):`DELETE /members/:id`;进了黑名单的用 `DELETE /members/:id?ban=1&reason=...`,还没进过语音的黑名单角色用 `POST /bans` 预拉黑。成员 id 可用 `GET /members?provider=eve&externalId=<角色 ID>` 查到。
3. 作战通知:在 AA 的 Fleet Operations 等插件里调用 `POST /alerts`;记语音 PAP 时用 `GET /members?room=<作战频道 id>` 抓实时花名册。

### SeAT 5(`eveseat/web: ^5.0` + `warlof/seat-connector: ^3.0`;2.x 只支持 SeAT 4)

1. 创建令牌(同上)。
2. 实现一个 connector 驱动,在其 Client 中:
   - **`seat-connector:sync:sets`**:`GET /meta` 的 `groups[]` 就是可映射的「集合」,SeAT 的角色 / 军团 / 头衔一对一映射到横向权限组(超旗组、侦察组……),`rooms[]` 的 `allowedGroups` / `hidden` 可用来提示每个组对应哪些频道。
   - **用户注册**:`POST /members/sync` 后 `POST /members/activate`,把链接返回给 SeAT 前端。
   - **`seat-connector:apply:policies`**(定时任务):按 SeAT 策略算出每人的 `role` 与 `groups`,用 `POST /members/sync-batch` 每 100 人一批提交(整批只算 1 次限流,单条失败看 `results[].code` 重试或告警)。
   - **退团秒踢与黑名单**:角色离开军团或联盟时 `DELETE /members/:id`(或同步为 `guest` 保留账号);黑名单角色用 `DELETE /members/:id?ban=1` 或 `POST /bans` 预拉黑,解封用 `DELETE /bans/:id`。被拉黑的角色再被同步会得到 `403 err.banned`,不会被定时器拉回来。
   - **活跃与审计**:`GET /members` 的 `voiceSeconds` / `weekVoiceSeconds` / `active` 用于活跃统计与清理僵尸号;安全页用 `audit:read` 令牌拉 `GET /alts`(同设备多号)与 `GET /logs?since=<上次最后一条的 at>`(增量归档管理日志)。
3. 军团与联盟共用一个实例:联盟管理者可为各军团分别建令牌,便于在日志里区分来源。

### 自研站 / Neucore

按 3.3 → 3.4 → 3.5 的顺序调用即可。同步接口幂等,定时全量同步不会重复建号,也不会重复记日志。
