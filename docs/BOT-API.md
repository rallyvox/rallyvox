**[English](BOT-API.en.md)**

# 外部管理 Bot API(`/api/v1/*`)

供 Alliance Auth、SeAT、Neucore 或自研站点管理成员与发布作战通知。下文示例地址为 `https://voice.example.com`,替换成你的实例地址。

## 1. 令牌

- 在「社区资料 → 外部接口令牌」创建(仅 MA 及以上)。每个实例最多 10 个。
- 明文格式 `rvx_bot_<43 位>`,**只在创建时显示一次**;服务端只存 SHA-256 摘要,列表里只显示前 12 位。
- 权限范围(至少选一项):

| scope | 允许 |
| --- | --- |
| `members:read` | `GET /api/v1/meta`、`GET /api/v1/members` |
| `members:write` | `POST /api/v1/members/sync`、`POST /api/v1/members/activate`、`DELETE /api/v1/members/:id` |
| `alerts:write` | `POST /api/v1/alerts` |
| `ops:read` | `GET /api/v1/diagnostics`(只读运维诊断;创建令牌时默认不勾选) |

各范围互相独立:只有 `ops:read` 的令牌读不了成员与频道,只有 `members:read` 的令牌读不了诊断数据。给监控面板单独建一个只勾 `ops:read` 的令牌。

- 吊销后立即失效。创建、吊销、同步、移出、发通知都会记入管理日志(不记令牌明文)。

## 2. 鉴权、限流与安全边界

```http
Authorization: Bearer rvx_bot_xxxxxxxx
Content-Type: application/json
```

- 只认 `Authorization` 头,不接受 Cookie,也不检查 `Origin`。
- 每个令牌 **60 次 / 分钟**;发布作战通知另受 3 次 / 分钟限制。
- Bot **只能授予** `ca`(子频道管理员)、`ca2`(二级子频道管理员)、`member`、`vip`、`guest`。
- 已是 `owner` / `vp` / `ma` 的成员受保护:不能被 Bot 移出(403),同步时保留原身份与管辖频道,只刷新昵称与外部身份,响应带 `protected: true`。
- 错误统一为 `{ "error": "按社区默认语言的说明", "code": "err.xxx" }`。

| HTTP | code | 含义 |
| --- | --- | --- |
| 400 | `err.params` | 参数缺失或不合法(含授予高阶身份) |
| 400 | `err.caScope` / `err.ca2Scope` | `ca` 须给顶级子频道,`ca2` 须给二级子频道 |
| 401 | `err.botToken` | 令牌缺失、无效或已吊销 |
| 403 | `err.botScope` | 令牌没有该权限范围 |
| 403 | `err.botProtectedRole` | 目标是 OW / VP / MA |
| 404 | `err.memberMissing` | 成员不存在 |
| 409 | `err.eveBoundOther` | 某个外部角色已绑定到其他成员 |
| 409 | `err.memberLimit` | 成员已满 500 人 |
| 429 | `err.botRate` | 调用太频繁 |

作战通知的错误码与网页发布一致(`err.alertTitle`、`err.alertRoom`、`err.alertStart`、`err.alertScope`、`err.alertNobody`、`err.alertRate`)。

## 3. 接口

### 3.1 `GET /api/v1/meta`(`members:read`)

```json
{
  "guild": { "name": "Alpha 军团", "number": 12345678, "reception": "<频道 id>", "lang": "zh-CN", "timeZone": "Asia/Shanghai" },
  "rooms": [{ "id": "<id>", "num": 1001, "name": "大厅", "parent": null, "mode": "free", "minRole": null }],
  "roles": [{ "id": "ca", "name": "子频道管理员", "nameEn": "Channel Admin" }]
}
```

`rooms` 列出社区的全部频道,包括设了「对无权进入者隐藏此频道」的隐藏频道(机器人令牌由 MA 及以上创建,按服务器侧集成看待,不按身份过滤);请勿把这份清单原样转发给普通成员。

`roles` 只列 Bot 可授予的 5 个身份。`ca` / `ca2` 的 `scope` 取 `rooms[].id`(`parent` 为 `null` 的是顶级子频道)。

### 3.2 `GET /api/v1/members`(`members:read`)

可选 `?provider=eve&externalId=9001` 精确查找(两个参数须同时给出,否则 400;匹配成员任一外部身份,含小号)。

```json
{ "members": [{ "id": "<uuid>", "name": "[ALPHA] Xerxes", "role": "member", "scope": null, "muted": false, "online": true, "room": "<频道 id 或 null>", "joinedAt": 1763900000000,
  "identities": [{ "provider": "eve", "id": "9001", "name": "Xerxes", "corpId": "1001", "corpName": "Alpha Corp", "corpTicker": "ALPHA", "allianceId": "5001", "allianceName": "Alpha Alliance", "allianceTicker": "AAA", "main": true, "syncedAt": 1763900000000 }] }] }
```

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
- `identities` 可选,最多 20 条,整体替换原列表;只保留第一条 `main: true`,都没有时首条为主角色。省略且为新建时自动补一条以 `externalId` 为 id 的主身份。
- 按 `(provider, externalId)` 或 `identities` 中任一角色查找成员;命中多个不同成员时返回 409。
- **新建**:返回 `201 { member, created: true }`;昵称重名时自动加 `#2…#9` 后缀。新成员没有密码,用激活链接登录。
- **更新**:返回 `200 { member, created: false, protected }`;降为 `guest` 时清说话状态,开启「游客只能进接待频道」时移回接待频道。

主角色的展示信息(角色名、军团缩写)会显示在频道树、成员列表等处,如 `[ALPHA] Xerxes / 老张`。

### 3.4 `POST /api/v1/members/activate`(`members:write`)

请求 `{ "memberId": "<uuid>" }` 或 `{ "provider": "eve", "externalId": "9001" }`,返回:

```json
{ "url": "https://voice.example.com/api/auth/activate?token=<一次性令牌>", "expiresAt": 1763900900000 }
```

- 链接 **15 分钟内有效、只能用一次**;仅存在服务端内存,服务重启后作废。
- 频道所有者、总管理、全频道管理员(OW / VP / MA)不能被激活,返回 `403 err.botProtectedRole`;其余成员(含已设本地密码的)都可以。
- 浏览器打开链接先看到一个**确认页**(`GET`,不消费令牌,所以聊天软件的链接预览不会把它用掉);玩家点「确认登录」后由页面提交 `POST /api/auth/activate`(表单字段 `token`,校验同源),这时才消费令牌、签发登录 Cookie 并跳到首页(同账号其他已登录页面会被顶下线)。
- 提交后:失效 / 已用过跳 `/#eve_err=state`;昵称或设备在黑名单中跳 `/#eve_err=banned`。
- 请通过私信等私密渠道发给本人,**不要发到公开频道**。

### 3.5 `DELETE /api/v1/members/:id`(`members:write`)

等同「踢出社区」:删除成员与头像,断开在线连接,对方收到被移出提示。返回 `{ "ok": true }`。OW / VP / MA 返回 403。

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

## 4. 接入步骤

建议先在「EVE 集成」里把权限来源设为 **外部系统接管**,由外部系统决定马甲,本系统只刷新角色归属。

### Alliance Auth(`ServiceHook`)

1. 创建令牌,勾选 `members:read`、`members:write`、`alerts:write`。
2. 在 AA 服务插件中实现 `ServiceHook`:
   - **激活**(玩家点「Activate」):`POST /members/sync` 建号(`provider: "eve"`、`externalId` 为主角色 ID、`role` 按 AA 组映射),再 `POST /members/activate` 拿链接展示给玩家。
   - **`update_groups` / `validate_user`**:按 AA 状态与组重新 `POST /members/sync`,`identities` 带上玩家全部角色。
   - **`delete_user`**(退团、失去资格):`DELETE /members/:id`。成员 id 可用 `GET /members?provider=eve&externalId=<角色 ID>` 查到。
3. 作战通知:在 AA 的 Fleet Operations 等插件里调用 `POST /alerts`。

### SeAT(`warlof/seat-connector`)

1. 创建令牌(同上)。
2. 实现一个 connector 驱动,在其 Client 中:
   - **用户注册**:`POST /members/sync` 后 `POST /members/activate`,把链接返回给 SeAT 前端。
   - **策略同步**(`seat-connector:apply:policies` 定时任务):按 SeAT 的军团职位 / 角色把 `role` 映射为 `member` / `vip` / `ca` 等后逐个 `POST /members/sync`;`GET /meta` 拿频道 id 供 `ca` / `ca2` 使用。
   - **退团秒踢**:SeAT 检测到角色离开军团或联盟时 `DELETE /members/:id`,或同步为 `guest` 保留账号。
3. 军团与联盟共用一个实例:联盟管理者可为各军团分别建令牌,便于在日志里区分来源。

### 自研站 / Neucore

按 3.3 → 3.4 → 3.5 的顺序调用即可。同步接口幂等,定时全量同步不会重复建号,也不会重复记日志。
