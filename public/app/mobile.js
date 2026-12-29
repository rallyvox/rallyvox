import { storage as localStorage } from '../i18n.js';
// 手机专属界面(≤680px)的交互:底部 Tab、常驻语音条展开成语音控制台、频道行长按、软键盘避让。
// 版面全在 mobile.css;这里只管状态与事件。桌面端这些节点都不显示,下面的处理也都先判断是不是窄屏。
import { canSeeTotal } from '../model.js';
import { setHtml } from '../overlay-view.js';

export function initMobile(ctx) {
  const { $, esc, tr, avatar, nameHtml, fullName, members, rooms, api, notify } = ctx;
  const narrow = matchMedia('(max-width: 680px)');
  const isMobile = () => narrow.matches;
  const app = $('.app');
  const bar = $('.statusbar');
  const tabbar = $('#tabbar');
  const expandButton = $('#voice-expand');
  const banner = $('#alert-banner');
  const connection = $('#reconnecting');
  const bannerHome = connection.previousElementSibling;

  // ===== 底部 Tab:频道 / 聊天 / 成员(三个面板叠在同一格,只显示当前这个,各自保留滚动位置)=====
  let tab = 'channels';
  function setTab(next) {
    tab = next;
    app.dataset.tab = next;
    for (const button of tabbar.querySelectorAll('[data-tab]')) button.toggleAttribute('aria-current', button.dataset.tab === next);
    setConsole(false);
    // 切到聊天才算「看到了」:重画一次,让已读同步与「跳到最新」按当前可见状态重算
    if (next === 'chat') ctx.render();
    if (next === 'members') ctx.renderRoster();
  }
  tabbar.onclick = event => {
    const next = event.target.closest('[data-tab]')?.dataset.tab;
    if (next) setTab(next);
  };
  // 聊天页顶部的返回按钮等:带 data-tab-go 的元素点了就切 Tab
  document.addEventListener('click', event => {
    const go = event.target.closest('[data-tab-go]')?.dataset.tabGo;
    if (go) setTab(go);
    // 聊天页顶部的人数按钮:收起 / 展开频道里的头像条
    if (event.target.closest('[data-stage-toggle]')) {
      localStorage.setItem('echo-stage', app.classList.toggle('stage-off') ? 'off' : 'on');
      ctx.render();
    }
  });
  app.classList.toggle('stage-off', localStorage.getItem('echo-stage') === 'off');

  // ===== 手机浏览器提示条:微信 / QQ 内置浏览器引导去系统浏览器(关掉只隐藏这一次);iOS Safari 引导添加到主屏幕(关掉后记住,不再出现)=====
  // 主界面顶栏下与登录卡片顶部各一份、内容相同;显示规则只写在 mobile.css,桌面宽度不出现。Android App 与桌面客户端外壳里不提示
  const tips = document.querySelectorAll('.pwa-tip');
  const ua = navigator.userAgent;
  const standalone = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
  const iosSafari = /iPhone|iPad|iPod/.test(ua) && /Safari\//.test(ua) && !/CriOS|FxiOS|EdgiOS/.test(ua) && !standalone && !localStorage.getItem('rv-pwa-dismissed');
  const tipKey = window.RallyVoxMobile || window.__TAURI__ ? '' : /MicroMessenger|QQ\//i.test(ua) ? 'app.pwa.inApp' : iosSafari ? 'app.pwa.install' : '';
  for (const tip of tips) {
    tip.hidden = !tipKey;
    if (tipKey) setHtml(tip, `<svg aria-hidden="true"><use href="#i-info"/></svg><span data-i18n="${tipKey}">${esc(tr(tipKey))}</span><button class="ghost-icon" type="button" data-pwa-close data-i18n-aria-label="ui.close" aria-label="${esc(tr('ui.close'))}"><svg aria-hidden="true"><use href="#i-win-close"/></svg></button>`);
    tip.onclick = event => {
      if (!event.target.closest('[data-pwa-close]')) return;
      if (tipKey === 'app.pwa.install') localStorage.setItem('rv-pwa-dismissed', '1');
      for (const item of tips) item.hidden = true;
    };
  }

  // ===== 语音控制台:常驻语音条(状态栏)展开成底部抽屉 =====
  function setConsole(open) {
    // 跨社区浏览时 member.room 为空,语音在 state.voice 里,控制台照样能展开(挂断、设置、说话方式)
    open = Boolean(open && isMobile() && (ctx.state.member?.room || ctx.state.voice?.roomId));
    if (bar.classList.contains('expanded') === open) return;
    bar.classList.toggle('expanded', open);
    expandButton.setAttribute('aria-expanded', String(open));
    expandButton.querySelector('use').setAttribute('href', open ? '#i-down' : '#i-up');
    renderMobile();
    ctx.fillMicTime();
  }
  expandButton.onclick = () => setConsole(!bar.classList.contains('expanded'));
  // 点语音条左侧的频道信息也能展开(挂断按钮除外;跨社区时的「社区名 · 频道名」是回原社区,不展开)
  $('#voice-link').addEventListener('click', event => {
    if (isMobile() && !bar.classList.contains('expanded') && event.target.closest('.sb-room:not(.sb-home), .voice-state')) setConsole(true);
  });
  // 控制台里的麦序操作:作用于我所在的语音频道(公屏舞台上那一份作用于正在看的频道)
  $('#voice-console').onclick = async event => {
    const mode = event.target.closest('[data-mode]')?.dataset.mode;
    if (mode) {
      ctx.settings.mode = mode;
      ctx.saveSettings();
      return ctx.renderVoice();
    }
    const action = event.target.closest('[data-queue]')?.dataset.queue;
    if (!action || (action === 'clear' && !await ctx.confirmBox(tr('app.queue.confirmClear'), { danger: true }))) return;
    api('/api/queue', { room: ctx.state.member.room, action }).catch(error => notify(error.message));
  };
  $('#m-settings').onclick = () => ctx.openUserSettings();

  // ===== 遮罩:资料卡 / 菜单 / 控制台以底部抽屉出现时垫在下面(显示与否由 mobile.css 按抽屉状态决定)=====
  // 点遮罩只关最上面那一层:菜单与资料卡由主文件原有的「点外面即关」处理,它们都没开时才收起控制台
  const backdrop = $('#sheet-backdrop');
  let sheetWasOpen = false;
  backdrop.addEventListener('pointerdown', () => { sheetWasOpen = !$('#context-menu').hidden || !$('#profile-card').hidden; }, true);
  backdrop.addEventListener('click', () => { if (!sheetWasOpen) setConsole(false); });

  // ===== 长按:频道行打开频道操作抽屉,社区栏图标打开社区操作抽屉(安卓长按本身会触发右键菜单事件,iOS 不会,这里补上)=====
  function longPress(container, attribute, open) {
    let pressTimer, pressed, pressX, pressY;
    const cancelPress = () => { clearTimeout(pressTimer); pressTimer = undefined; };
    container.addEventListener('pointerdown', event => {
      const id = event.pointerType === 'touch' && event.target.closest(`[${attribute}]`)?.getAttribute(attribute);
      if (!id || !ctx.state.account) return;
      const { clientX: x, clientY: y } = event;
      cancelPress();
      [pressX, pressY] = [x, y];
      pressTimer = setTimeout(() => {
        pressTimer = undefined;
        pressed = true; // 手指抬起时那一下点击不再当作「选中」
        if ($('#context-menu').hidden) open(id, x, y);
      }, 500);
    });
    for (const type of ['pointerup', 'pointercancel', 'pointermove', 'scroll']) container.addEventListener(type, event => {
      // 与按下位置比距离(iOS 触屏上 movementX / movementY 恒为 0)
      if (type !== 'pointermove' || Math.hypot(event.clientX - pressX, event.clientY - pressY) > 10) cancelPress();
    }, { passive: true });
    container.addEventListener('click', event => {
      if (!pressed) return;
      pressed = false;
      event.stopImmediatePropagation();
      event.preventDefault();
    }, true);
  }
  longPress($('#channels'), 'data-room', (room, x, y) => ctx.state.member && ctx.openRoomMenu(room, x, y));
  longPress($('#guild-rail'), 'data-guild-id', (id, x, y) => ctx.openGuildMenu(id, x, y));

  // ===== 软键盘:可视区域变矮时,把整个界面压到键盘上方,并让出 Tab 栏与语音条的位置给输入框 =====
  const viewport = window.visualViewport;
  viewport?.addEventListener('resize', () => {
    const open = isMobile() && innerHeight - viewport.height > 120;
    app.classList.toggle('keyboard', open);
    document.documentElement.style.setProperty('--app-height', open ? `${viewport.height}px` : '');
    if (open) scrollTo(0, 0);
  });

  // ===== 宽窄切换:作战通知横幅在手机上挪到顶栏下面(任何 Tab 都看得到),桌面端放回公屏上方 =====
  function place() {
    if (isMobile()) $('.titlebar').after(connection, banner);
    else bannerHome.after(connection, banner);
    if (!isMobile()) setConsole(false);
  }
  // 舞台的成员条只在手机上画(见 renderVoice):跨过断点时重画一次
  narrow.addEventListener('change', () => {
    place();
    ctx.renderRoster();
    ctx.renderVoice();
  });
  place();
  setTab(tab);

  // 说话方式的两段式切换:按住说话(触屏上叫「点击说话」)/ 自由说话
  const coarse = matchMedia('(pointer: coarse)').matches;
  const modeSwitch = () => {
    const ptt = ctx.settings.mode !== 'vad';
    const pttLabel = coarse ? tr('app.voice.tapTalk') : tr('app.voice.pttChoice', { key: ctx.keyName(ctx.settings.keys.current) });
    return `<div class="vc-mode" role="group" aria-label="${tr('app.voice.mode')}"><button type="button" data-mode="ptt" aria-pressed="${ptt}">${esc(pttLabel)}</button><button type="button" data-mode="vad" aria-pressed="${!ptt}">${tr('app.voice.vad')}</button></div>`;
  };

  // 每次重画后同步:Tab 角标、顶栏的「我」、语音控制台里的成员与麦序
  function renderMobile() {
    const self = ctx.state.member;
    const me = $('#m-me');
    me.hidden = !self;
    $('#m-settings').hidden = !self;
    if (self) {
      me.dataset.member = self.id;
      setHtml(me, avatar({ ...self, talking: null }));
    }
    // 「频道」角标连别的社区的未读与 @ 一起算:切到聊天页时也能察觉别的社区来了新消息
    const others = (ctx.state.guilds || []).filter(item => !(self && item.id === ctx.state.guild?.id));
    const here = ctx.unreadSummary();
    const count = here.count + others.reduce((sum, item) => sum + item.unread, 0);
    const mention = here.mention || others.some(item => item.mention);
    const unread = tabbar.querySelector('[data-tab=channels] .tab-badge');
    unread.hidden = !count;
    unread.classList.toggle('mention', mention);
    ctx.setText(unread, `${mention ? '@' : ''}${count > 99 ? '99+' : count}`);
    const online = tabbar.querySelector('[data-tab=members] .tab-badge');
    // 在线人数与成员列表顶部的人数同一规则(默认 MA 及以上,社区设了人数统计可见范围时按它)
    const onlineCount = self && canSeeTotal(self, ctx.state.guild) ? members().filter(member => member.online).length : 0;
    online.hidden = !onlineCount;
    ctx.setText(online, String(onlineCount));
    const room = self?.room && rooms().find(item => item.id === self.room);
    // 跨社区浏览:语音在别的社区,这里没有那边的成员与麦序,控制台只放说话方式切换(挂断、设置在语音条上)
    const inVoice = Boolean(room || ctx.state.voice?.roomId);
    if (!inVoice) setConsole(false);
    // 控制台内容只在展开时画(收起时不占开销)
    const open = bar.classList.contains('expanded');
    const consoleBox = $('#voice-console');
    const rows = [];
    if (open && inVoice) {
      if (room) {
        const tiles = members().filter(member => member.room === room.id).map(member => {
          const muted = ctx.mutedMark(member, room);
          return {
            key: member.id,
            html: `<button type="button" class="tile" data-member="${member.id}" title="${esc(fullName(member))}"></button>`,
            children: [
              { key: 'avatar', html: avatar(member) },
              { key: 'name', html: `<span class="vc-name">${ctx.voiceStateMark(member)}${nameHtml(member, 'who truncate', true, true)}</span>` },
              ...(muted ? [{ key: 'muted', html: muted }] : []),
            ],
          };
        });
        rows.push({ key: 'grid:' + room.id, html: '<div class="vc-grid"></div>', children: tiles });
        const queue = ctx.renderQueue(room, true);
        if (queue) rows.push({ key: 'queue:' + room.id, html: queue, preserveScroll: '.queue-list' });
      }
      rows.push({ key: 'mode', html: modeSwitch() });
    }
    ctx.patchRows(consoleBox, rows);
  }

  return { isMobile, setTab, renderMobile, get mobileTab() { return tab; } };
}
