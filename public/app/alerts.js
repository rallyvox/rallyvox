// 作战通知:横幅、通知列表与发布表单、响应的增量更新、提醒合并与响铃、外部推送列表(在社区设置中心的「外部对接与推送」里)
import { canPublishAlerts, hasPerm, isGlobal, manages, roles } from '../model.js';
import { setHtml } from '../overlay-view.js';

export function initAlerts(ctx) {
  const {
    $, esc, tr, trh, desktop, api, voice, notify, rooms, members, roomName, icon, setText, render, bindForm, enterRoom,
  } = ctx;

  // ===== 作战通知 =====
  const alertsDialog = $('#alerts-dialog');
  const alertForm = $('#alert-form');
  const alertStatuses = ['ack', 'omw', 'no'];
  const webhookTypes = ['discord', 'telegram', 'slack', 'wecom', 'dingtalk', 'feishu'];
  // 本次打开页面期间手动关掉的横幅
  const hiddenAlerts = new Set();
  // 第一波:一条通知头一次出现在横幅上(刚收到、打开页面时就有、被催促)时先铺成一大块(.big),
  // 在眼前停留够 bigMs 后收成一条。只在窗口处于前台时计时——人切去打游戏了,回来看到的仍是大的
  const bigMs = 10_000;
  const bigShown = new Set();
  let bigLeft = 0;
  let bigTimer;
  function showBig() {
    const banner = $('#alert-banner');
    bigLeft = bigMs;
    banner.classList.add('big');
    bigTimer ??= setInterval(() => {
      if (!document.hidden && document.hasFocus()) bigLeft -= 500;
      if (bigLeft > 0 && !banner.hidden) return;
      clearInterval(bigTimer);
      bigTimer = undefined;
      banner.classList.remove('big');
    }, 500);
  }
  const serverNow = () => Date.now() + ctx.clockOffset;
  const alertActive = alert => !alert.closedAt && serverNow() < (alert.startAt || alert.at) + 2 * 3_600_000;
  const canPublishAlert = () => canPublishAlerts(ctx.state.member, ctx.state.groups);
  // 可选的集结 / 目标频道:管辖的频道;持「发布作战通知」能力(含 MA 及以上)的可选任意看得到的频道
  const wideAlerts = () => hasPerm(ctx.state.member, 'publishAlerts', ctx.state.groups);
  const alertRooms = () => rooms().filter(room => wideAlerts() || manages(ctx.state.member, room, rooms()));
  // 本社区看得到的身份组(看不到的私密组服务端已剔除)
  const alertGroups = () => ctx.state.groups || [];
  const canManageAlert = alert => alert.by === ctx.state.member?.id || isGlobal(ctx.state.member?.role);
  const awaitingMe = alert => alertActive(alert) && alert.targeted && !alert.myResponse;
  const visibleAlerts = () => (ctx.state.member && ctx.state.alerts) || [];

  function alertWhen(alert) {
    const left = alert.startAt - serverNow();
    if (left <= 0) return tr('app.alert.started');
    const minutes = Math.ceil(left / 60_000);
    return minutes < 60 ? tr('app.alert.inMinutes', { minutes }) : tr('app.alert.inHours', { hours: Math.floor(minutes / 60), minutes: minutes % 60 });
  }
  const alertTime = alert => new Intl.DateTimeFormat(ctx.lang, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(alert.startAt - ctx.clockOffset);
  const alertTag = alert => tr(alert.level === 'urgent' ? 'alert.urgentTag' : 'alert.tag');
  const nameOf = id => members().find(member => member.id === id)?.name || tr('app.member.left');
  function alertScopeText(alert) {
    if (alert.scope.type === 'all') return tr('app.alert.scopeAll');
    if (alert.scope.type === 'roles') return alert.scope.roles.map(role => ctx.roleText(role)).join(tr('app.list.separator'));
    // 按身份组:组已删除(或看不到)时显示兜底词条
    if (alert.scope.type === 'groups') return alert.scope.groups.map(id => alertGroups().find(group => group.id === id)?.name || tr('app.groups.gone')).join(tr('app.list.separator'));
    return alert.scope.rooms.map(roomName).join(tr('app.list.separator'));
  }

  // 主区顶部横幅:只显示需要我响应的最新一条
  // 紧急优先,其次最新发布
  const alertPriority = (a, b) => (b.level === 'urgent') - (a.level === 'urgent') || b.at - a.at;
  // 列表每 15 秒重绘,记住展开过的名单与「已结束」分组
  const openDetails = new Set();
  const detailsAttr = key => ` data-details="${key}"${openDetails.has(key) ? ' open' : ''}`;

  function renderAlertBanner() {
    const banner = $('#alert-banner');
    const waiting = visibleAlerts().filter(item => awaitingMe(item) && !hiddenAlerts.has(item.id)).sort(alertPriority);
    const alert = waiting[0];
    const more = waiting.length - 1;
    banner.toggleAttribute('hidden', !alert);
    banner.classList.toggle('urgent', alert?.level === 'urgent');
    if (!alert) return setHtml(banner, '');
    if (!bigShown.has(alert.id)) {
      bigShown.add(alert.id);
      showBig();
    }
    const buttons = alertStatuses.map(status => `<button class="button ${status === 'ack' ? 'primary' : ''}" type="button" data-alert-respond="${status}" data-alert="${alert.id}">${tr(`app.alert.${status}`)}</button>`).join('');
    setHtml(banner, `${icon('siren')}<div class="ab-main"><strong class="truncate" title="${esc(alert.title)}">${esc(alertTag(alert))} · ${esc(alert.title)}</strong>
    <small class="truncate">${trh('app.alert.meta', { room: roomName(alert.room), time: alertTime(alert), when: alertWhen(alert), name: alert.byName })}</small>${alert.note ? `<small class="truncate" title="${esc(alert.note)}">${esc(alert.note)}</small>` : ''}${more ? `<button class="text-button ab-more" type="button" data-alert-list>${trh('app.alert.more', { count: more })}</button>` : ''}</div>
    <div class="ab-actions">${buttons}<button class="button" type="button" data-alert-join="${alert.room}" data-alert="${alert.id}">${tr('app.alert.join')}</button></div><button class="ghost-icon ab-close" type="button" data-alert-hide="${alert.id}" title="${tr('ui.close')}" aria-label="${tr('ui.close')}"><svg aria-hidden="true"><use href="#i-win-close"/></svg></button>`);
  }

  function alertCard(alert) {
    const active = alertActive(alert);
    // 完整名单只有发布者与 MA+ 收得到;其他人只有统计数字
    const names = { ack: [], omw: [], no: [] };
    for (const [id, response] of Object.entries(alert.responses || {})) names[response.status]?.push(nameOf(id));
    const pending = (alert.targets || []).filter(id => !alert.responses[id]).map(nameOf);
    const stat = status => `<span class="stat ${status}">${tr(`app.alert.${status}`)} ${alert.counts[status]}</span>`;
    const roster = [...alertStatuses.map(status => [status, names[status]]), ['pending', pending]]
      .filter(([, names]) => names.length).map(([status, names]) => `<p><b>${tr(`app.alert.${status}`)}</b> ${esc(names.join(tr('app.list.separator')))}</p>`).join('');
    const mine = active && alert.targeted ? alertStatuses.map(status => `<button class="chip ${alert.myResponse === status ? 'primary' : ''}" type="button" data-alert-respond="${status}" data-alert="${alert.id}">${tr(`app.alert.${status}`)}</button>`).join('') : '';
    const manage = active && canManageAlert(alert) ? `<button class="chip" type="button" data-alert-action="nudge" data-alert="${alert.id}">${tr('app.alert.nudge')}</button><button class="chip danger" type="button" data-alert-action="close" data-alert="${alert.id}">${tr('app.alert.close')}</button>` : '';
    return `<article class="alert-card ${alert.level === 'urgent' ? 'urgent' : ''} ${active ? '' : 'ended'}">
    <header><strong class="truncate" title="${esc(alert.title)}">${esc(alert.title)}</strong>${alert.level === 'urgent' ? `<span class="mode-tag urgent">${tr('ui.alertUrgent')}</span>` : ''}<span class="grow"></span><small>${active ? esc(alertWhen(alert)) : tr('app.alert.ended')}</small></header>
    <p class="ac-meta">${trh('app.alert.cardMeta', { room: roomName(alert.room), time: alertTime(alert), scope: alertScopeText(alert), name: alert.byName })}</p>
    ${alert.note ? `<p class="ac-note">${esc(alert.note)}</p>` : ''}
    <div class="ac-stats">${[...alertStatuses, 'pending'].map(stat).join('')}</div>
    ${roster ? `<details class="ac-roster"${detailsAttr(`roster:${alert.id}`)}><summary>${tr('app.alert.roster')}</summary>${roster}</details>` : ''}
    ${mine || manage ? `<div class="ac-actions">${mine}<span class="grow"></span>${manage}</div>` : ''}</article>`;
  }

  function renderAlerts() {
    const list = visibleAlerts();
    const open = $('#alerts-open');
    open.toggleAttribute('hidden', !canPublishAlert() && !list.length);
    const waiting = list.filter(awaitingMe).length;
    const badge = open.querySelector('.count-badge');
    badge.toggleAttribute('hidden', !waiting);
    setText(badge, String(waiting));
    renderAlertBanner();
    syncTitle();
    renderWebhooks();
    if (!alertsDialog.open) return;
    $('#alert-new').toggleAttribute('hidden', !canPublishAlert() || !alertForm.hidden);
    // MA+ 在列表底部有一个去配置外部群推送的快捷链接
    $('#alerts-webhooks').toggleAttribute('hidden', !ctx.state.webhooks);
    const active = list.filter(alertActive).sort(alertPriority);
    const ended = list.filter(item => !alertActive(item)).sort((a, b) => b.at - a.at);
    const groups = (active.length ? `<h3 class="alert-group">${trh('app.alert.activeGroup', { count: active.length })}</h3>${active.map(alertCard).join('')}` : `<p class="empty">${tr('app.alert.noneActive')}</p>`)
      + (ended.length ? `<details class="alert-ended"${detailsAttr('ended')}><summary>${trh('app.alert.endedGroup', { count: ended.length })}</summary>${ended.map(alertCard).join('')}</details>` : '');
    setHtml($('#alert-list'), list.length ? groups : `<p class="empty">${tr('app.alert.empty')}</p>`);
  }
  // 外部推送列表(MA+):失去管理权限即清空
  function renderWebhooks() {
    const hooks = ctx.state.webhooks;
    if (!hooks) return setHtml($('#webhook-list'), '');
    const date = new Intl.DateTimeFormat(ctx.lang, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    setHtml($('#webhook-list'), hooks.length ? hooks.map(hook => {
      // 地址里带密钥,只露出主机和末尾几位,防止截图外泄
      const result = !hook.lastAt ? tr('app.webhook.never') : hook.lastError ? trh('app.webhook.failed', { error: hook.lastError, time: date.format(hook.lastAt) }) : trh('app.webhook.ok', { time: date.format(hook.lastAt) });
      return `<div class="ban-row"><div><strong>${esc(tr(`webhook.${hook.type}`))}</strong><small class="${hook.lastError ? 'error' : ''}">${esc(hook.host)}/\u2026${esc(hook.tail)} \xB7 ${result}</small></div><button class="button" type="button" data-webhook-test="${hook.id}">${tr('app.webhook.test')}</button><button class="button" type="button" data-webhook-remove="${hook.id}">${tr('app.webhook.remove')}</button></div>`;
    }).join('') : `<p class="empty">${tr('app.webhook.empty')}</p>`);
  }
  setInterval(renderAlerts, 15_000);
  // toggle 不冒泡,在捕获阶段记录展开状态
  $('#alert-list').addEventListener('toggle', event => {
    const key = event.target.dataset?.details;
    if (key) event.target.open ? openDetails.add(key) : openDetails.delete(key);
  }, true);

  // 横幅整条闪几下(新通知到达、被催促时):去掉类名再加回去,动画才会重播
  const banner = $('#alert-banner');
  function flashBanner() {
    banner.classList.remove('flash');
    void banner.offsetWidth;
    banner.classList.add('flash');
  }
  banner.addEventListener('animationend', event => { if (event.animationName === 'alert-flash') banner.classList.remove('flash'); });

  // 窗口不在前台(切去打游戏、别的标签页)时,有等我响应的通知就让标签页 / 任务栏标题在「【作战集结】标题」与原标题之间交替,回到前台即恢复
  let titleTimer;
  let titleBase = '';
  let titleFlash = '';
  // 上一次写进 document.title 的闪烁文字:闪烁期间换了提醒(更高优先级的通知、换语言)时据此认出旧文字,不把它误存成原标题
  let lastFlash = '';
  function syncTitle() {
    const alert = visibleAlerts().filter(awaitingMe).sort(alertPriority)[0];
    titleFlash = alert && (document.hidden || !document.hasFocus()) ? tr('app.alert.titleFlash', { tag: alertTag(alert), title: alert.title }) : '';
    if (titleFlash && !titleTimer) {
      titleBase = document.title;
      document.title = lastFlash = titleFlash;
      titleTimer = setInterval(() => {
        // 期间别处改了标题(换语言、改社区名):以新的为准;停在旧闪烁文字上的不算
        if (document.title !== lastFlash && document.title !== titleBase) titleBase = document.title;
        if (document.title === titleBase) document.title = lastFlash = titleFlash;
        else document.title = titleBase;
      }, 1000);
    } else if (titleFlash && titleFlash !== lastFlash) {
      // 闪烁中换了提醒文字:标题正停在旧闪烁文字上就立即换成新的,原标题不动
      if (document.title === lastFlash) document.title = lastFlash = titleFlash;
    } else if (!titleFlash && titleTimer) {
      clearInterval(titleTimer);
      titleTimer = undefined;
      lastFlash = '';
      document.title = titleBase;
    }
  }
  for (const type of ['focus', 'blur']) window.addEventListener(type, syncTitle);
  document.addEventListener('visibilitychange', syncTitle);

  // 收到提醒:提示音 + 横幅闪烁 + 系统通知(桌面端交给 Rust,浏览器用 Notification)
  // 10 秒内连续到达的提醒合并:第一条立即响,其余攒到窗口结束再响一次
  const alertBurstMs = 10_000;
  let alertBurst;
  // 别的社区的作战通知(人正在看 B,A 发了集结):那边的通知列表不在本地,照常响铃、弹系统通知,
  // 再给一条带「去看看」按钮的提示,点了切到那个社区(横幅与响应在那边照常出现)
  function receiveAwayAlert({ kind, guildId, guildName }) {
    const title = tr(kind === 'new' ? 'app.alert.otherGuild' : 'app.alert.otherGuildRemind', { guild: guildName });
    voice.playAlertSound(false);
    if (desktop) desktop.emit('desktop-alert', { title, body: guildName });
    else if ('Notification' in window && Notification.permission === 'granted') new Notification(title, { body: guildName, tag: `guild:${guildId}` });
    notify(title, { label: tr('app.alert.goGuild'), run: () => ctx.switchGuild(guildId) });
  }
  function receiveAlert({ id, kind, guildId, guildName }) {
    if (guildId && guildId !== ctx.state.guild?.id) return receiveAwayAlert({ kind, guildId, guildName });
    const alert = visibleAlerts().find(item => item.id === id);
    if (!alert) return;
    hiddenAlerts.delete(id);
    // 新到或被催促:再铺开一次
    bigShown.delete(id);
    renderAlerts();
    flashBanner();
    if (alertBurst) return alertBurst.pending.set(id, { alert, kind });
    startAlertBurst();
    ringAlerts([{ alert, kind }]);
  }
  // 有人响应:就地更新统计与本人响应;发布者与 MA+ 另带是谁、什么状态,用来更新名单
  function receiveAlertResponse({ id, counts, myResponse, member, status, at }) {
    ctx.state.alerts = ctx.state.alerts?.map(alert => (alert.id !== id ? alert : {
      ...alert, counts, ...(myResponse && { myResponse }), ...(member && alert.responses && { responses: { ...alert.responses, [member]: { status, at } } }),
    }));
    renderAlerts();
  }
  function startAlertBurst() {
    alertBurst = { pending: new Map() };
    setTimeout(() => {
      const pending = [...alertBurst.pending.values()];
      alertBurst = undefined;
      if (!pending.length) return;
      startAlertBurst();
      ringAlerts(pending);
    }, alertBurstMs);
  }
  function ringAlerts(list) {
    voice.playAlertSound(list.some(({ alert }) => alert.level === 'urgent'));
    const [{ alert, kind }] = list;
    const title = list.length > 1 ? tr('app.alert.many', { count: list.length })
      : `${kind === 'new' ? '' : `${tr(`app.alert.kind.${kind}`)} · `}${alertTag(alert)} · ${alert.title}`;
    const body = list.length > 1 ? list.map(item => item.alert.title).join(tr('app.list.separator'))
      : tr('app.alert.meta', { room: roomName(alert.room), time: alertTime(alert), when: alertWhen(alert), name: alert.byName });
    if (desktop) desktop.emit('desktop-alert', { title, body });
    else if ('Notification' in window && Notification.permission === 'granted') new Notification(title, { body, tag: list.length > 1 ? 'alerts' : alert.id });
  }

  function openAlertForm() {
    const self = ctx.state.member;
    const form = alertForm;
    form.reset();
    const manageable = alertRooms();
    form.elements.room.replaceChildren(...manageable.map(room => new Option(room.name, room.id, false, room.id === (self.room && manageable.some(item => item.id === self.room) ? self.room : manageable[0]?.id))));
    const types = wideAlerts() ? ['all', 'roles', 'rooms', ...(alertGroups().length ? ['groups'] : [])] : ['rooms'];
    form.elements.scope.replaceChildren(...types.map(type => new Option(tr(`app.alert.scope.${type}`), type)));
    const local = new Date(serverNow() - new Date().getTimezoneOffset() * 60_000);
    form.elements.startAt.value = local.toISOString().slice(0, 16);
    $('#alert-external').toggleAttribute('hidden', !isGlobal(self.role) || !ctx.state.webhooks?.length);
    renderAlertPick();
    form.hidden = false;
    ctx.trackForm(form);
    renderAlerts();
    form.elements.title.focus();
  }

  // 按身份 / 按频道 / 按身份组时列出可勾选项
  function renderAlertPick() {
    const type = alertForm.elements.scope.value;
    const pick = $('#alert-pick');
    pick.toggleAttribute('hidden', type === 'all');
    const options = type === 'roles' ? Object.keys(roles).map(role => [role, ctx.roleText(role)])
      : type === 'groups' ? alertGroups().map(group => [group.id, group.name]) : alertRooms().map(room => [room.id, room.name]);
    pick.innerHTML = `<legend>${tr(type === 'roles' ? 'app.alert.pickRoles' : type === 'groups' ? 'app.alert.pickGroups' : 'app.alert.pickRooms')}</legend>${options.map(([value, label]) => `<label class="inline"><input type="checkbox" name="pick" value="${esc(value)}"><span class="truncate">${esc(label)}</span></label>`).join('')}`;
  }

  $('#alerts-open').onclick = () => {
    alertForm.hidden = true;
    alertsDialog.showModal();
    renderAlerts();
  };
  $('#alert-new').onclick = openAlertForm;
  $('#alerts-webhooks').onclick = async () => {
    if (!await ctx.canDiscard(alertForm)) return;
    alertsDialog.close();
    ctx.openGuildSettings('integrations');
  };
  $('#alert-cancel').onclick = async () => {
    if (!await ctx.canDiscard(alertForm)) return;
    alertForm.reset();
    ctx.trackForm(alertForm);
    alertForm.hidden = true;
    renderAlerts();
  };
  alertForm.elements.scope.onchange = renderAlertPick;
  bindForm('#alert-form', async () => {
    const form = alertForm.elements;
    const type = form.scope.value;
    const picked = [...alertForm.querySelectorAll('[name="pick"]:checked')].map(input => input.value);
    const startAt = form.startAt.value ? new Date(form.startAt.value).getTime() + ctx.clockOffset : undefined;
    await api('/api/alert', {
      title: form.title.value, note: form.note.value, room: form.room.value, startAt, level: form.urgent.checked ? 'urgent' : 'normal',
      external: form.external.checked, scope: { type, ...(type === 'roles' && { roles: picked }), ...(type === 'rooms' && { rooms: picked }), ...(type === 'groups' && { groups: picked }) },
    });
    alertForm.hidden = true;
    notify(tr('app.alert.published'));
    renderAlerts();
  }, false);

  // 横幅与列表里的按钮
  document.addEventListener('click', async event => {
    const target = event.target.closest('[data-alert-list], [data-alert-respond], [data-alert-action], [data-alert-join], [data-alert-hide], [data-webhook-test], [data-webhook-remove]');
    if (!target) return;
    const { alert, alertRespond, alertAction, alertJoin, alertHide, webhookTest, webhookRemove } = target.dataset;
    try {
      if (target.matches('[data-alert-list]')) {
        $('#alerts-open').click();
      } else if (alertHide) {
        hiddenAlerts.add(alertHide);
        renderAlerts();
      } else if (alertJoin) {
        ctx.selected = alertJoin;
        render();
        // 从横幅成功加入集合频道才视为「收到」
        const joined = await enterRoom(alertJoin);
        const item = joined && alert && visibleAlerts().find(entry => entry.id === alert);
        if (item && awaitingMe(item)) api('/api/alert-respond', { alert, status: 'ack' }).catch(() => {});
      } else if (alertRespond) {
        // 借这次点击请求浏览器通知权限(必须由用户操作触发)
        if (!desktop && 'Notification' in window && Notification.permission === 'default') Notification.requestPermission();
        await api('/api/alert-respond', { alert, status: alertRespond });
      } else if (alertAction) {
        if (alertAction === 'close' && !await ctx.confirmBox(tr('app.alert.confirmClose'), { danger: true })) return;
        await api('/api/alert-action', { alert, action: alertAction });
        if (alertAction === 'nudge') notify(tr('app.alert.nudged'));
      } else if (webhookTest) {
        const { ok, error } = await api('/api/webhooks', { test: webhookTest });
        notify(ok ? tr('app.webhook.testOk') : tr('app.webhook.testFailed', { error }));
      } else if (webhookRemove) {
        await api('/api/webhooks', { remove: webhookRemove });
      }
    } catch (error) {
      notify(error.message);
    }
  });

  function fillWebhookTypes() {
    const form = $('#webhook-form');
    form.elements.type.replaceChildren(...webhookTypes.map(type => new Option(tr(`webhook.${type}`), type)));
    ctx.trackForm(form);
  }
  bindForm('#webhook-form', values => api('/api/webhooks', values), false);


  return {
    renderAlerts, receiveAlert, receiveAlertResponse, fillWebhookTypes,
  };
}
