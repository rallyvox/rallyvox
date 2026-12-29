// 教程页文案:ui 是页面框架文字;sections 是正文,每篇一个对象,blocks 的块类型见 guide.js 的 block()。
// 行内写法:`代码`、**加粗**、[文字](链接),链接写 config:键名 时取 config.js 里的地址。
// 快捷键、端口、命令与按钮名均按 v0.5.0 代码核对(按钮名与产品词典 public/i18n 一致)。
export default {
  zh: {
    ui: {
      'meta.title': 'RallyVox 使用教程 — 玩家、公会管理与服主开服',
      'meta.desc': 'RallyVox 中文图文教程:网页与 Windows 客户端上手、频道树与马甲权限、指挥压音与分层喊话、一行命令开服、4 步网页向导与 sudo rallyvox 运维菜单。',
      'brand.name': 'RallyVox',
      'brand.guide': '使用教程',
      'nav.lang': 'EN',
      'nav.langTitle': 'Switch to English',
      'nav.themeLight': '切换到浅色',
      'nav.themeDark': '切换到深色',
      'nav.github': 'GitHub',
      'nav.home': '返回官网首页',
      'toc.title': '目录',
      'hero.title': 'RallyVox 使用教程',
      /* Step 4B: revise this translation for the updated English copy.
      'hero.sub': '按角色分三篇:玩家上手、公会管理与指挥、服主开服与运维,最后是常见问题。界面按钮名与 v{version} 一致。',
      */
      'hero.sub': 'Three parts by role: players, guild admins and FCs, and server hosts, plus troubleshooting. Server v{version} · Desktop v{desktop}.',
      'copy': '复制',
      'copied': '已复制',
      'copyFail': '复制失败,请手动选择',
      'zoom': '点击放大',
      'close': '关闭',
      'footer.tagline': '{license} 开源 · 数据归你所有',
      'footer.home': '官网首页',
      'footer.docs': '完整部署文档',
    },
    sections: [
      {
        id: 'player', short: '玩家上手', title: '玩家上手指南',
        lead: 'RallyVox 由各社区自托管，没有官方中心服。首次使用，先向你的公会或车队服主、指挥索取服务器链接。已经下载了客户端？首次启动时填写服主提供的服务器地址。',
        blocks: [
          { h3: '收到链接后怎么加入', id: 'player-link' },
          { ul: [
            '**临时访客链接**免注册。用浏览器打开，确认频道，填昵称并点「加入语音」，约 3 秒进入指定频道。活动后服主可一键清退，不留账号。[查看访客加入界面](assets/scene-guest.webp)',
            '**正式邀请链接**用于注册社区账号。长期参加活动时，账号会保留身份组、私密频道访问权限和聊天记录。',
          ] },

          { h3: '选网页还是 Windows 客户端', id: 'player-client' },
          { table: [
            ['', '网页版', 'Windows 客户端'],
            /* Step 4B: revise this translation for the updated English copy.
            ['安装', '免安装,打开服务器地址即用', '安装版约 2.2 MB，便携版约 2.8 MB'],
            */
            ['Install', 'Nothing to install, just open the server address', 'About {installerSize} for the installer or {portableSize} for the portable build'],
            ['按键说话', '页面在前台时生效', '游戏在前台也生效(全局热键)'],
            ['游戏内展示', '「游戏内置顶浮窗」画中画', '透明置顶悬浮窗,可鼠标穿透'],
            ['提醒', '页面内横幅', '作战通知弹系统通知并闪烁任务栏'],
            ['手机', 'App 化界面:频道 / 聊天 / 成员三个 Tab', '—'],
          ] },
          { downloads: true },
          /* Step 4B: revise this translation for the updated English copy.
          { tip: '首次运行安装包若弹出「Windows 已保护你的电脑」:点 **更多信息** → **仍要运行**。RallyVox 是开源软件,暂未购买商业代码签名证书,[安装包的构建过程](config:releasesUrl)在 GitHub 上公开可查。' },
          */
          { tip: 'Use Microsoft Store for signed Windows distribution. For standalone downloads, verify the [SHA-256 checksum](config:checksumUrl) before continuing past SmartScreen.' },
          '装好后首次打开会让你填服务器地址(如 `https://voice.example.com`),之后可在托盘菜单「更换服务器」修改。',
          /* Step 4B: revise this translation for the updated English copy.
          '**更新客户端**:安装版直接下载新版安装包覆盖安装,配置自动保留;便携版直接用新版 `.exe` 替换旧文件。',
          */
          '**Updates** come through Microsoft Store for Store builds. Standalone builds can check for updates. For a manual update, run the new installer or replace the portable executable.',
          /* Step 4B: revise this translation for the updated English copy.
          '**macOS 客户端**:打开 `.dmg`,把 RallyVox 拖进「应用程序」。开源版暂未做 Apple 公证,首次打开若提示「无法验证开发者」或「已损坏」,到「系统设置 → 隐私与安全性」点 **仍要打开**,或在终端运行 `xattr -cr /Applications/RallyVox.app`。想在游戏前台按键说话,还需在「隐私与安全性 → 输入监控」里允许 RallyVox。',
          */
          '**macOS · Experimental (Apple Silicon & Intel)**: use browser voice for zero setup. For a trusted download, open the `.dmg` and drag RallyVox into Applications. The open-source build is not notarized by Apple yet, so if the first launch says the developer cannot be verified or the app “is damaged”, go to System Settings → Privacy & Security and click **Open Anyway**, or run `xattr -cr /Applications/RallyVox.app` in Terminal. For push-to-talk while a game has focus, also allow RallyVox under Privacy & Security → Input Monitoring and Accessibility.',
          '**iPhone / iPad**:原生 App 上架需要每年 $99 的 Apple 开发者账号并通过审核,目前用 Safari 网页版,3 步装到主屏幕:',
          { ol: [
            '用 Safari 打开社区网址(在微信 / QQ 里先点右上角「…」→「在 Safari 中打开」)。',
            '点底部的 **分享** 按钮。',
            '选 **添加到主屏幕**,之后像 App 一样全屏打开。',
          ] },
          { tip: 'iOS 会限制网页锁屏后的后台声音:语音时请保持 RallyVox 在前台,并在个人设置「语音与音频」里开启 **语音期间保持屏幕常亮**。' },

          { h3: '注册与加入社区的 3 种方式', id: 'player-join' },
          { ol: [
            '**点邀请链接注册**:管理员发来的 `https://…/#invite=…` 链接会自动打开注册页并填好邀请码,设置用户名(3–20 位小写字母、数字、下划线)、昵称与密码即可。',
            '**粘贴邀请码或 8 位频道号**:已有账号时,点左侧社区栏底部的 **+**(加入或创建社区),粘贴邀请链接 / 邀请码,或输入对方社区的 8 位频道号。凭频道号加入须对方开启「允许凭频道号加入」,加入后为游客身份。',
            '**发现公开社区**:同一个弹窗下方的「发现公开社区」可按名称或 8 位频道号搜索,点 **加入** 直达;已加入的显示 **前往**。私密社区不会出现在搜索里。',
          ] },
          { img: 'guide-discover', w: 800, h: 1196, narrow: true, alt: '「加入或创建社区」弹窗:上方粘贴邀请链接或频道号,下方「发现公开社区」按名称搜索出三个社区' },

          { h3: '语音频道与麦克风调优', id: 'player-voice' },
          { ul: [
            '**双击语音频道**进入语音;底部语音条可闭麦、闭听与离开。',
            /* Step 4B: revise this translation for the updated English copy.
            '**按键说话**默认 `F7`;`F8` 定向喊话、`F9` 全员广播(仅管理员可用)。在 **个人设置 → 快捷键** 可改成任意键,支持鼠标侧键。',
            */
            '**Push to talk** defaults to `F7`. With shout permission, hold `F8` for the target saved on this device for your community or `F9` for everyone. Rebind keys under **Personal settings → Shortcuts**.',
            '**自由说话(声音触发)**:在 **个人设置 → 语音与音频** 切换发言方式,拖动「触发灵敏度」滑块,直到正常说话能触发、键盘声不触发。',
            '推荐打开 **强力降噪(RNNoise)**,压制键盘、风扇等噪声;外放时务必打开 **回声消除**。',
            '**试麦(听自己声音)**:在 **个人设置 → 语音与音频** 点 **试麦(听自己声音)**,不按发言键、不进频道也能听到降噪与麦克风音量处理后的真实效果,旁边的音量条随说话跳动;只在你本地播放,不会发给任何人,建议戴耳机试以防回声。',
            '**单独调某位队友的音量**:右键成员,菜单里的滑块可调 0–300%(只影响你自己听到的);手机上在资料卡里调。',
          ] },

          // Step 4B: translate this section.
          { h3: 'Troubleshooting voice and desktop startup', id: 'player-troubleshooting' },
          { ul: [
            '**Silent mic** — Allow microphone access, select the input in Personal settings and test the meter. Check mute and channel speaking rules.',
            '**F8 misses the squad** — Check your saved target and shout permission. Focus the browser tab or use desktop global hotkeys.',
            '**Choppy audio** — Click the voice bar status to inspect the route, RTT, jitter and loss. Retry the connection or copy diagnostics for your host.',
            '**Windows white screen** — Restart the app, repair WebView2 if needed, then select **Compatibility mode (Disable GPU)** in the tray and confirm the restart.',
          ] },
          { h3: '游戏内置顶浮窗与 OBS 叠加', id: 'player-overlay' },
          { ul: [
            '**Windows 客户端**:托盘菜单「显示/隐藏悬浮窗」打开透明置顶的悬浮窗,游戏里也能看到谁在说话;「悬浮窗:调整位置/锁定」解锁后可拖动、调大小,再点一次锁定并恢复鼠标穿透;「悬浮窗:切换全部/说话者」切换显示全部成员或只显示说话者。',
            /* Step 4B: revise this translation for the updated English copy.
            '**网页**:顶栏的「游戏内置顶浮窗」按钮会弹出画中画小窗(Chrome / Edge),适合窗口化游戏。',
            */
            '**Browser**: the “Pin in-game overlay” button under **Personal settings → In-game overlay** pops out a picture-in-picture window (Chrome / Edge), handy for windowed games.',
            '**直播叠加**:在 **个人设置 → 游戏内叠加** 点「复制 OBS 叠加链接」,在 OBS 里添加为「浏览器源」;重新生成会让旧链接失效。',
          ] },

          { h3: '多社区切换与忘记密码', id: 'player-account' },
          { ul: [
            '一个账号可以加入同一台服务器上的多个社区。左侧社区栏点图标即可切换浏览,**原来语音频道里的通话不会断**,按键说话照样对原频道生效;只有双击进入新社区的语音频道时才会切过去。',
            '服务器开启了邮箱验证时,登录页有 **忘记密码**:输入账号绑定的邮箱,收到 6 位验证码后设置新密码。没开邮箱验证的服务器,请找管理员在成员菜单里「重置密码」。',
            '**中英文一键切换**:登录页卡片右上角与主界面顶栏都有 **EN / 中文** 按钮,点一下即切换界面语言,与 **个人设置 → 外观与语言 → 界面语言** 同步。界面语言只影响你自己的这台设备;**社区设置 → 概览与资料** 里的「社区推送与系统语言」只决定外部群推送、机器人接口与新建初始频道的语言,不改变成员的界面语言。',
          ] },
          { img: 'guide-login', w: 760, h: 926, narrow: true, alt: '登录页:站点名称、用户名与密码,下方「忘记密码」与「站长找回密码」入口' },
        ],
      },
      {
        id: 'guild', short: '公会管理', title: '公会管理与分级指挥指南',
        lead: '规划频道树、发马甲,再用压音、喊话与监听把几十上百人的语音组织起来。',
        blocks: [
          { h3: '频道树与 3 种发言模式', id: 'guild-tree' },
          '频道最多两层:**子频道 → 二级子频道**。新社区自带一套可直接改名的示例:',
          { code: '大厅(接待频道,游客可发言)\n指挥室(主席模式,子频道管理员及以上可进)\n分队语音\n  ├ 一队作战室\n  └ 二队作战室', plain: true },
          { table: [
            ['模式', '谁能说话', '适合'],
            ['自由模式', '所有人', '日常闲聊、小队开黑'],
            ['主席模式', '仅该频道的管理员', '指挥室、集合讲解'],
            ['麦序模式', '管理员与排在第一位的人', '轮流发言、复盘;支持抢麦、控麦、加时、禁止抢麦、抱上麦序'],
          ] },
          '右键频道可改频道名、简介、公告、模式、进入权限与每人麦序时长。**社区设置 → 准入与邀请** 里可指定接待频道,并开启「游客只能进入接待频道」。',

          { h3: '马甲权责一览', id: 'guild-roles' },
          { table: [
            ['马甲', '管辖范围', '核心权限'],
            ['OW 频道所有者', '整个社区', '最高权限;任命 VP / MA 及以下全部马甲'],
            ['VP 总管理(最多 3 位)', '全部频道', '管理全部频道;可任命 CA / CA2 及以下'],
            ['MA 全频道管理员', '全部频道', '跨频道喊话与全员广播、生成邀请、踢出社区、拉黑'],
            ['CA 子频道管理员', '指定子频道及其二级频道', '管理本频道的人;向本子频道整支分层喊话;可任命 CA2 及以下'],
            ['CA2 二级子频道管理员', '指定二级子频道', '管理本频道的人'],
            ['会员', '—', '正常进入频道、发言、私聊'],
            ['嘉宾', '—', '友会嘉宾,权限同会员,用于区分身份'],
            ['游客', '—', '只能在接待频道发言,其他频道只能收听'],
          ] },
          '禁言、移出频道、调频道都要求身份高于对方,CA / CA2 只能管自己频道里的人。右键成员「更换身份」即可发马甲;成员栏的「身份权限说明」随时可查。',
          '**转让社区紫马(频道所有者过户)**:紫马右键目标成员 →「转让频道所有者」→ 确认后对方成为新紫马,原紫马自动降为 VP(不受 3 人上限限制),随后即可退出社区。站长也可在 **站长管理 → 全部社区** 点「移交紫马」代为过户,或给无主社区指派紫马。',

          { h3: '多队分级指挥', id: 'guild-command' },
          { ul: [
            '**指挥优先发言**:频道管理员在语音条开启优先发言后讲话,其余人自动压低约 13 dB(音量乘 0.22),指挥停下 300 毫秒后平滑恢复。每个人都能在 **个人设置 → 语音与音频** 关掉「指挥发言时自动压低他人音量」。',
            /* Step 4B: revise this translation for the updated English copy.
            '**定向喊话与分层喊话**:MA 及以上按住 `F8` 向选定频道喊话、`F9` 全员广播;对顶级子频道还可「喊话到 某频道(含子频道)」,一次穿透整支分队的全部二级频道,管辖该子频道的 CA 也能用。喊话自带优先发言。',
            */
            '**Channel and branch broadcasts** — MAs and above, plus members with delegated shout permission, can use `F8` for a channel, group or branch and `F9` for everyone. A channel admin may also address their own top-level branch. Broadcasts carry priority.',
            '**单向监听与个人旁听**(需服务器开启音频转发 SFU):频道可设置「单向监听其他频道(最多 3 个)」,例如让分队频道听得到指挥室、指挥室听不到分队;管理员也可以人在一个频道、另外「旁听此频道」(最多 2 个)。**谁在旁听,所有人都看得见**。',
            '**拖拽调频道**:管理员把成员从频道树拖到另一个频道即可调过去(须身份高于对方,且目标频道对方进得去或归你管)。',
          ] },

          { h3: '作战通知一键集结与合规治理', id: 'guild-alerts' },
          { ul: [
            '**发布作战通知**:填标题、集合频道、开始时间、说明与通知范围,可标为紧急;勾选「同时推送到外部群」会推到已配置的群。成员点通知直达集合频道,并可回应 **收到 / 在路上 / 来不了**,统计实时更新。',
            '**外部群推送**:**社区设置 → 外部对接与推送 → 配置外部群推送**,粘贴 Discord、Telegram、Slack、企业微信、钉钉或飞书的群机器人 / Webhook 地址。钉钉需在机器人安全设置里添加关键词「作战通知」。',
            '**安全与审计**(**社区设置 → 安全与审计**):私聊权限三档(允许成员互发 / 禁止游客私聊普通成员 / 仅允许联系管理员)、语音频道进出日志、按同一浏览器设备归组的「多号关联」提示。不采集 IP,也不提供任何偷看私聊或无提示窃听的功能。',
            '**防间谍**(**社区设置 → 准入与邀请**,仅频道所有者、总管理与站长可改):「人数统计可见范围」决定谁能看到频道人数与成员总数;「其他频道成员可见范围」设好后,低于该身份的人只看得到自己所在语音频道里的队友,别的频道坐着谁、谁在说话都由服务端隐藏,抓包也看不到。频道设了进入权限后,还可勾选「对无权进入者隐藏此频道」做高层私密频道:无权者在频道树里看不到它和它下面的二级频道,私密频道里的人对他们只显示为「在线」;设成仅 VP 及以上的私密频道,MA 也看不到。',
          ] },

          { h3: '社区专属网址与独立门户', id: 'guild-domain' },
          { ul: [
            '**域名前缀**:站长在 **站长管理 → 全部社区** 点「域名前缀」给社区设一个 3–24 位的前缀(小写字母、数字或连字符,如 `alpha`);站长在「全服策略」允许后,紫马也能在 **社区设置 → 概览与资料** 的「专属域名前缀」里自己改,下方实时预览并可复制专属网址。',
            '**零配置短路径**:设好前缀立刻可用 `https://你的域名/g/alpha`,打开就是本社区的登录 / 注册页(显示社区名称与标志);此后复制的邀请链接也自动换成专属网址。',
            '**泛子域名**:服主配好 `*.你的域名` 后,社区直接拥有 `https://alpha.你的域名`,各子域之间登录状态通用、免重登。',
            '**独立门户模式**:在同一处勾选后,经专属子域名打开时隐藏左侧的其他社区栏,像一整台本公会专属的语音服务器;站长在顶栏仍保留低调的盾牌入口进站长管理。',
          ] },

          { h3: 'EVE Online SSO 自动发马甲', id: 'guild-eve' },
          { ol: [
            '在 CCP 开发者后台(developers.eveonline.com)新建应用,回调地址填 **社区设置 → 游戏集成 → EVE Online** 页面上显示的「回调地址」(可一键复制)。',
            '把应用的 **Client ID** 与 **Client Secret** 填回该页面,勾选「启用 EVE Online 登录」。',
            '选择 **军团模式** 或 **联盟模式**,按名称或 ID「解析」并添加军团 / 联盟与对应马甲;再设定陌生人处理(拒绝加入 / 设为游客)和「退团后」处置(降为游客 / 移出),可勾选「保护管理员马甲」与「同步昵称为 [军团缩写] 主角色名」。',
            '点「立即全员同步」,或让成员在登录页「使用 EVE Online 登录」、在个人设置里「添加其他 EVE 角色」自助绑定。已在用 SeAT / Alliance Auth 的,权限来源选「外部系统接管」,通过外部接口令牌对接。',
          ] },
        ],
      },
      {
        id: 'host', short: '服主开服', title: '服主开服与运维指南',
        lead: '先把域名解析到 Linux 服务器，确认网络能拉取镜像。预装 Docker 和 Compose v2，或允许安装脚本安装 Docker。',
        blocks: [
          { h3: '第一次组织多队活动', id: 'host-event' },
          { ol: [
            '按下方说明[运行一行开服命令](#host-install)，完成网页向导并创建社区。',
            '打开 **社区设置 → 准入与邀请 → 临时访客链接**，选择各队的语音频道，勾选「允许说话」，生成链接发给对应的临时队友。',
            '请第一位队友在浏览器打开链接，[填昵称加入语音](assets/scene-guest.webp)，无需注册。允许麦克风权限后试麦，互相确认能听到。',
            '让各队分频道交流。指挥选好目标后按住 **F8** 定向喊话，或按住 **F9** 全员广播，其他人音量会自动降低。[查看分队与广播状态](assets/scene-command.webp)',
            '活动结束后回到[临时访客链接管理区](assets/scene-cleanup.webp)，点 **一键清退全部临时访客** 并确认。清退不会吊销链接，如需阻止再次加入，请同时吊销仍有效的链接。',
          ] },

          { h3: '服务器准备与安全组端口', id: 'host-prepare' },
          '最低 **2 核 2G** 的 Linux VPS(amd64 或 arm64)。云服务器的**安全组**和系统防火墙两处都要放行:',
          { table: [
            ['用途', '端口', '说明'],
            ['网页与接口', 'TCP 80 / 443', '选 Caddy 自动 HTTPS 时;自有反代则是你的 HTTPS 端口(如 8443)'],
            ['音频转发 SFU', 'UDP 3479–3486', '开启音频转发时必须放行'],
            ['本机 TURN 中继(可选)', 'UDP / TCP 3478、UDP 49160–50160', '跨国、校园网、严格防火墙兜底'],
          ] },
          '国内未备案的服务器不能用 80 / 443:安装时选「仅监听本机 127.0.0.1 端口」(默认 `7419`),再用自有 Nginx / 宝塔 / `:8443` 反代过去。关键配置:',
          { code: 'location / {\n    proxy_pass http://127.0.0.1:7419;\n    proxy_http_version 1.1;\n    proxy_set_header Host $host;\n    proxy_set_header X-Real-IP $remote_addr;\n    proxy_buffering off;\n    proxy_read_timeout 1h;\n}' },
          { tip: '`proxy_buffering off` 不能省:实时推送靠长连接,开着缓冲会让消息和在线状态迟迟不到。' },

          { h3: '一行命令部署', id: 'host-install' },
          { code: 'curl -fsSL https://rallyvox.app/install.sh | sudo sh', prompt: true },
          { ol: [
            '选接入方式:**1) 自动 HTTPS**(Caddy 占用 80/443 自动申请证书)或 **2) 仅监听本机端口**(交给你的反代)。',
            '填域名(须已解析到本机,如 `voice.example.com`;仅本机端口模式可带端口,如 `voice.example.com:8443`)。',
            /* Step 4B: revise this translation for the updated English copy.
            '是否开启音频转发 SFU:**超过 10 人推荐开启**;是否同时部署本机 TURN 中继(默认不装)。',
            */
            'Enable the audio forwarding SFU (**required above 12 concurrent voice users**) and decide whether to run a local TURN relay too (off by default).',
          ] },
          '脚本会预检端口占用与防火墙,生成 48 位随机的物理恢复码 `OWNER_CODE`(保存在 `/opt/rallyvox/.env`),拉起服务后打印一条**一次性网页初始化链接**。',

          { h3: '4 步网页初始化向导', id: 'host-setup' },
          { ol: [
            '**环境体检**:打开终端打印的 `https://你的域名/?setup=…` 链接,检查 HTTPS、音频转发、数据与备份;点 **测试语音 UDP 连通性**,看到「UDP 语音通道已打通」说明安全组放行正确(不需要麦克风权限)。',
            '**站长账号**:用户名、昵称、密码,邮箱可选。站长管理整台服务器,不必担任任何社区的最高管理员。',
            '**站点与社区**:可选的站点名称;选「同时创建我的首个社区」(社区名、组织称呼、主题色、是否允许公开搜索加入),或「暂不建社区,仅当服务器站长」。',
            '**发信与完成**:可顺手配置 SMTP 发信,也可「跳过发信,立即开服」。完成页给出 **7 天有效的成员邀请链接** 与 **专属 8 位频道号**,初始化链接随即作废。',
          ] },
          { img: 'guide-setup-step1', w: 1120, h: 1142, alt: '首次开服向导第 1 步:HTTPS、语音转发与数据备份三项体检,「测试语音 UDP 连通性」显示已打通' },
          { img: 'guide-setup-done', w: 1120, h: 972, alt: '向导完成页:成员邀请链接、专属 8 位频道号与「进入我的语音服务器」按钮' },
          '没点链接、直接打开域名时,第 1 步可粘贴终端里的密钥或 `.env` 中的 `OWNER_CODE`。',

          { h3: '站长管理:4 分区热配置控制台', id: 'host-admin' },
          '社区栏底部「+」上方的盾牌按钮打开 **站长管理**(只有站长看得到;一个社区都没加入时,零社区页也有「打开站长管理」)。保存即生效,**不用改 `.env`、不用重启**,语音里的人不会被踢下线:',
          { table: [
            ['分区', '能做什么'],
            ['概览与运维', '社区数、注册账号、在线与语音人数;音频转发状态与「测试语音 UDP 连通性」;「立即备份」与「下载快照」;最近运行异常'],
            ['网络与发信', 'SMTP 发信(中文界面有 QQ 邮箱 / 163 邮箱 / Resend 快捷填入,英文界面为 Gmail / Zoho Mail / Resend;QQ、163 的密码填授权码)与「发送测试邮件」;语音中继 TURN 地址、共享密钥与「强制所有语音走中继」'],
            ['全服策略', '站点名称、泛子域名根域名、是否允许社区紫马自定义域名前缀、是否允许普通用户创建社区、每人最多创建数、注册是否须验证邮箱'],
            ['全部社区', '列出本服所有社区与专属网址,可前往、「移交紫马」(给无主社区指派或代为过户)、设置「域名前缀」或解散'],
          ] },
          { img: 'guide-admin-overview', w: 1680, h: 1240, alt: '站长管理「概览与运维」:统计、Rust SFU 运行状态与 UDP 连通性实测、在线备份与下载快照' },
          { img: 'guide-admin-infra', w: 1680, h: 1240, alt: '站长管理「网络与发信」:SMTP 发信快捷填入与表单、语音中继 TURN 配置' },
          { tip: '面板里保存的发信与中继配置优先于 `.env`;点「恢复环境变量」即回落到 `.env` 里的值。' },

          // Step 4B: translate this section.
          { h3: 'Voice capacity and storage', id: 'host-capacity' },
          'Enable the Rust SFU above 12 voice users. Below 50 users the target is 40 kbps at 20 ms. At 50–149 it is 32 kbps at 20 ms. At 150+ it is 24 kbps at 40 ms. Commanders retain at least 32 kbps. Set `SFU_EGRESS_MBPS` to budget aggregate outbound traffic.',
          'Check disk space, image quotas and low-disk warnings before an event. Use `sudo rallyvox restore` for a WAL-safe restore so stale SQLite write-ahead logs cannot replay over the restored snapshot.',
          { h3: '宿主机 sudo rallyvox 管理菜单', id: 'host-cli' },
          '在服务器上输入 `sudo rallyvox` 打开 11 项数字菜单,也可以直接带子命令:',
          { table: [
            ['子命令', '菜单项', '作用'],
            ['`status`', '1', '运行状态与语音体检(容器、端口监听、防火墙、最近备份)'],
            ['`logs`', '2', '实时日志,Ctrl+C 返回'],
            ['`update`', '3', '先热备 `pre-upgrade-*.db`,再升级到最新正式版'],
            ['`backup`', '4', '不停服在线备份,拷到 `<安装目录>/backups/`'],
            ['`restore`', '5', '从历史快照恢复,覆盖前先另存当前库'],
            ['`domain`', '6', '换域名、切换接入方式、更新公网 IP、启用 / 关闭泛子域名自动 HTTPS'],
            ['`turn`', '7', '开关本机 TURN 中继、查看地址与密钥'],
            ['`code`', '8', '查看或重置物理恢复码'],
            ['`restart`', '9', '重启服务'],
            ['`clean`', '10', '只清理本产品没在用的旧镜像'],
            ['`uninstall`', '11', '卸载(默认保留数据卷与备份)'],
          ] },
          '老服务器没有这个命令时,可以手动装上:',
          { code: 'curl -fsSL https://rallyvox.app/rallyvox.sh -o /usr/local/bin/rallyvox && chmod 755 /usr/local/bin/rallyvox', prompt: true },

          { h3: '泛子域名 *.你的域名 两步配置', id: 'host-domain' },
          { tip: '**国内未备案走 `:8443`、或用自有 Nginx 不想折腾泛证书的服主,优先直接用 `/g/前缀`**:社区设了前缀就有 `https://你的域名/g/前缀` 短路径,0 证书、设好即生效,**站长管理 → 全服策略** 的根域名留空即可。' },
          '想让每个社区拥有 `https://前缀.你的域名`:',
          { ol: [
            'DNS 添加泛解析:`*.你的域名` → 服务器 IP(主域名本身的解析保持不变)。',
            '运行 `sudo rallyvox domain` 选 **4** 启用 Caddy 泛子域名自动 HTTPS,填根域名即可。证书按需签发,签发前先问服务端内置的 `/internal/tls-ask`:只放行真实存在的社区前缀,随机子域一律拒绝,不会刷爆 Let\'s Encrypt 证书限额。',
          ] },
          '**自有 Nginx + Cloudflare DNS**:用 Certbot 的 DNS 验证一次签好 `你的域名` 与 `*.你的域名` 泛证书(不需要开放 80/443),3 步(把 `example.com` 换成你的根域名):',
          { code: '# 1. 安装 Certbot 与 Cloudflare DNS 插件,写入 API 令牌(令牌权限:区域 → DNS → 编辑)\nsudo apt install -y certbot python3-certbot-dns-cloudflare\nsudo mkdir -p /etc/letsencrypt && echo \'dns_cloudflare_api_token = 你的令牌\' | sudo tee /etc/letsencrypt/cloudflare.ini >/dev/null && sudo chmod 600 /etc/letsencrypt/cloudflare.ini\n# 2. 签发主域名与泛证书(DNS 验证,不占用 80/443)\nsudo certbot certonly --dns-cloudflare --dns-cloudflare-credentials /etc/letsencrypt/cloudflare.ini -d example.com -d \'*.example.com\'\n# 3. 续期钩子:Certbot 自带定时续期,续期成功后自动重载 Nginx\nprintf \'%s\\n\' \'#!/bin/sh\' \'systemctl reload nginx\' | sudo tee /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh >/dev/null && sudo chmod 755 /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh' },
          '签好后把 Nginx 的 `server_name` 改成 `example.com *.example.com`、证书指向 `/etc/letsencrypt/live/example.com/`,再到 **站长管理 → 全服策略** 填根域名。`sudo rallyvox domain` 选 **4** 会打印带本机端口的完整 Nginx 片段。',
          { tip: '**主域名本身是根域名的子域时**(如主站 `us.example.com`、泛子域名 `*.example.com`):内置 Caddy 由 `sudo rallyvox domain` 选 **4** 自动处理;用外部共享 Caddy 的,请删除原先单独的 `us.example.com` 站点块,统一交给 `*.example.com` 承接,否则两个站点块并存时 TLS 握手会报 `tlsv1 alert internal error`。' },
          { tip: '配好一次后,各社区的前缀、独立门户都在网页面板里热生效;也可在 **站长管理 → 全服策略** 填「泛子域名根域名」。' },

          { h3: '独立 TURN 中继节点(跨国 / 校园网加速)', id: 'host-turn' },
          '在另一台线路好的机器(如香港、日本、新加坡)上运行:',
          { code: 'curl -fsSL https://rallyvox.app/install-turn.sh | sudo sh', prompt: true },
          '脚本优先用 Docker 跑 coturn,没有 Docker 或拉不动镜像时自动改用系统包(apt / dnf)+ systemd。结束时打印两行配置:',
          { code: '  TURN 地址:turn:<中继机公网 IP>:3478\n  共享密钥:<48 位随机密钥>', plain: true },
          '把它们填进主服 **站长管理 → 网络与发信 → 语音中继(TURN)** 并保存,即刻生效。中继机安全组放行 UDP / TCP 3478 与 UDP 49160–50160。',
        ],
      },
      {
        id: 'faq', short: '常见问题', title: '常见问题排查',
        lead: '',
        blocks: [
          { h3: '网页能打开、能发文字,但进语音频道听不到声音或连不上?', id: 'faq-voice' },
          { ol: [
            '在 **站长管理 → 概览与运维** 点「测试语音 UDP 连通性」。不通时,先查云安全组是否放行 **UDP 3479–3486**,再查系统防火墙(`sudo rallyvox status` 会列出)。',
            '音频转发的公网 IP 必须是服务器的**公网 IP**(云服务器网卡上通常只有内网 IP):`sudo rallyvox domain` 里选「更新公网 IP」,或核对 `.env` 的 `SFU_PUBLIC_IP`。',
            '个别网络(跨国、校园网、公司防火墙)封 UDP 时,部署 TURN 中继并在面板里填好;必要时开启「强制所有语音走中继」。',
          ] },
          { h3: '频道内闭麦后，为什么系统状态栏还显示麦克风正在使用？', id: 'faq-mic-indicator' },
          '系统图标表示麦克风仍被占用。频道内的**软闭麦**会立即停止发送你的语音帧，但保留采集轨道。这样重新开麦或按键说话时，重新打开设备的等待时间为 0 ms，避免因设备启动慢而漏掉第一个字。**离开语音频道**会立即释放麦克风。如果只在本地试麦，结束试麦就会立即释放。你可以在[开源代码](config:repo)的 `public/voice.js` 中核对。',
          { h3: '开着代理或游戏加速器(TUN 全局模式)时语音延迟高或连不上?', id: 'faq-proxy' },
          '代理 / 加速器的 TUN 全局模式会把语音也绕一圈。请在代理软件里把 **你的语音服务器 IP 与 TURN 中继 IP 设为直连**(规则模式,或加入绕过列表),再重新进入语音频道。',
          { h3: '忘记站长密码怎么办?', id: 'faq-owner' },
          '在服务器上用 `sudo rallyvox code` 查看物理恢复码(或直接看安装目录 `.env` 里的 `OWNER_CODE`),然后在登录页点 **站长找回密码**,填恢复码与新密码即可。这条路不依赖邮箱验证或 SMTP,发信坏了也能找回。',
          { h3: '老版本(v0.3 / v0.4)怎么升级到 v{version}?', id: 'faq-upgrade' },
          '装过管理命令的,运行 `sudo rallyvox update`(会先自动热备);否则在 compose 目录执行:',
          { code: 'docker compose pull && docker compose up -d', prompt: true },
          '老数据库自动兼容,不会出现首次开服向导;原来的会长 / 站长账号照常登录。',
        ],
      },
    ],
  },
  en: {
    ui: {
      'meta.title': 'RallyVox User Guide — players, guild admins and server hosts',
      'meta.desc': 'Illustrated RallyVox guide: getting started in the browser or the Windows app, channel trees and roles, FC ducking and broadcasts, one-line install, the 4-step web setup and the sudo rallyvox menu.',
      'brand.name': 'RallyVox',
      'brand.guide': 'User guide',
      'nav.lang': '中文',
      'nav.langTitle': '切换到中文',
      'nav.themeLight': 'Switch to light theme',
      'nav.themeDark': 'Switch to dark theme',
      'nav.github': 'GitHub',
      'nav.home': 'Back to the home page',
      'toc.title': 'Contents',
      'hero.title': 'RallyVox user guide',
      'hero.sub': 'Three parts by role: players, guild admins and FCs, and server hosts, plus troubleshooting. Server v{version} · Desktop v{desktop}.',
      'copy': 'Copy',
      'copied': 'Copied',
      'copyFail': 'Copy failed, select it manually',
      'zoom': 'Click to enlarge',
      'close': 'Close',
      'footer.tagline': '{license} open source · your data stays yours',
      'footer.home': 'Home',
      'footer.docs': 'Full deployment guide',
    },
    sections: [
      {
        id: 'player', short: 'Players', title: 'Getting started as a player',
        lead: 'Each community hosts its own server. There is no central RallyVox server. Ask your guild host or team leader for the server link. If you already downloaded the app, enter the address they give you on first launch.',
        blocks: [
          { h3: 'Joining from a link', id: 'player-link' },
          { ul: [
            '**Temporary guest link** — open it in your browser, check the channel, enter a nickname and click “Join voice”. You can join the assigned channel in about 3 seconds without signing up. The host can remove all guests in one click after the event. No account remains. [See the guest form](assets/scene-guest.webp)',
            '**Member invite** — register a community account to keep your roles, private channel access and chat history between events.',
          ] },

          { h3: 'Browser or Windows app?', id: 'player-client' },
          { table: [
            ['', 'Browser', 'Windows app'],
            ['Install', 'Nothing to install, just open the server address', 'About {installerSize} for the installer or {portableSize} for the portable build'],
            ['Push to talk', 'Works while the page has focus', 'Works while the game has focus (global hotkey)'],
            ['In-game display', '“Pin in-game overlay” picture-in-picture', 'Transparent always-on-top overlay with click-through'],
            ['Notifications', 'In-page banner', 'Battle alerts show a system notification and flash the taskbar'],
            ['Phone', 'App-like layout with Channels / Chat / Members tabs', '—'],
          ] },
          { downloads: true },
          { tip: 'Use Microsoft Store for signed Windows distribution. For standalone downloads, verify the [SHA-256 checksum](config:checksumUrl) before continuing past SmartScreen.' },
          'On first launch the app asks for your server address (for example `https://voice.example.com`). You can change it later with “Change Server” in the tray menu.',
          '**Updates** come through Microsoft Store for Store builds. Standalone builds can check for updates. For a manual update, run the new installer or replace the portable executable.',
          '**macOS · Experimental (Apple Silicon & Intel)**: use browser voice for zero setup. For a trusted download, open the `.dmg` and drag RallyVox into Applications. The open-source build is not notarized by Apple yet, so if the first launch says the developer cannot be verified or the app “is damaged”, go to System Settings → Privacy & Security and click **Open Anyway**, or run `xattr -cr /Applications/RallyVox.app` in Terminal. For push-to-talk while a game has focus, also allow RallyVox under Privacy & Security → Input Monitoring and Accessibility.',
          '**iPhone / iPad**: a native App Store app needs a $99/year Apple Developer account plus review, so for now use the Safari web app and add it to your Home Screen in three steps:',
          { ol: [
            'Open your community address in Safari (in WeChat / QQ, first tap “…” at the top right → “Open in Safari”).',
            'Tap the **Share** button at the bottom.',
            'Choose **Add to Home Screen**; it then opens full screen like an app.',
          ] },
          { tip: 'iOS limits background audio for web pages once the screen locks: keep RallyVox in front during voice and turn on **Keep the screen on during voice** under Settings → Voice & audio.' },

          { h3: 'Three ways to join a community', id: 'player-join' },
          { ol: [
            '**Sign up from an invite link**: an `https://…/#invite=…` link from an admin opens the sign-up form with the invite code filled in. Pick a username (3–20 lowercase letters, digits or underscores), a nickname and a password.',
            '**Paste an invite or an 8-digit channel ID**: if you already have an account, click **+** (Join or create a community) at the bottom of the community rail and paste the invite link or code, or type the community’s 8-digit channel ID. Joining by ID only works if that community allows it, and you join as a guest.',
            '**Discover public communities**: further down in the same dialog, search by name or 8-digit channel ID and click **Join**. Communities you are already in show **Open**. Private communities never appear in search.',
          ] },
          { img: 'guide-discover', w: 800, h: 1196, narrow: true, alt: 'The “Join or create a community” dialog: an invite link or channel ID field on top, and “Discover public communities” listing three search results below' },

          { h3: 'Voice channels and mic setup', id: 'player-voice' },
          { ul: [
            '**Double-click a voice channel** to join it. The voice bar at the bottom mutes, deafens and leaves.',
            '**Push to talk** defaults to `F7`. With shout permission, hold `F8` for the target saved on this device for your community or `F9` for everyone. Rebind keys under **Personal settings → Shortcuts**.',
            '**Voice activity**: switch the voice mode under **Personal settings → Voice & audio** and drag “Voice sensitivity” until your normal speech triggers it and your keyboard does not.',
            'Turn on **RNNoise** to filter out keyboard and fan noise, and always turn on **Echo cancellation** when you use speakers.',
            '**Test microphone**: under **Personal settings → Voice & audio**, click **Test microphone** to hear yourself after noise suppression and mic volume, without pressing a key or joining a channel; the level bar beside it moves as you speak. It plays only on your device and is never sent to anyone. Use headphones to avoid echo.',
            '**Per-person volume**: right-click someone and use the slider in the menu, from 0 to 300% (only affects what you hear). On a phone it is in their profile card.',
          ] },

          { h3: 'Troubleshooting voice and desktop startup', id: 'player-troubleshooting' },
          { ul: [
            '**Silent mic** — Allow microphone access, select the input in Personal settings and test the meter. Check mute and channel speaking rules.',
            '**F8 misses the squad** — Check your saved target and shout permission. Focus the browser tab or use desktop global hotkeys.',
            '**Choppy audio** — Click the voice bar status to inspect the route, RTT, jitter and loss. Retry the connection or copy diagnostics for your host.',
            '**Windows white screen** — Restart the app, repair WebView2 if needed, then select **Compatibility mode (Disable GPU)** in the tray and confirm the restart.',
          ] },
          { h3: 'In-game overlay and OBS', id: 'player-overlay' },
          { ul: [
            '**Windows app**: “Show/Hide Overlay” in the tray menu opens a transparent always-on-top overlay so you can see who is talking in game. “Overlay: Move / Lock” unlocks it for dragging and resizing; click again to lock it and restore click-through. “Overlay: All / Speakers” switches between everyone and speakers only.',
            '**Browser**: the “Pin in-game overlay” button under **Personal settings → In-game overlay** pops out a picture-in-picture window (Chrome / Edge), handy for windowed games.',
            '**Streaming**: under **Personal settings → In-game overlay**, click “Copy OBS overlay link” and add it to OBS as a Browser source. Generating a new link disables the old one.',
          ] },

          { h3: 'Switching communities and lost passwords', id: 'player-account' },
          { ul: [
            'One account can join several communities on the same server. Click an icon in the community rail to browse another one; **your current voice call keeps going** and push to talk still reaches your channel. You only switch calls when you double-click a voice channel in the other community.',
            'If the server has email verification on, the sign-in page shows **Forgot password**: enter the email on your account, then set a new password with the 6-digit code you receive. Without email verification, ask an admin to use “Reset password” from your member menu.',
            '**One-click language switch**: the language button at the top right of the sign-in card and in the top bar (labelled **EN** in the Chinese interface) switches the display language instantly, in sync with **Personal settings → Appearance → Display language**. The display language only affects your own device. “Community webhook & notice language” under **Community settings → Overview** only sets the language for webhooks, bot API errors and initial channels; it does not change members’ display language.',
          ] },
          { img: 'guide-login', w: 760, h: 926, narrow: true, alt: 'The sign-in page: site name, username and password, with “Forgot password” and “Server admin password recovery” links below' },
        ],
      },
      {
        id: 'guild', short: 'Guilds', title: 'Running a guild and coordinating squads',
        lead: 'Lay out the channel tree, hand out roles, then use ducking, broadcasts and listening to keep a big op organized.',
        blocks: [
          { h3: 'Channel tree and three speaking modes', id: 'guild-tree' },
          'Channels go two levels deep: **channel → subchannel**. A new English community starts with a sample tree you can rename:',
          { code: 'Lobby (welcome channel, guests can talk)\nCommand Room (Admins Only, channel admins and up)\nSquad Voice\n  ├ Squad A\n  └ Squad B', plain: true },
          { table: [
            ['Mode', 'Who can talk', 'Good for'],
            ['Free Talk', 'Everyone', 'Hanging out, small squads'],
            ['Admins Only', 'Admins of that channel', 'Command rooms, briefings'],
            ['Mic Queue', 'Admins and the first person in the queue', 'Taking turns and debriefs; join, pause, add time, close or add people to the queue'],
          ] },
          'Right-click a channel and choose “Edit channel” to change its name, description, announcement, mode, entry role and queue time. Under **Community settings → Access & invites** you can pick the welcome channel and turn on “Guests can only enter the welcome channel”.',

          { h3: 'Roles at a glance', id: 'guild-roles' },
          { table: [
            ['Role', 'Scope', 'Key permissions'],
            ['OW · Channel Owner', 'The whole community', 'Full access; appoints VPs, MAs and every other role'],
            ['VP · Head Admin (up to 3)', 'All channels', 'Manages all channels; appoints CA / CA2 and below'],
            ['MA · Server Admin role', 'All channels', 'Broadcasts across channels and to everyone, creates invites, removes and bans members'],
            ['CA · Channel Admin', 'One channel and its subchannels', 'Manages people there, broadcasts to that whole branch, appoints CA2 and below'],
            ['CA2 · Subchannel Admin', 'One subchannel', 'Manages people there'],
            ['Member', '—', 'Joins channels, talks and sends direct messages'],
            ['VIP', '—', 'Guest from an allied group; same rights as a member'],
            ['Guest', '—', 'Talks only in the welcome channel and listens elsewhere'],
          ] },
          'Muting, kicking from a channel and moving people all require a higher role than theirs; CA and CA2 only manage people in their own channels. Right-click a member and choose “Change role” to assign one; “Role permissions” in the member list is always there for reference.',
          '**Transferring ownership**: the owner right-clicks a member and chooses “Transfer ownership”. After confirming, that member becomes the new owner and the previous owner becomes a VP (not limited by the 3-VP cap) and can then leave the community. The server admin can also click “Transfer” under **Server admin → All communities** to hand over a community or assign an owner to one that has none.',

          { h3: 'Coordinating multiple squads', id: 'guild-command' },
          { ul: [
            '**Priority speaker**: a channel admin turns on “Priority speaker” in the voice bar, and while they talk everyone else is lowered by about 13 dB (volume × 0.22), easing back 300 ms after they stop. Anyone can turn off “Lower others while a commander speaks” under **Personal settings → Voice & audio**.',
            '**Channel and branch broadcasts** — MAs and above, plus members with delegated shout permission, can use `F8` for a channel, group or branch and `F9` for everyone. A channel admin may also address their own top-level branch. Broadcasts carry priority.',
            '**One-way listening and monitoring** (needs the audio forwarding SFU on the server): set a channel to “Listen to other channels (up to 3)”, so a squad hears the command room but not the other way around. Admins can also stay in one channel and “Monitor this channel” for up to two others. **Everyone can see who is monitoring.**',
            '**Drag to move**: admins drag a member onto another channel in the tree to move them (you need a higher role, and the target must be a channel they can enter or one you manage).',
          ] },

          { h3: 'Battle alerts and community safety', id: 'guild-alerts' },
          { ul: [
            '**Publish a battle alert** with a title, rally channel, start time, details and who to notify, optionally marked urgent. Tick “Also push to external groups” to send it to your linked group chats. Members tap the alert to land in the rally channel and reply **Got it / On my way / Can\'t make it**, tallied live.',
            '**External push**: under **Community settings → Integrations → Set up external push**, paste a group bot or webhook URL from Discord, Telegram, Slack, WeCom, DingTalk or Feishu. DingTalk bots need the security keyword shown in the product’s hint.',
            '**Safety & audit** (**Community settings → Safety & audit**): three direct-message levels (members can message each other / guests cannot message regular members / only messages to or from admins), a voice join-and-leave log, and “Linked accounts” grouped by browser device. No IP addresses are collected, and there is no way to read other people’s DMs or listen in without a visible marker.',
            '**Anti-spy** (**Community settings → Access & invites**, editable by the owner, VPs and the server admin only): “Who can see member counts” controls channel counts and the member total; with “Who can see members in other channels”, members below the chosen role only see teammates in their own voice channel, and the server hides who sits or talks in other channels, even from network inspection. A channel with a join restriction can also be set to “Hide this channel from members who cannot join” for a private staff room: those members do not see it or its sub-channels in the tree, and people inside only show as online. A room limited to VP and above stays hidden from MAs too.',
          ] },

          { h3: 'Custom community URLs and standalone portals', id: 'guild-domain' },
          { ul: [
            '**Domain prefix**: the server admin clicks “Domain prefix” under **Server admin → All communities** to give a community a 3–24 character prefix (lowercase letters, digits or hyphens, such as `alpha`). Once the server admin allows it under “Server policy”, owners can change it themselves under “Custom domain prefix” in **Community settings → Overview**, with a live preview of the URL and a copy button.',
            '**Zero-config short path**: as soon as a prefix is set, `https://your-domain/g/alpha` opens that community’s sign-in / sign-up page with its name and logo, and copied invite links switch to the custom URL automatically.',
            '**Wildcard subdomains**: once the host sets up `*.your-domain`, the community gets `https://alpha.your-domain` directly, and sign-ins carry over between subdomains.',
            '**Standalone portal mode**: tick it in the same place to hide the community rail when the custom subdomain is opened, so it feels like a voice server of your own. The server admin still gets a small shield button in the top bar to open Server admin.',
          ] },

          { h3: 'EVE Online SSO role sync', id: 'guild-eve' },
          { ol: [
            'Create an application on the CCP developer portal (developers.eveonline.com) and use the “Callback URL” shown under **Community settings → Games → EVE Online** (one-click copy).',
            'Paste the application’s **Client ID** and **Client Secret** back into that page and tick “Enable EVE Online sign-in”.',
            'Choose **Corporation** or **Alliance**, “Look up” each corporation or alliance by name or ID and add it with a role. Then decide what happens to strangers (Deny / Join as guest) and “After leaving” (Demote to guest / Remove), and optionally keep admin roles and set nicknames to “[TICKER] main character”.',
            'Click “Sync everyone now”, or let members link themselves with “Sign in with EVE Online” on the sign-in page and “Add another EVE character” in their settings. If SeAT or Alliance Auth already manages roles, set the role source to “External system” and connect it with an API token.',
          ] },
        ],
      },
      {
        id: 'host', short: 'Hosting', title: 'Hosting and running a server',
        lead: 'Point a domain at your Linux server and check that it can pull images. Install Docker with Compose v2 or let the script install Docker.',
        blocks: [
          { h3: 'Your first multi-squad event', id: 'host-event' },
          { ol: [
            'Run the [one-line install](#host-install) below and create a community in the web setup wizard.',
            'Open **Community settings → Access & invites → Temporary guest links**. Choose a voice channel for each squad, enable “Allow speaking” and send each group its link.',
            'Ask the first guest to open the link in a browser and [join with a nickname](assets/scene-guest.webp). No signup needed. Allow microphone access and check that you can hear each other.',
            'Keep squads in separate channels. Hold **F8** to address the selected channel or **F9** to broadcast to everyone. Other voices get quieter automatically. [See squad and broadcast indicators](assets/scene-command.webp)',
            'After the event, return to [Temporary guest links](assets/scene-cleanup.webp), click **Remove all temporary guests** and confirm. Revoke any active links separately to prevent reentry.',
          ] },

          { h3: 'Server requirements and firewall ports', id: 'host-prepare' },
          'Use a Linux VPS with at least **2 cores and 2 GB RAM** (amd64 or arm64). Open these in both your cloud **security group** and the system firewall:',
          { table: [
            ['Purpose', 'Ports', 'Notes'],
            ['Web and API', 'TCP 80 / 443', 'With Caddy automatic HTTPS; with your own proxy, your HTTPS port (for example 8443)'],
            ['Audio forwarding SFU', 'UDP 3479–3486', 'Required when the SFU is on'],
            ['Local TURN relay (optional)', 'UDP / TCP 3478, UDP 49160–50160', 'Fallback for cross-border, campus and strict firewalls'],
          ] },
          'If you cannot use 80 / 443 (for example an existing web server, or a provider that blocks them), choose “Local port on 127.0.0.1 only” during install (default `7419`) and point your own Nginx, hosting panel or `:8443` proxy at it. The key settings:',
          { code: 'location / {\n    proxy_pass http://127.0.0.1:7419;\n    proxy_http_version 1.1;\n    proxy_set_header Host $host;\n    proxy_set_header X-Real-IP $remote_addr;\n    proxy_buffering off;\n    proxy_read_timeout 1h;\n}' },
          { tip: 'Do not drop `proxy_buffering off`: live updates use a long-lived connection, and buffering delays messages and presence.' },

          { h3: 'One-line install', id: 'host-install' },
          { code: 'curl -fsSL https://rallyvox.app/install.sh | sudo sh', prompt: true },
          { ol: [
            'Pick how people reach the server: **1) Automatic HTTPS** (Caddy takes 80/443 and gets a certificate) or **2) Local port only** (behind your own proxy).',
            'Enter the domain, already pointing at this server (for example `voice.example.com`; local-port mode may include a port such as `voice.example.com:8443`).',
            'Enable the audio forwarding SFU (**required above 12 concurrent voice users**) and decide whether to run a local TURN relay too (off by default).',
          ] },
          'The script checks ports and the firewall, generates a 48-character recovery code `OWNER_CODE` (saved in `/opt/rallyvox/.env`), starts the server and prints a **one-time web setup link**.',

          { h3: 'The 4-step web setup', id: 'host-setup' },
          { ol: [
            '**Health check**: open the `https://your-domain/?setup=…` link from the terminal to check HTTPS, audio forwarding and backups. Click **Test voice UDP connectivity**; “Voice UDP path is open” means your security group is right (no microphone permission needed).',
            '**Admin**: username, nickname and password, email optional. The admin runs the whole server and does not have to own any community.',
            '**Community**: an optional site name, then either “Also create my first community” (name, what members call the group, color, public search) or “No community yet, admin only”.',
            '**Email**: set up SMTP now, or “Skip email and launch”. The last page shows a **member invite link valid for 7 days** and **your 8-digit channel ID**, and the setup link stops working.',
          ] },
          { img: 'guide-setup-step1', w: 1120, h: 1142, alt: 'Setup step 1: HTTPS, voice forwarding and data checks, with “Test voice UDP connectivity” showing the path is open' },
          { img: 'guide-setup-done', w: 1120, h: 972, alt: 'The setup finish page: member invite link, 8-digit channel ID and the “Enter my voice server” button' },
          'If you open the bare domain without the link, paste the key from the terminal or `OWNER_CODE` from `.env` in step 1.',

          { h3: 'Server admin: a live config console in four sections', id: 'host-admin' },
          'The shield button above **+** at the bottom of the community rail opens **Server admin** (only the admin sees it; with no communities joined, the empty page has “Open server admin”). Changes apply when you save, **with no `.env` edits and no restart**, so nobody gets dropped from voice:',
          { table: [
            ['Section', 'What it does'],
            ['Overview & ops', 'Communities, accounts, online and in-voice counts; audio forwarding status and “Test voice UDP connectivity”; “Back up now” and “Download snapshot”; recent runtime errors'],
            ['Network & mail', 'SMTP (quick fill for Gmail / Zoho Mail / Resend in the English UI, QQ Mail / 163 Mail / Resend in Chinese) and “Send test email”; TURN relay URLs, shared secret and “Force all voice through the relay”'],
            ['Server policy', 'Site name, the wildcard root domain, whether owners can set a custom domain prefix, whether regular users can create communities and how many each, and whether sign-ups must verify email'],
            ['All communities', 'Every community on the server with its custom URL, with open, “Transfer” (assign an owner or hand over ownership), “Domain prefix” or delete'],
          ] },
          { img: 'guide-admin-overview', w: 1680, h: 1240, alt: 'Server admin “Overview & ops”: counts, Rust SFU status with a passing UDP test, online backup and snapshot download' },
          { img: 'guide-admin-infra', w: 1680, h: 1240, alt: 'Server admin “Network & mail”: SMTP quick fill and form, and the TURN relay settings' },
          { tip: 'Mail and relay settings saved in the panel take priority over `.env`; “Use environment variables” falls back to the values in `.env`.' },

          { h3: 'Voice capacity and storage', id: 'host-capacity' },
          'Enable the Rust SFU above 12 voice users. Below 50 users the target is 40 kbps at 20 ms. At 50–149 it is 32 kbps at 20 ms. At 150+ it is 24 kbps at 40 ms. Commanders retain at least 32 kbps. Set `SFU_EGRESS_MBPS` to budget aggregate outbound traffic.',
          'Check disk space, image quotas and low-disk warnings before an event. Use `sudo rallyvox restore` for a WAL-safe restore so stale SQLite write-ahead logs cannot replay over the restored snapshot.',
          { h3: 'The sudo rallyvox host menu', id: 'host-cli' },
          'Run `sudo rallyvox` on the server for an 11-item numbered menu, or pass a subcommand directly:',
          { table: [
            ['Subcommand', 'Menu', 'What it does'],
            ['`status`', '1', 'Status and voice health check (containers, listening ports, firewall, recent backups)'],
            ['`logs`', '2', 'Live logs; Ctrl+C to return'],
            ['`update`', '3', 'Hot backup to `pre-upgrade-*.db`, then upgrade to the latest release'],
            ['`backup`', '4', 'Online backup with no downtime, copied to `<install dir>/backups/`'],
            ['`restore`', '5', 'Restore a snapshot; the current database is saved first'],
            ['`domain`', '6', 'Change the domain, switch the access mode, update the public IP, or turn wildcard-subdomain HTTPS on / off'],
            ['`turn`', '7', 'Turn the local TURN relay on or off, show its URL and secret'],
            ['`code`', '8', 'Show or reset the recovery code'],
            ['`restart`', '9', 'Restart the server'],
            ['`clean`', '10', 'Remove old RallyVox images that are not in use'],
            ['`uninstall`', '11', 'Uninstall (keeps the data volume and backups by default)'],
          ] },
          'Older servers without the command can install it by hand:',
          { code: 'curl -fsSL https://rallyvox.app/rallyvox.sh -o /usr/local/bin/rallyvox && chmod 755 /usr/local/bin/rallyvox', prompt: true },

          { h3: 'Wildcard subdomains *.your-domain in two steps', id: 'host-domain' },
          { tip: '**On a :8443 server without an ICP filing in mainland China, or behind your own Nginx without a wildcard certificate, just use `/g/prefix`**: once a community has a prefix it gets `https://your-domain/g/prefix`, with no certificate and no waiting. Leave the root domain empty under **Server admin → Server policy**.' },
          'To give every community `https://prefix.your-domain`:',
          { ol: [
            'Add a wildcard DNS record `*.your-domain` → your server IP (keep the record for the domain itself).',
            'Run `sudo rallyvox domain` and choose **4** to turn on Caddy wildcard-subdomain HTTPS, then enter the root domain. Certificates are issued on demand, and Caddy first asks the built-in `/internal/tls-ask`: only real community prefixes are allowed and random subdomains are refused, so you never hit the Let\'s Encrypt rate limits.',
          ] },
          '**Your own Nginx with Cloudflare DNS**: the Certbot DNS challenge issues `your-domain` and `*.your-domain` in one go (ports 80/443 are not needed). Three steps (replace `example.com` with your root domain):',
          { code: '# 1. Install Certbot and the Cloudflare DNS plugin, then save an API token (permission: Zone → DNS → Edit)\nsudo apt install -y certbot python3-certbot-dns-cloudflare\nsudo mkdir -p /etc/letsencrypt && echo \'dns_cloudflare_api_token = YOUR_API_TOKEN\' | sudo tee /etc/letsencrypt/cloudflare.ini >/dev/null && sudo chmod 600 /etc/letsencrypt/cloudflare.ini\n# 2. Issue the main and wildcard certificate (DNS challenge, no 80/443 needed)\nsudo certbot certonly --dns-cloudflare --dns-cloudflare-credentials /etc/letsencrypt/cloudflare.ini -d example.com -d \'*.example.com\'\n# 3. Renewal hook: Certbot renews on its own timer and reloads Nginx after each renewal\nprintf \'%s\\n\' \'#!/bin/sh\' \'systemctl reload nginx\' | sudo tee /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh >/dev/null && sudo chmod 755 /etc/letsencrypt/renewal-hooks/deploy/reload-nginx.sh' },
          'Then set the Nginx `server_name` to `example.com *.example.com`, point the certificate to `/etc/letsencrypt/live/example.com/`, and enter the root domain under **Server admin → Server policy**. `sudo rallyvox domain` → **4** prints a complete Nginx block with your local port.',
          { tip: '**When your main domain is itself a subdomain of the root** (for example the site is `us.example.com` and the wildcard is `*.example.com`): the built-in Caddy handles it when you choose **4** in `sudo rallyvox domain`; with a shared external Caddy, delete the separate `us.example.com` site block and let `*.example.com` serve it, otherwise the two blocks conflict and the TLS handshake fails with `tlsv1 alert internal error`.' },
          { tip: 'After the one-time setup, prefixes and standalone portals take effect live from the web panel; you can also enter the wildcard root domain under **Server admin → Server policy**.' },

          { h3: 'A standalone TURN relay for cross-border and campus networks', id: 'host-turn' },
          'On a second machine with a good route (Hong Kong, Japan or Singapore, for example), run:',
          { code: 'curl -fsSL https://rallyvox.app/install-turn.sh | sudo sh', prompt: true },
          'It runs coturn in Docker when it can, and falls back to the system package (apt / dnf) with systemd when Docker is missing or cannot pull. At the end it prints two lines:',
          { code: '  TURN URL:   turn:<relay public IP>:3478\n  Secret:     <48-character random secret>', plain: true },
          'Enter them under **Server admin → Network & mail → Voice relay (TURN)** on your main server and save; they apply right away. Open UDP / TCP 3478 and UDP 49160–50160 on the relay.',
        ],
      },
      {
        id: 'faq', short: 'FAQ', title: 'Troubleshooting',
        lead: '',
        blocks: [
          { h3: 'The site loads and chat works, but voice is silent or never connects', id: 'faq-voice' },
          { ol: [
            'In **Server admin → Overview & ops**, click “Test voice UDP connectivity”. If it fails, check that the cloud security group allows **UDP 3479–3486**, then the system firewall (`sudo rallyvox status` lists it).',
            'The audio forwarding address must be the server’s **public IP** (cloud servers usually only see a private IP on the network card): use “update the public IP” in `sudo rallyvox domain`, or check `SFU_PUBLIC_IP` in `.env`.',
            'Some networks (cross-border, campus, corporate firewalls) block UDP. Deploy a TURN relay and enter it in the panel; turn on “Force all voice through the relay” if needed.',
          ] },
          { h3: 'Why does my OS still show the microphone indicator while muted in a channel?', id: 'faq-mic-indicator' },
          'The indicator means the microphone is still in use. **Soft mute** immediately stops sending your voice frames but keeps the capture track open. When you unmute or use push-to-talk, you spend 0 ms reopening the device, so startup delays cannot cut off your first syllable. **Leave the voice channel** to release the microphone immediately. If only the local mic test is using it, ending the test releases it immediately. You can verify this in `public/voice.js` in the [source repository](config:repo).',
          { h3: 'Voice lags or fails while a proxy or game booster runs in TUN mode', id: 'faq-proxy' },
          'TUN or global mode routes voice through the proxy too. In your proxy app, **send your voice server IP and TURN relay IP direct** (rule mode or a bypass list), then rejoin the voice channel.',
          { h3: 'I forgot the server admin password', id: 'faq-owner' },
          'On the server, run `sudo rallyvox code` to show the recovery code (or read `OWNER_CODE` in `.env` in the install directory). Then click **Server admin password recovery** on the sign-in page and enter the code with a new password. This never depends on email verification or SMTP.',
          { h3: 'How do I upgrade from v0.3 / v0.4 to v{version}?', id: 'faq-upgrade' },
          'If the host menu is installed, run `sudo rallyvox update` (it backs up first). Otherwise, in your compose directory:',
          { code: 'docker compose pull && docker compose up -d', prompt: true },
          'Existing databases are upgraded automatically and never see the first-time setup; existing owner and admin accounts sign in as before.',
        ],
      },
    ],
  },
};
