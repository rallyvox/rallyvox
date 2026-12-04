**[English](BOT-API.en.md)**

# 外部管理 Bot API(`/api/v1/*`)

供 Alliance Auth、SeAT、Neucore 或自研站点管理成员与发布作战通知。下文示例地址为 `https://voice.example.com`,替换成你的实例地址。

## 1. 令牌

- 在「社区设置 → 外部对接与推送 → 外部接口令牌」创建(仅 MA 及以上)。每个实例最多 10 个。
- 明文格式 `rvx_bot_<43 位>`,**只在创建时显示一次**;服务端只存 SHA-256 摘要,列表里只显示前 12 位。
- 权限范围(至少选一项):

| scope | 允许 |
| --- | --- |
| `members:read` | `GET /api/v1/meta`、`GET /api/v1/members`、`GET /api/v1/bans`、`GET /api/v1/temp-links` |
| `members:write` | `POST /api/v1/members/sync`、`POST /api/v1/members/sync-batch`、`POST /api/v1/members/activate`、`DELETE /api/v1/members/:id`、`POST /api/v1/bans`、`DELETE /api/v1/bans/:id`、`POST /api/v1/temp-links`、`DELETE /api/v1/temp-links/:id`、`POST /api/v1/temp-links/purge` |
| `alerts:write` | `POST /api/v1/alerts` |
| `ops:read` | `GET /api/v1/diagnostics`(只读运维诊断;创建令牌时默认不勾选) |
| `audit:read` | `GET /api/v1/alts`、`GET /api/v1/logs`(安全审计只读;创建令牌时默认不勾选) |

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
- 已是 `owner` / `vp` / `ma` 的成员受保护:不能被 Bot 移出(403),同步时保留原身份与管辖频道,只刷新昵称、外部身份与权限组(`groups` 以外部系统为准,显式传入时照常刷新),响应带 `protected: true`。
- 错误统一为 `{ "error": "按社区默认语言的说明", "code": "err.xxx" }`。

| HTTP | code | 含义 |
| --- | --- | --- |
| 400 | `err.params` | 参数缺失或不合法(含授予高阶身份) |
| 400 | `err.caScope` / `err.ca2Scope` | `ca` 须给顶级子频道,`ca2` 须给二级子频道 |
| 401 | `err.botToken` | 令牌缺失、无效或已吊销 |
| 403 | `err.botScope` | 令牌没有该权限范围 |
| 403 | `err.botProtectedRole` | 目标是 OW / VP / MA |
| 403 | `err.botCrossGuild` | 签发激活链接时,对方还加入了其他社区(或是站长),见 3.4 |
| 403 | `err.banned` | 同步的账号、昵称或外部身份在本社区黑名单里(防止定时同步把已拉黑的人拉回来) |
| 404 | `err.banMissing` | 黑名单条目不存在 |
| 404 | `err.memberMissing` | 成员不存在 |
| 409 | `err.eveBoundOther` | 某个外部角色已绑定到其他成员 |
| 409 | `err.memberLimit` | 成员已满 500 人 |
| 413 | `err.tooLarge` | 请求体超过上限 |
| 429 | `err.botRate` | 调用太频繁 |

作战通知的错误码与网页发布一致(`err.alertTitle`、`err.alertRoom`、`err.alertStart`、`err.alertScope`、`err.alertNobody`、`err.alertRate`)。

## 3. 接口

### 3.1 `GET /api/v1/meta`(`members:read`)

```json
{
  "guild": { "name": "Alpha 军团", "number": 12345678, "reception": "<频道 id>", "lang": "zh-CN", "timeZone": "Asia/Shanghai" },
  "rooms": [{ "id": "<id>", "num": 1001, "name": "大厅", "parent": null, "mode": "free", "minRole": null, "hidden": false, "allowedGroups": [] }],
  "groups": [{ "id": "<组 id>", "name": "超旗组" }],
  "roles": [{ "id": "ca", "name": "子频道管理员", "nameEn": "Channel Admin" }]
}
```

`rooms` 列出社区的全部频道,包括设了「对无权进入者隐藏此频道」的隐藏频道(机器人令牌由 MA 及以上创建,按服务器侧集成看待,不按身份过滤);请勿把这份清单原样转发给普通成员。

`groups` 是社区的全部横向频道权限组(在「社区设置 → 准入与邀请 → 频道权限组」里建,最多 100 个),供 SeAT `seat-connector:sync:sets` / AA 把自己的组或角色一对一映射过来;`rooms[].allowedGroups` 为限定准入的组 id(空数组为不限),`hidden` 表示对无权进入者隐藏。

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

主角色的展示信息(角色名、军团缩写)会显示在频道树、成员列表等处,如 `[ALPHA] Xerxes / 老张`。

### 3.4 `POST /api/v1/members/activate`(`members:write`)

请求 `{ "memberId": "<uuid>" }` 或 `{ "provider": "eve", "externalId": "9001" }`,返回:

```json
{ "url": "https://voice.example.com/api/auth/activate?token=<一次性令牌>", "expiresAt": 1763900900000 }
```

- 链接 **15 分钟内有效、只能用一次**;仅存在服务端内存,服务重启后作废。
- 频道所有者、总管理、全频道管理员(OW / VP / MA)不能被激活,返回 `403 err.botProtectedRole`;还加入了其他社区(或是站长)的账号也不能,返回 `403 err.botCrossGuild`(一个社区的令牌不能签发可登录其他社区的链接,请本人用自己的账号密码登录);其余成员(含已设本地密码的)都可以。
- 浏览器打开链接先看到一个**确认页**(`GET`,不消费令牌,所以聊天软件的链接预览不会把它用掉);玩家点「确认登录」后由页面提交 `POST /api/auth/activate`(表单字段 `token`,校验同源),这时才消费令牌、签发登录 Cookie 并跳到首页(同账号其他已登录页面会被顶下线)。
- 提交后:失效 / 已用过跳 `/#eve_err=state`;昵称或设备在黑名单中跳 `/#eve_err=banned`。
- 请通过私信等私密渠道发给本人,**不要发到公开频道**。

### 3.5 `DELETE /api/v1/members/:id`(`members:write`)

等同「踢出社区」:删除成员与头像,断开在线连接,对方收到被移出提示。返回 `{ "ok": true }`。OW / VP / MA 返回 403。

加 `?ban=1`(或 `true`,可带 `&reason=<最多 80 字>`)时同时拉黑:写入黑名单(账号、昵称、设备与全部外部身份),记「永久拉黑」日志,对方收到被拉黑提示;返回 `{ "ok": true, "ban": { ... } }`(格式同 3.9,不含设备)。

### 3.6 `POST /api/v1/alerts`(`alerts:write`)

```json
{ "title": "周六 20:00 集合", "note": "带好船", "room": "<集合频道 id>", "startAt": 1763990000000, "level": "urgent",
  "scope": { "type": "roles", "roles": ["member", "vip"] }, "external": true }
```

- `scope` 省略时为全员;也可 `{ "type": "roles", "roles": [...] }` 或 `{ "type": "rooms", "rooms": ["<频道 id>"] }`(发布时在这些频道及其子频道的在线成员)。
- `startAt` 省略为立即;可设 5 分钟前到 7 天后。`level` 为 `normal` 或 `urgent`。
- `external: true` 同时推送到已配置的 Discord / Telegram / Slack / 企业微信 / 钉钉 / 飞书。
- 发布者显示为令牌名称。返回 `201 { "alert": "<id>" }`。

### 3.7 `GET /api/v1/diagnostics`(`ops:read`)

只读的运行状态摘要,给监控面板和故障排查用。响应里**没有**任何密钥、令牌、成员名或 id、聊天内容、外推地址、服务器地址和目录路径。

```json
{
  "version": "0.1.0", "node": "v24.11.0", "uptimeSec": 3600,
  "memoryMb": { "rss": 64, "heapUsed": 28 },
  "counts": { "members": 120, "online": 45, "inVoice": 38, "streams": 45, "overlays": 4, "rooms": 12 },
  "sfu": { "enabled": true, "running": true, "workers": 4, "port": 3479, "restarts": 0, "lastExitCode": null, "lastExitAt": null,
    "stats": { "updatedAt": 1763990000000, "peers": 38, "inPps": 150, "outPps": 900, "udpIn": 160 } },
  "backup": { "enabled": true, "intervalHours": 24, "keep": 7, "lastAt": 1763980000000, "lastSize": 5242880, "lastError": null },
  "checks": [{ "id": "trust_proxy", "level": "warn", "detail": "PUBLIC_ORIGIN is https but TRUST_PROXY is not 1; rate limits see the proxy address" }],
  "recentErrors": [{ "at": 1763985000000, "source": "sfu", "message": "转发服务退出(SIGABRT)" }]
}
```

- `counts`:`members` 注册成员数;`online` 在线成员数;`inVoice` 在语音频道里的人数;`streams` 实时连接数;`overlays` OBS 叠加页连接数;`rooms` 频道数。
- `sfu`:`enabled` 是否配置了 `SFU_BIN`;`running` 转发服务是否就绪;`workers` / `port` 工作线程数与起始 UDP 端口;`restarts` 本次启动以来异常退出的次数;`lastExitCode` 最近一次的退出码(被信号结束时为 `null`);`stats` 是各工作线程最近一次统计(每 5 秒一帧)的合计——连接数、每秒收 / 发的音频包数、每秒收到的 UDP 包数,还没收到统计或转发服务刚退出时为 `null`。
- `backup`:定时在线备份的开关、间隔、保留份数,最近一次成功的时间与文件字节数;`lastError` 是最近一次失败的原因(成功后清空)。服务端重启后 `lastAt` 回到 `null`,直到下一次备份。
- `checks`:只列当前命中的告警,没有问题时为空数组。`id` 是稳定标识,`level` 为 `warn` 或 `error`,`detail` 是一句英文说明。

  | id | level | 含义 |
  | --- | --- | --- |
  | `sfu_public_ip` | warn | 已启用转发服务、`PUBLIC_ORIGIN` 是公网地址,但 `SFU_PUBLIC_IP` 没填或是本机地址:外网成员连不上语音 |
  | `sfu_down` | error | 配置了 `SFU_BIN`,但转发服务当前没在运行(正在重启或启动失败) |
  | `trust_proxy` | warn | `PUBLIC_ORIGIN` 是 `https://` 但没设 `TRUST_PROXY=1`:限流看到的都是反向代理的地址 |
  | `backup_failed` | warn | 最近一次定时备份失败 |
  | `turn_partial` | warn | `TURN_URLS` 与 `TURN_SECRET` 只配了一个:中继不会生效 |

- `recentErrors`:最近 30 条运行错误(只在内存里,重启清空),`source` 为 `sfu`(转发服务退出)、`backup`(备份失败)或 `timer`(其他定时任务出错);`message` 最长 160 字符,其中的文件路径已替换为 `<path>`。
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

`summary.unchanged` 是成功但没有任何实质变化(昵称、外部身份、身份、分组都没变)的条数;同一成员在批内出现多次时,`member` 按整批写库后的最终状态输出。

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
