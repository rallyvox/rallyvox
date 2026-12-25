// 独立弹窗:资料卡与编辑资料、社区设置中心(资料与主色、准入与邀请、黑名单与管理日志)、频道新建 / 设置 / 分享、身份更换、重置密码、个人设置中心(语音与按键绑定、外观)、站长管理
import { canBanMembers, canManageInvites, canManageRoom, canViewAudit, channelLink, groupPermissions, hasPerm } from '../model.js';
import { canPlaceRoom, maxRoomDepth, roomAncestors, roomDepth, scopeFits, sortRooms, underHidden } from '../model.js';
import { assignable, canAssignGroup, canEnter, canManageGroups, canSetListenFrom, hasPeekRule, hasSeeRule, isGlobal, manages, modes, rank, roles, ruleGroups, visibilityRoles, canUseNameColor, hoursToNext, nameColors } from '../model.js';
import { t, termFor } from '../i18n.js';
import { gameName, overlayDefaults, setHtml } from '../overlay-view.js';

const drafts = new WeakMap();

export function trackForm(form, extra = () => null) {
  const snapshot = () => JSON.stringify([
    ...Array.from(form.querySelectorAll('input, textarea, select'), field => [
      field.name, field.type, field.multiple && field.selectedOptions
        ? Array.from(field.selectedOptions, option => option.value) : field.value,
      field.type === 'checkbox' || field.type === 'radio' ? field.checked : null,
    ]),
    extra(),
  ]);
  const initial = snapshot();
  drafts.set(form, { extra, dirty: () => initial !== snapshot() });
}

export const isDirty = form => drafts.get(form)?.dirty() ?? false;

export function finishSave(form, close) {
  const dialog = form.closest('dialog');
  const siblingsDirty = close && dialog && Array.from(dialog.querySelectorAll('form')).some(other => other !== form && isDirty(other));
  if (siblingsDirty) {
    for (const field of form.querySelectorAll('input[type=password]')) field.value = '';
  } else form.reset();
  if (drafts.has(form)) trackForm(form, drafts.get(form).extra);
  if (close && !siblingsDirty) dialog?.close();
}

function refill(form, saved, populate) {
  if (form !== saved && isDirty(form)) return;
  populate(form.elements);
  trackForm(form);
}

export function guardDialog(dialog, confirmDiscard) {
  const forms = () => Array.from(dialog.querySelectorAll('form'));
  let pending;
  async function dismiss(event) {
    event.preventDefault();
    if (pending) return;
    const changed = forms().filter(isDirty);
    if (changed.length) {
      const request = new AbortController();
      pending = request;
      try {
        if (!await confirmDiscard(request.signal) || request.signal.aborted || !dialog.open) return;
        for (const form of changed) form.reset();
      } finally {
        if (pending === request) pending = null;
      }
    }
    dialog.close();
  }
  dialog.addEventListener('cancel', event => {
    if (event.target !== dialog) return;
    dismiss(event);
  });
  dialog.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented || !dialog.open) return;
    const focused = dialog.ownerDocument?.activeElement?.closest('dialog[open]');
    if ((focused && focused !== dialog) || (event.target !== dialog && event.target.closest('dialog') !== dialog)) return;
    if (forms().some(form => drafts.has(form))) dismiss(event);
  });
  for (const button of dialog.querySelectorAll('.close')) button.onclick = dismiss;
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    pending?.abort();
    pending = null;
    for (const form of forms()) drafts.delete(form);
  });
}

export function initDialogs(ctx) {
  const {
    $, esc, tr, trh, defaultKeys, settings, desktop, saveSettings, keyName, requestKeys, api, voice, notify, hideNotice, rooms, members, roomName, roleTag,
      avatar, fullName, nameHtml, levelHtml, activeDot, icon, qualityBadge, talkLabel, setText, setTip, renderVoice, render, renderPip, renderDm,
      openDm, stopTalk, copyText, logout, bindForm, menuItems, openMenu, hideTooltip,
  } = ctx;

  // 一句话里夹着的昵称:过长时单独截断,完整昵称放悬停提示
  const nameClip = name => `<span class="name-clip truncate" title="${esc(name)}">${esc(name)}</span>`;

  // 黑名单管理(MA 及以上)
  function renderBans() {
    $('#bans-open').toggleAttribute('hidden', !ctx.state.bans);
    setTip($('#bans-open'), `${tr('app.bans.name')}${ctx.state.bans?.length ? ` ${ctx.state.bans.length}` : ''}`);
    if (!$('#guild-dialog').open) return;
    if (!ctx.state.bans) {
      setHtml($('#ban-list'), '');
      return;
    }
    const date = new Intl.DateTimeFormat(ctx.lang, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    setHtml($('#ban-list'), ctx.state.bans.length ? ctx.state.bans.map(ban => `<div class="ban-row"><div><strong class="truncate" title="${esc(ban.name)}">${esc(ban.name)}</strong><small>${trh('app.bans.row', { date: date.format(ban.at) }).replace('{actor}', () => nameClip(ban.by))}${ban.reason ? ` \xB7 ${esc(ban.reason)}` : ''}</small></div><button class="button" type="button" data-unban="${ban.id}">${tr('app.bans.unban')}</button></div>`).join('') : `<p class="empty">${tr('app.bans.empty')}</p>`);
  }
  $('#bans-open').onclick = () => openGuildSettings('moderation', 'bans');
  $('#ban-list').onclick = event => {
    const id = event.target.closest('[data-unban]')?.dataset.unban;
    if (id) api('/api/unban', { ban: id }).catch(error => notify(error.message));
  };

  // 管理日志(MA 及以上)
  function formatModLog(log) {
    const action = log.actionCode ? t(ctx.lang, log.actionCode, ctx.withRoleNames(log.actionParams)) : log.action;
    const detail = log.details ? log.details.map(entry => t(ctx.lang, entry.code, ctx.withRoleNames(entry.params))).join(tr('app.list.separator')) : log.detail;
    return { action, detail };
  }
  function renderLogs() {
    $('#logs-open').toggleAttribute('hidden', !ctx.state.logs);
    if (!$('#guild-dialog').open) return;
    if (!ctx.state.logs) {
      setHtml($('#log-list'), '');
      return;
    }
    const date = new Intl.DateTimeFormat(ctx.lang, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    setHtml($('#log-list'), ctx.state.logs.length ? [...ctx.state.logs].reverse().map(log => {
      const { action, detail } = formatModLog(log);
      return `<div class="ban-row"><div><strong>${nameClip(log.actorName)} ${esc(action)}${log.targetName ? ` ${nameClip(log.targetName)}` : ''}</strong><small>${date.format(log.at)}${detail ? ` · ${esc(detail)}` : ''}</small></div></div>`;
    }).join('') : `<p class="empty">${tr('app.logs.empty')}</p>`);
  }
  $('#logs-open').onclick = () => openGuildSettings('moderation', 'logs');

  // ===== 语音进出日志、同设备多号关联(MA 及以上):切到子页或改筛选时才拉取,不走实时推送;降级、换社区、关闭设置中心时立即清空 =====
  // 每次重新拉取或清空都让 auditRun 加一,之前还在路上的结果作废
  let auditRun = 0;
  let voiceLogs = [];
  function clearAudit() {
    auditRun++;
    voiceLogs = [];
    setHtml($('#voice-log-list'), '');
    $('#voice-log-more').hidden = true;
    setHtml($('#alt-list'), '');
  }
  async function auditFetch(path, run) {
    try {
      const result = await api(path);
      return run === auditRun ? result : null;
    } catch (error) {
      if (run === auditRun) notify(error.message);
      return null;
    }
  }
  // 筛选:全部成员 + 本社区成员、全部频道 + 本社区频道;重填时保留已选的
  function fillVoiceFilter() {
    const { member, room } = $('#voice-log-filter').elements;
    const [memberId, roomId] = [member.value, room.value];
    member.replaceChildren(new Option(tr('ui.allMembers'), ''), ...[...members()].sort((a, b) => a.name.localeCompare(b.name, ctx.lang)).map(item => new Option(item.name, item.id, false, item.id === memberId)));
    room.replaceChildren(new Option(tr('ui.allChannels'), ''), ...rooms().map(item => new Option(item.parent ? `${roomName(item.parent)} / ${item.name}` : item.name, item.id, false, item.id === roomId)));
  }
  // more=true:接着上一页最后一条往下翻
  async function loadVoiceLogs(more = false) {
    const { member, room } = Object.fromEntries(new FormData($('#voice-log-filter')));
    const last = more && voiceLogs.at(-1);
    const query = new URLSearchParams({ ...(member && { member }), ...(room && { room }), ...(last && { before: `${last.at}:${last.id}` }) });
    const run = more ? auditRun : ++auditRun;
    const result = await auditFetch(`/api/audit/voice?${query}`, run);
    if (!result) return;
    voiceLogs = more ? [...voiceLogs, ...result.items] : result.items;
    const date = new Intl.DateTimeFormat(ctx.lang, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    setHtml($('#voice-log-list'), voiceLogs.length ? voiceLogs.map(item => `<div class="ban-row"><div><strong>${nameClip(item.userName)} \xB7 ${trh(`app.voiceLog.${item.action}`, { room: item.roomName })}</strong><small>${date.format(item.at)}${item.action === 'move' ? ` \xB7 ${trh('app.voiceLog.from', { from: item.fromRoomName, room: item.roomName })}` : ''}</small></div></div>`).join('') : `<p class="empty">${tr('app.voiceLog.empty')}</p>`);
    $('#voice-log-more').hidden = !result.more;
  }
  $('#voice-log-filter').onsubmit = event => {
    event.preventDefault();
    loadVoiceLogs();
  };
  $('#voice-log-filter').onchange = () => loadVoiceLogs();
  $('#voice-log-more').onclick = () => loadVoiceLogs(true);
  // 每组一张卡片:头像、昵称、身份、在线与入群时间;点成员关掉设置中心、打开其资料卡(由下面资料卡的全局点击处理)
  async function loadAlts() {
    const result = await auditFetch('/api/audit/alts', ++auditRun);
    if (!result) return;
    setHtml($('#alt-list'), result.groups.length ? result.groups.map(group => `<div class="game-card alt-card"><small>${trh('app.alts.group', { count: group.members.length })}</small>${group.members.map(item => {
      const member = { ...members().find(entry => entry.id === item.id), ...item, talking: null };
      const status = tr(item.online ? 'app.status.online' : 'app.status.offline') + (item.joinedAt ? trh('app.profile.joined', { date: ctx.joinedDate.format(item.joinedAt) }) : '');
      return `<button class="member-row ${item.online ? '' : 'offline'}" type="button" data-member="${esc(item.id)}">${avatar(member)}<span class="member-name"><strong class="truncate" title="${esc(item.name)}">${nameHtml(member, 'truncate', false, true)}</strong><small class="truncate">${status}</small></span>${roleTag(item.role, true)}</button>`;
    }).join('')}</div>`).join('') : `<p class="empty">${tr('app.alts.empty')}</p>`);
  }
  $('#alt-list').onclick = event => {
    if (event.target.closest('[data-member]')) $('#guild-dialog').close();
  };
  $('#guild-dialog').addEventListener('close', clearAudit);


  // ===== 公会资料、频道号、分享 =====
  let roomImageData = null;
  let logoData = null;
  function renderGuild() {
    const guild = ctx.state.guild || {};
    setText($('#guild-number'), guild.number ? tr('app.guild.number', { number: guild.number }) : '');
    $('#guild-number').toggleAttribute('hidden', !guild.number);
    const logo = guild.logo ? `<img src="/files/${esc(guild.logo)}" alt="">` : '<i></i><i></i><i></i><i></i>';
    setHtml($('#guild-logo'), logo);
    setHtml($('.auth-brand .logo'), logo);
    // 侧栏顶部的社区卡片(参照 KOOK):头图、标志、名称、频道号。没上传头图时用主色画的默认头图(样式里的 .gc-default);
    // 卡片在,顶栏就不再重复社区的标志与名称(.has-card)
    const card = $('#guild-card');
    const ready = Boolean(guild.name);
    $('.app').classList.toggle('has-card', ready);
    card.hidden = !ready;
    setHtml(card, ready ? `${guild.banner ? `<img class="gc-banner" src="/files/${esc(guild.banner)}" alt="">` : '<div class="gc-banner gc-default" aria-hidden="true"></div>'}
      <div class="gc-body"><span class="logo gc-logo" aria-hidden="true">${logo}</span>
      <div class="gc-text"><strong class="truncate" title="${esc(guild.name)}">${esc(guild.name)}</strong><button class="gc-chip" type="button" data-copy-number title="${tr('ui.copyNumber')}">${trh('app.guild.number', { number: guild.number })}</button></div>
      ${ctx.state.member ? `<button class="ghost-icon" type="button" title="${trh('ui.guildSettings')}" aria-label="${trh('ui.guildSettings')}">${icon('gear')}</button>` : ''}</div>` : '');
  }
  $('#guild-leave').onclick = () => ctx.guildAction('guild-leave', ctx.state.guild.id);
  $('#guild-delete').onclick = () => ctx.guildAction('guild-delete', ctx.state.guild.id);
  // 点频道号复制;点卡片其余位置打开社区资料
  $('#guild-card').onclick = event => {
    if (event.target.closest('[data-copy-number]')) copyText(String(ctx.state.guild?.number || ''), tr('app.guild.idCopied'));
    else $('#guild-open').click();
  };

  $('#guild-number').onclick = () => copyText(String(ctx.state.guild?.number || ''), tr('app.guild.idCopied'));
  $('#guild-dialog-number').onclick = () => copyText(String(ctx.state.guild?.number || ''), tr('app.guild.idCopied'));
  // ===== 社区设置中心(点社区卡片的齿轮进入):左侧 5 个分区;普通成员只有只读概览与底部的退出 =====
  // 打开时把各分区表单填成已保存的值;之后在分区间切换不重填,各分区没保存的草稿都还在
  let guildSection = 'basic';
  let modTab = 'bans';
  let hubGuild;
  // 分区切换:导航当前项、右侧只显示该分区;换了分区内容区回到顶部(同一分区重画时不动滚动位置)
  function showSection(nav, section) {
    for (const button of nav.querySelectorAll('[data-section]')) button.toggleAttribute('aria-current', button.dataset.section === section);
    const body = nav.nextElementSibling;
    for (const pane of body.querySelectorAll('.hub-pane')) pane.hidden = pane.dataset.pane !== section;
    if (nav.dataset.current !== section) body.scrollTop = 0;
    nav.dataset.current = section;
  }
  function openGuildSettings(section = 'basic', sub) {
    if (!ctx.state.member) return;
    if (!$('#guild-dialog').open) {
      fillGuild();
      ctx.fillWebhookTypes();
      trackForm($('#bot-token-form'));
      $('#guild-dialog').showModal();
    }
    guildSection = section;
    if (sub) modTab = sub;
    renderGuildHub();
    renderBans();
    renderLogs();
    renderInvites();
    ctx.renderBotTokens();
    // 语音日志、多号关联:每次切到这两个子页都重新拉取
    if (guildSection === 'moderation' && modTab === 'voice') {
      fillVoiceFilter();
      loadVoiceLogs();
    }
    if (guildSection === 'moderation' && modTab === 'alts') loadAlts();
  }
  // 每次重画都核对:换了社区按新社区重填并回到概览;失去管理权限立即退回只读概览(名单、令牌等由各自的 render 清空)
  function renderGuildHub() {
    const dialog = $('#guild-dialog');
    if (!dialog.open) return;
    if (!ctx.state.member) return dialog.close();
    if (ctx.state.guild.id !== hubGuild) {
      fillGuild();
      guildSection = 'basic';
    }
    // MA 及以上看除「游戏集成」外的全部分区(游戏集成只给频道所有者与站长,即快照里有 plugins 时);其他成员凭身份组能力只看对应分区:
    // 管理邀请 → 「准入与邀请」里的邀请与临时链接,移出社区与拉黑 → 黑名单,查看审计 → 管理日志、语音日志与多号关联;一项都没有时只有只读概览
    const self = ctx.state.member;
    const staff = isGlobal(self.role);
    const audit = canViewAudit(self, groupList());
    const tabs = { bans: canBanMembers(self, groupList()), logs: audit, voice: audit, alts: audit };
    const allowed = { basic: true, access: staff || canManageInvites(self, groupList()), games: Boolean(ctx.state.plugins), integrations: staff, moderation: Object.values(tabs).some(Boolean) };
    const editable = Object.values(allowed).filter(Boolean).length > 1;
    if (!allowed[guildSection]) guildSection = 'basic';
    if (!tabs[modTab]) modTab = Object.keys(tabs).find(key => tabs[key]) || 'bans';
    if (!allowed.games) ctx.closeGameConfig();
    if (!audit) clearAudit();
    $('#guild-edit').classList.toggle('readonly', !editable);
    $('#guild-edit').classList.toggle('limited', editable && !staff);
    $('#guild-intro-view').hidden = staff;
    for (const button of $('#guild-nav').children) button.hidden = !allowed[button.dataset.section];
    $('#guild-access-form').hidden = $('#group-section').hidden = !staff;
    showSection($('#guild-nav'), guildSection);
    for (const button of $('#moderation-tabs').children) {
      button.hidden = !tabs[button.dataset.modTab];
      button.setAttribute('aria-selected', String(button.dataset.modTab === modTab));
    }
    for (const panel of dialog.querySelectorAll('[data-mod-panel]')) panel.hidden = panel.dataset.modPanel !== modTab;
    ctx.renderGames();
    renderGroups();
  }
  $('#guild-nav').onclick = event => {
    const section = event.target.closest('[data-section]')?.dataset.section;
    if (section) openGuildSettings(section);
  };
  $('#moderation-tabs').onclick = event => {
    const tab = event.target.closest('[data-mod-tab]')?.dataset.modTab;
    if (tab) openGuildSettings('moderation', tab);
  };
  $('#guild-open').onclick = () => openGuildSettings();
  function fillGuild() {
    const guild = ctx.state.guild;
    hubGuild = guild.id;
    modTab = 'bans';
    ctx.closeGameConfig();
    clearAudit();
    logoData = null;
    bannerData = null;
    bannerRemoved = false;
    $('#guild-banner-preview').innerHTML = guild.banner ? `<img src="/files/${esc(guild.banner)}" alt="">` : '';
    $('#guild-banner-remove').hidden = !guild.banner;
    $('#guild-logo-preview').innerHTML = guild.logo ? `<img src="/files/${esc(guild.logo)}" alt="">` : '<span class="logo"><i></i><i></i><i></i><i></i></span>';
    $('#guild-dialog-name').textContent = guild.name;
    $('#guild-dialog-name').dataset.tip = guild.name;
    $('#guild-dialog-number').textContent = tr('app.guild.number', { number: guild.number });
    $('#guild-intro-view').textContent = guild.intro || tr('app.guild.noIntro');
    const form = $('#guild-form');
    form.elements.name.value = guild.name;
    form.elements.term.value = termFor('zh-CN', guild);
    form.elements.termEn.value = termFor('en', guild);
    form.elements.intro.value = guild.intro || '';
    renderAccents($('#guild-accent-row'), guild.accent || '#0284c7');
    // 准入与邀请:设了最低身份的频道不能当接待频道,选项置灰(当前接待频道除外)
    const access = $('#guild-access-form');
    access.elements.reception.innerHTML = rooms().map(room => `<option value="${esc(room.id)}"${room.minRole && room.id !== guild.reception ? ' disabled' : ''}>${esc(room.parent ? `${roomName(room.parent)} / ${room.name}` : room.name)}</option>`).join('');
    access.elements.reception.value = guild.reception;
    access.elements.guestsReceptionOnly.checked = guild.guestsReceptionOnly;
    access.elements.publicJoin.checked = guild.publicJoin;
    access.elements.dmPolicy.value = guild.dmPolicy;
    // 危险操作区:非频道所有者可退出;频道所有者或站长可解散(服务器上只剩这一个社区时服务端会拒绝)
    const role = ctx.state.member.role;
    $('#guild-leave').hidden = role === 'owner' || ctx.state.account.temp;
    $('#guild-delete').hidden = !(role === 'owner' || ctx.state.superAdmin);
    // 防间谍两项:只有 OW / VP 或站长能改;MA 只读置灰(禁用的下拉不随表单提交,服务端保留原值)
    const privacyOptions = (all, current) => [['', tr(all)], ...visibilityRoles.map(id => [id, trh(id === 'owner' ? 'app.privacy.ownerOnly' : 'app.room.atLeast', { role: ctx.roleText(id) })])]
      .map(([id, label]) => `<option value="${id}"${id === current ? ' selected' : ''}>${label}</option>`).join('');
    access.elements.countMinRole.innerHTML = privacyOptions('app.privacy.countAll', guild.countMinRole);
    access.elements.peekMinRole.innerHTML = privacyOptions('app.privacy.peekAll', guild.peekMinRole);
    access.elements.hideMemberRoom.checked = guild.hideMemberRoom;
    access.elements.recordPolicy.value = guild.recordPolicy;
    access.elements.countMinRole.disabled = access.elements.peekMinRole.disabled = access.elements.hideMemberRoom.disabled = access.elements.recordPolicy.disabled = rank(role) > rank('vp') && !ctx.state.superAdmin;
    // 专属域名前缀:站长,或站长允许时的频道所有者可编辑(禁用的输入框不随表单提交);没权限但已设前缀时只读显示网址
    const canSlug = Boolean(ctx.state.superAdmin || (role === 'owner' && ctx.state.allowGuildSlug));
    $('#guild-domain').hidden = !canSlug && !guild.slug;
    for (const id of ['#guild-slug-field', '#guild-slug-hint', '#guild-standalone-field', '#guild-standalone-hint']) $(id).hidden = !canSlug;
    form.elements.slug.disabled = form.elements.standalone.disabled = !canSlug;
    form.elements.slug.value = guild.slug;
    form.elements.standalone.checked = guild.standalone;
    previewGuildUrl();
    form.elements.lang.value = guild.lang;
    // 常用时区;社区存了列表外的时区时补一项,避免保存时丢失
    const zones = timeZones.includes(guild.timeZone) ? timeZones : [...timeZones, guild.timeZone];
    form.elements.timeZone.replaceChildren(...zones.map(zone => new Option(zone === 'UTC' ? tr('app.guild.utcEve') : zone, zone)));
    form.elements.timeZone.value = guild.timeZone;
    const open = rooms().filter(room => !underHidden(room, rooms()));
    form.elements.afkRoomId.innerHTML = `<option value="">${tr('app.afk.none')}</option>${open.map(room => `<option value="${esc(room.id)}">${esc(room.parent ? `${roomName(room.parent)} / ${room.name}` : room.name)}</option>`).join('')}`;
    form.elements.afkRoomId.value = guild.afkRoomId;
    form.elements.afkMinutes.innerHTML = [5, 10, 15, 30, 60, 120, 240].map(value => `<option value="${value}">${trh('app.afk.minutes', { count: value })}</option>`).join('');
    form.elements.afkMinutes.value = guild.afkMinutes;
    form.elements.afkEnabled.checked = guild.afkEnabled;
    form.elements.messageRetentionHours.value = guild.messageRetentionHours;
    // 外部系统接管:「允许外部接口移出 VP / MA」只有频道所有者或站长能改,其余只读置灰(禁用的复选框保存时不提交)
    const policy = $('#external-policy-form');
    for (const name of ['lockExternalIdentities', 'lockSyncedNames', 'botCanRemoveProtected']) policy.elements[name].checked = Boolean(ctx.state.externalPolicy?.[name]);
    policy.elements.botCanRemoveProtected.disabled = role !== 'owner' && !ctx.state.superAdmin;
    trackForm(form, () => [logoData, bannerData, bannerRemoved]);
    trackForm(access);
    trackForm(policy);
  }
  // 专属网址实时预览(前缀按服务端规则去空白、转小写)
  function previewGuildUrl() {
    const url = ctx.guildUrl($('#guild-form').elements.slug.value.trim().toLowerCase());
    $('#guild-url').value = url;
    $('#guild-url-copy').disabled = !url;
  }
  $('#guild-form').elements.slug.oninput = previewGuildUrl;
  $('#guild-url-copy').onclick = () => copyText($('#guild-url').value, tr('app.guild.urlCopied'));
  const timeZones = ['UTC', 'Asia/Shanghai', 'Asia/Tokyo', 'Europe/London', 'Europe/Berlin', 'America/New_York', 'America/Los_Angeles', 'Australia/Sydney'];
  bindForm('#guild-form', async values => {
    if (logoData) await api('/api/upload', { purpose: 'logo', data: logoData });
    if (bannerData) await api('/api/upload', { purpose: 'banner', data: bannerData });
    // 带了前缀(有权限)才提交 slug / standalone;清空前缀时独立门户一并关掉
    const { slug, standalone, ...rest } = values;
    const domain = slug === undefined ? {} : { slug, standalone: standalone === 'on' && Boolean(slug.trim()) };
    const { guild } = await api('/api/guild', { ...rest, ...domain, afkEnabled: values.afkEnabled === 'on', afkMinutes: Number(values.afkMinutes), messageRetentionHours: Number(values.messageRetentionHours), ...(bannerRemoved && { banner: null }), accent: values.accent || $('#guild-accent-custom').value });
    logoData = bannerData = null;
    bannerRemoved = false;
    notify(tr('app.guild.saved', { term: termFor(ctx.lang, guild) }));
  });
  // 准入:/api/guild 不带名称和称呼时按改资料处理、要校验名称,所以附上已保存的名称、简介、主色(不带「概览与资料」里没保存的草稿);
  // 反过来「概览与资料」保存时不带这三项,服务端保留原值
  bindForm('#guild-access-form', async values => {
    const { name, intro, accent } = ctx.state.guild;
    const { guild } = await api('/api/guild', { name, intro, accent, reception: values.reception, guestsReceptionOnly: values.guestsReceptionOnly === 'on', publicJoin: values.publicJoin === 'on', dmPolicy: values.dmPolicy,
      countMinRole: values.countMinRole, peekMinRole: values.peekMinRole, ...(!$('#guild-access-form').elements.hideMemberRoom.disabled && { hideMemberRoom: values.hideMemberRoom === 'on' }), recordPolicy: values.recordPolicy });
    notify(tr('app.guild.saved', { term: termFor(ctx.lang, guild) }));
  });
  bindForm('#external-policy-form', async values => {
    const { name, intro, accent } = ctx.state.guild;
    const remove = $('#external-policy-form').elements.botCanRemoveProtected;
    const { guild } = await api('/api/guild', { name, intro, accent, lockExternalIdentities: values.lockExternalIdentities === 'on', lockSyncedNames: values.lockSyncedNames === 'on',
      ...(!remove.disabled && { botCanRemoveProtected: values.botCanRemoveProtected === 'on' }) });
    notify(tr('app.guild.saved', { term: termFor(ctx.lang, guild) }));
  });
  // 社区头图:居中裁成 16:9、压到 960×540(显示在侧栏顶部,约 250px 宽,高分屏也够清晰);保存时才上传
  let bannerData = null;
  let bannerRemoved = false;
  async function bannerImage(file) {
    const bitmap = await createImageBitmap(file);
    const [width, height] = [960, 540];
    const scale = Math.max(width / bitmap.width, height / bitmap.height);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    canvas.getContext('2d').drawImage(bitmap, (bitmap.width - width / scale) / 2, (bitmap.height - height / scale) / 2, width / scale, height / scale, 0, 0, width, height);
    bitmap.close();
    return canvas.toDataURL('image/webp', 0.85);
  }
  $('#guild-banner-file').onchange = async event => {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file) return;
    try {
      bannerData = await bannerImage(file);
      bannerRemoved = false;
      $('#guild-banner-preview').innerHTML = `<img src="${bannerData}" alt="">`;
      $('#guild-banner-remove').hidden = false;
    } catch {
      notify(tr('app.image.readFailed'));
    }
  };
  $('#guild-banner-remove').onclick = () => {
    bannerData = null;
    bannerRemoved = true;
    $('#guild-banner-preview').innerHTML = '';
    $('#guild-banner-remove').hidden = true;
  };

  // 频道图片、公会标志:同头像一样裁剪压缩(512×512)
  for (const [input, preview, set] of [['#room-image-file', '#room-image-preview', value => { roomImageData = value; }], ['#guild-logo-file', '#guild-logo-preview', value => { logoData = value; }]]) {
    $(input).onchange = async event => {
      const file = event.target.files[0];
      event.target.value = '';
      if (!file) return;
      try {
        const value = await squareImage(file, 512);
        set(value);
        $(preview).innerHTML = `<img src="${value}" alt="">`;
      } catch {
        notify(tr('app.image.readFailed'));
      }
    };
  }

  // 分享:频道号 + 子频道 + 直达链接,可附带邀请链接
  let shareInvite = '';
  function shareContent() {
    const room = rooms().find(item => item.id === ctx.selected);
    const { guild, baseDomain, publicOrigin } = ctx.state;
    const link = channelLink(publicOrigin || location.origin, guild.id, guild.slug, baseDomain, room.num, shareInvite);
    return tr('app.share.content', { name: ctx.state.guild.name, number: ctx.state.guild.number, room: room.name, id: room.num, description: room.description ? `\n${room.description}` : '', action: tr(shareInvite ? 'app.share.join' : 'app.share.open'), link });
  }
  function openShare() {
    shareInvite = '';
    $('#share-text').textContent = shareContent();
    $('#share-invite').hidden = ctx.state.invites === undefined;
    $('#share-dialog').showModal();
  }
  $('#share-copy').onclick = () => copyText($('#share-text').textContent, tr('app.share.copied'));
  $('#share-invite').onclick = async () => {
    try {
      shareInvite = (await api('/api/invites', defaultInvite)).code;
      $('#share-text').textContent = shareContent();
      $('#share-invite').hidden = true;
      copyText($('#share-text').textContent, tr('app.share.inviteCopied'));
    } catch (error) {
      notify(error.message);
    }
  };

  // ===== 界面主色:个人设置优先,否则跟随公会默认 =====
  // 身份组徽章的预设色(取昵称色板,不含彩虹):身份组弹窗与下面的共用色板事件都用它
  const groupColors = Object.values(nameColors).map(item => item.color).filter(Boolean);
  const accents = { '#0284c7': 'app.accent.stellar', '#16a34a': 'app.accent.yy', '#0ea5e9': 'app.accent.sky', '#2563eb': 'app.accent.blue', '#7c3aed': 'app.accent.violet', '#db2777': 'app.accent.pink', '#ea580c': 'app.accent.orange', '#0d9488': 'app.accent.teal', '#475569': 'app.accent.graphite' };
  function applyAccent() {
    const color = localStorage.getItem('echo-accent') || ctx.state.guild?.accent || '';
    document.documentElement.style.setProperty('--on-accent', ctx.onAccent(color));
    if (color) document.documentElement.style.setProperty('--accent', color);
    else document.documentElement.style.removeProperty('--accent');
  }
  // customId:自定义颜色框的 id(社区资料与新建社区两处各自一个,不能重名)
  function renderAccents(row, value, customId) {
    const personal = row.id === 'accent-row';
    const guildColor = ctx.state.guild?.accent || '#0284c7';
    const custom = value && !accents[value];
    row.innerHTML = `${personal ? `<label class="swatch follow-swatch" title="${esc(tr('app.accent.followHint'))}"><input type="radio" name="accent" value="" ${value ? '' : 'checked'}><span style="--c:${guildColor}"></span><small class="follow truncate">${esc(tr('app.accent.follow'))}</small></label>` : ''}
    ${Object.entries(accents).map(([color, name]) => `<label class="swatch" title="${tr(name)}" style="--c:${color}"><input type="radio" name="accent" value="${color}" aria-label="${tr(name)}" ${value === color ? 'checked' : ''}><span></span></label>`).join('')}
    <label class="swatch custom-swatch ${custom ? 'selected' : ''}" title="${tr('app.accent.custom')}" style="--c:${esc(value || guildColor)}"><input type="color" id="${customId || (personal ? 'accent-custom' : 'guild-accent-custom')}" value="${esc(value || guildColor)}" aria-label="${tr('app.accent.customLabel')}"><span></span>${icon('plus')}</label>`;
  }
  for (const row of document.querySelectorAll('.accent-row')) {
    row.oninput = event => {
      event.stopPropagation();
      const { type, value } = event.target;
      if (type === 'color') {
        for (const radio of row.querySelectorAll('[type=radio]')) radio.checked = radio.value === value;
      }
      const picker = row.querySelector('[type=color]');
      // 身份组色板的预设色是 groupColors(不是社区主色 accents):据此判断「自定义色」是否选中,以及选「无颜色」后的缺省色
      const group = row.id === 'group-color-row';
      const presets = group ? groupColors : Object.keys(accents);
      picker.value = value || (group ? groupColors[0] : ctx.state.guild?.accent || '#0284c7');
      picker.parentElement.style.setProperty('--c', picker.value);
      picker.parentElement.classList.toggle('selected', Boolean(value && !presets.includes(value)));
      if (row.id === 'accent-row') {
        if (value) localStorage.setItem('echo-accent', value);
        else localStorage.removeItem('echo-accent');
        applyAccent();
      }
    };
  }


  // ===== 邀请链接管理(MA 及以上)=====
  const defaultInvite = { days: 7, maxUses: 10, role: 'member' };
  // 社区设了前缀时邀请链接走专属网址(子域名 https://<slug>.<根域名>/ 或本站 /g/<slug>);老格式 /#invite= 照常可用
  const inviteBase = slug => (!slug ? `${location.origin}${location.pathname}` : `${ctx.guildUrl(slug)}${ctx.state.baseDomain ? '/' : ''}`);
  const inviteUrl = code => `${inviteBase(ctx.state.guild.slug)}#invite=${encodeURIComponent(code)}`;
  async function copyInvite(code, message) {
    try {
      await navigator.clipboard.writeText(inviteUrl(code));
      notify(tr(message));
    } catch {
      notify(tr('app.invites.copyFailed'));
    }
  }
  async function createAndCopyInvite(values) {
    const { code } = await api('/api/invites', values);
    await copyInvite(code, 'app.invites.created');
  }
  function renderInvites() {
    $('#invites-open').toggleAttribute('hidden', !ctx.state.invites);
    $('#sidebar-invite').toggleAttribute('hidden', !ctx.state.invites);
    if (!$('#guild-dialog').open) return;
    if (!ctx.state.invites) {
      setHtml($('#invite-list'), '');
      return;
    }
    renderTempLinks();
    const invites = ctx.state.invites.filter(item => item.kind !== 'temp');
    const date = new Intl.DateTimeFormat(ctx.lang, { month: 'numeric', day: 'numeric' });
    const expiry = item => item.expiresAt ? tr('app.invites.expires', { date: date.format(item.expiresAt) }) : tr('app.invites.permanent');
    setHtml($('#invite-list'), invites.length ? invites.map(item => `<div class="ban-row"><div><strong>${esc(item.code)}</strong><small>${ctx.roleLabel(item.role)} \xB7 ${trh('app.invites.summary', { uses: item.maxUses ? `${item.uses}/${item.maxUses}` : item.uses, expiry: expiry(item) }).replace('{by}', () => nameClip(item.by))}</small></div><button class="button" type="button" data-copy-invite="${esc(item.code)}">${tr('app.ui.copy')}</button><button class="button" type="button" data-revoke="${esc(item.code)}">${tr('app.invites.revoke')}</button></div>`).join('') : `<p class="empty">${tr('app.invites.empty')}</p>`);
  }
  $('#invites-open').onclick = $('#sidebar-invite').onclick = () => openGuildSettings('access');

  // ===== 临时访客链接(MA 及以上):限时、锁定单一频道、免注册;列表带在线人数,一键清退全部临时访客 =====
  const tempUrl = code => `${inviteBase(ctx.state.guild.slug)}#temp=${encodeURIComponent(code)}`;
  // 只算看得到的链接带进来的访客(与服务端一键清场的范围一致:私密频道的链接与访客对 MA / VP 不在范围内)
  const tempGuests = () => members().filter(member => member.temp && ctx.state.invites.some(item => item.id === member.temp.linkId));
  function renderTempLinks() {
    $('#temp-section').hidden = !ctx.state.invites;
    if (!ctx.state.invites) return;
    const form = $('#temp-link-form');
    // 只能绑定自己看得到且进得去的频道;选项随频道变化重画,保留已选的
    const options = rooms().filter(room => canEnter(ctx.state.member, room, ctx.state.guild, rooms())).map(room => `<option value="${esc(room.id)}">${esc(room.parent ? `${roomName(room.parent)} / ${room.name}` : room.name)}</option>`).join('');
    if (form.elements.roomId.dataset.options !== options) {
      const kept = form.elements.roomId.value;
      form.elements.roomId.innerHTML = options;
      form.elements.roomId.dataset.options = options;
      if (kept) form.elements.roomId.value = kept;
    }
    if (!form.elements.hours.options.length) {
      form.elements.hours.innerHTML = [1, 3, 6, 12, 24].map(value => `<option value="${value}"${value === 6 ? ' selected' : ''}>${trh('app.temp.hours', { count: value })}</option>`).join('');
      form.elements.maxUses.innerHTML = [0, 10, 50, 200].map(value => `<option value="${value}">${value ? trh('app.temp.uses', { count: value }) : tr('ui.unlimited')}</option>`).join('');
    }
    const time = new Intl.DateTimeFormat(ctx.lang, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    const links = ctx.state.invites.filter(item => item.kind === 'temp');
    setHtml($('#temp-link-list'), links.length ? links.map(item => {
      const online = tempGuests().filter(member => member.temp.linkId === item.id && member.online).length;
      const summary = trh('app.temp.summary', { room: roomName(item.roomId) || tr('app.temp.roomGone'), online, uses: item.maxUses ? `${item.uses}/${item.maxUses}` : item.uses, time: time.format(item.expiresAt) });
      return `<div class="ban-row"><div><strong class="truncate">${esc(item.label || item.code)}</strong><small>${summary}${item.allowTalk ? '' : ` · ${tr('app.temp.listenOnly')}`}</small></div><button class="button" type="button" data-copy-temp="${esc(item.code)}">${tr('app.ui.copy')}</button><button class="button" type="button" data-revoke-temp="${esc(item.id)}">${tr('app.invites.revoke')}</button></div>`;
    }).join('') : `<p class="empty">${tr('app.temp.empty')}</p>`);
    const count = tempGuests().filter(member => member.online).length;
    setText($('#temp-purge-all'), tr('app.temp.purgeAll', { count }));
    $('#temp-purge-all').disabled = !tempGuests().length;
  }
  bindForm('#temp-link-form', async values => {
    const { link } = await api('/api/temp-links', { roomId: values.roomId, label: values.label, hours: Number(values.hours), maxUses: Number(values.maxUses), allowTalk: values.allowTalk === 'on' });
    await copyText(tempUrl(link.code), tr('app.temp.created'));
  }, false);
  $('#temp-link-list').onclick = async event => {
    const copy = event.target.closest('[data-copy-temp]')?.dataset.copyTemp;
    const revoke = event.target.closest('[data-revoke-temp]')?.dataset.revokeTemp;
    if (copy) copyText(tempUrl(copy), tr('app.temp.copied'));
    // 吊销时一并清退经这条链接进来的访客
    if (revoke && await ctx.confirmBox(tr('app.temp.revokeConfirm'), { danger: true })) api('/api/temp-links', { revoke, purge: true }).catch(error => notify(error.message));
  };
  $('#temp-purge-all').onclick = async () => {
    if (await ctx.confirmBox(tr('app.temp.purgeConfirm', { count: tempGuests().length }), { danger: true })) {
      api('/api/temp-links/purge', {}).then(result => notify(tr('app.temp.purged', { count: result.purged }))).catch(error => notify(error.message));
    }
  };

  $('#invite-list').onclick = async event => {
    const copy = event.target.closest('[data-copy-invite]')?.dataset.copyInvite;
    const revoke = event.target.closest('[data-revoke]')?.dataset.revoke;
    if (copy) await copyInvite(copy, 'app.invites.copied');
    if (revoke) api('/api/invites', { revoke }).catch(error => notify(error.message));
  };

  bindForm('#invite-form', createAndCopyInvite, false);
  bindForm('#channel-form', values => api('/api/channels', { ...values, hidden: values.hidden === 'on', allowedGroups: pickedGroups($('#channel-form')) }));
  bindForm('#role-form', values => api('/api/role', values));
  bindForm('#room-form', async values => {
    if (roomImageData) await api('/api/upload', { purpose: 'room', room: values.room, data: roomImageData });
    // 所属上级改了:先移动(排到新上级下的末尾),再按新位置保存其余设置(改名查重按新上级算)
    const { listen, parent, ...rest } = values;
    const before = rooms().find(item => item.id === values.room);
    if (!$('#room-parent-field').hidden && parent !== (before.parent || '')) await api('/api/room-move', { room: values.room, parent: parent || null });
    // 监听来源:只有动过才提交(免得改个名字就把上级管理员配的来源冲掉)
    const pick = $('#room-listen');
    const listenFrom = [...pick.querySelectorAll(':checked')].map(input => input.value);
    // 权限组同理:只有动过才提交
    const groups = pickedGroups($('#room-form'));
    const groupPick = $('#room-form [data-room-groups]');
    await api('/api/room-settings', { ...rest, ...(!$('#room-form').elements.hidden.disabled && { hidden: values.hidden === 'on' }), micTime: Number(values.micTime), ...(!pick.hidden && listenFrom.join() !== pick.dataset.initial && { listenFrom }),
      ...(!groupPick.hidden && groups.join() !== groupPick.dataset.initial && { allowedGroups: groups }) });
  });

  // 身份选项:CA 需选子频道,CA2 需选二级子频道,只列出自己管理的
  // 进入权限:「仅频道所有者」只列给 OW(或编辑本来就是 OW 级的频道时),免得别人误选后自己进不去、开隐藏时被拒
  const minRoleOptions = current => `<option value="">${tr('app.room.everyone')}</option>${Object.keys(roles).filter(id => id !== 'guest' && (id !== 'owner' || ctx.state.member.role === 'owner' || current === 'owner')).map(id => `<option value="${id}" ${id === current ? 'selected' : ''}>${trh(id === 'owner' ? 'app.privacy.ownerOnly' : 'app.room.atLeast', { role: ctx.roleText(id) })}</option>`).join('')}`;
  function syncScope() {
    const form = $('#role-form');
    const role = form.elements.role.value;
    const field = $('#scope-field');
    field.hidden = !roles[role]?.scoped;
    if (field.hidden) return;
    const options = rooms().filter(room => scopeFits(role, room, rooms()) && manages(ctx.state.member, room, rooms()));
    form.elements.scope.innerHTML = options.map(room => `<option value="${room.id}">${esc(room.parent ? `${roomName(room.parent)} / ${room.name}` : room.name)}</option>`).join('');
  }
  $('#role-form').elements.role.onchange = syncScope;

  // ===== 频道权限组:频道弹窗的多选、社区设置里的组列表、成员的权限组弹窗 =====
  const groupList = () => ctx.state.groups || [];
  // 操作者能不能增删某个组(密室组只有 OW、站长或已持有它的 VP 能动;服务端同一套规则)
  const freeGroup = id => Boolean(ctx.state.superAdmin || canAssignGroup(ctx.state.member, id, rooms(), groupList()));
  const groupChecks = (selected, legend = '') => `${legend}${groupList().map(group => `<label${freeGroup(group.id) ? '' : ` title="${esc(tr('app.groups.locked'))}"`}><input type="checkbox" value="${esc(group.id)}"${selected.includes(group.id) ? ' checked' : ''}${freeGroup(group.id) ? '' : ' disabled'}><span class="truncate">${esc(group.name)}</span></label>`).join('')}`;
  const pickedGroups = form => [...form.querySelectorAll('[data-room-groups] :checked')].map(input => input.value);
  // 「仅限指定权限组进入」:没有组(或是接待频道)时整块收起;勾了组后「隐藏此频道」可用
  function fillRoomGroups(form, selected, reception) {
    const pick = form.querySelector('[data-room-groups]');
    pick.hidden = !groupList().length || reception;
    pick.dataset.initial = selected.join();
    setHtml(pick, groupChecks(selected, `<legend>${tr('app.groups.roomPick')}</legend>`));
    pick.onchange = () => form.elements.minRole.onchange();
  }

  // 「隐藏此频道」只在设了进入权限或权限组、且不是接待频道时可选;不可选时取消勾选并收起
  // 按组隐藏(隐藏 + 权限组)只有 OW / VP / 站长能开或改(与服务端一致):其他人勾了组就不能开隐藏;
  // 编辑本来就按组隐藏的频道时置灰保留原状(置灰的不随表单提交,服务端保持不变)
  function syncHidden(form, reception) {
    const box = form.elements.hidden;
    // 外部系统设了可见规则的频道必须隐藏:置灰并保持勾选(置灰的不随表单提交)
    if (form.dataset.seeRule) {
      box.disabled = box.checked = true;
      box.closest('label').hidden = false;
      return;
    }
    const groups = pickedGroups(form).length > 0;
    const manager = Boolean(canManageGroups(ctx.state.member) || ctx.state.superAdmin);
    box.disabled = groups && !manager && form.dataset.groupHidden === '1';
    const off = reception || (!form.elements.minRole.value && !groups) || (groups && !manager && !box.disabled);
    box.closest('label').hidden = off;
    if (off) box.checked = false;
  }
  // 频道按树的顺序(先序,同级按 order)与完整路径「顶级 / 二级 / 三级」
  const treeOrder = (parent = null) => sortRooms(rooms().filter(room => (room.parent || null) === parent)).flatMap(room => [room, ...treeOrder(room.id)]);
  const roomPath = room => [...roomAncestors(room, rooms()).reverse(), room].map(item => item.name).join(' / ');
  function openChannelDialog(parent) {
    const form = $('#channel-form');
    const parents = treeOrder().filter(room => roomDepth(room, rooms()) < maxRoomDepth && canManageRoom(ctx.state.member, room, groupList(), rooms()));
    form.elements.parent.innerHTML = `${hasPerm(ctx.state.member, 'manageRooms', groupList()) ? `<option value="">${tr('app.room.topLevel')}</option>` : ''}${parents.map(room => `<option value="${room.id}">${trh('app.room.under', { room: roomPath(room) })}</option>`).join('')}`;
    if (parent) form.elements.parent.value = parent;
    form.elements.minRole.innerHTML = minRoleOptions('');
    form.elements.hidden.checked = false;
    form.dataset.groupHidden = '';
    form.elements.minRole.onchange = () => syncHidden(form);
    fillRoomGroups(form, [], false);
    syncHidden(form);
    trackForm(form);
    $('#channel-dialog').showModal();
  }
  $('#channel-add').onclick = () => openChannelDialog();

  function openRoomSettings(room) {
    const form = $('#room-form');
    roomImageData = null;
    $('#room-image-preview').innerHTML = room.image ? `<img src="/files/${esc(room.image)}" alt="">` : icon('speaker');
    form.elements.name.value = room.name;
    form.elements.description.value = room.description || '';
    form.elements.notice.value = room.notice || '';
    const title = $('#room-form-title');
    title.textContent = tr('app.room.settingsTitle', { room: room.name });
    title.dataset.tip = title.textContent;
    form.elements.room.value = room.id;
    form.elements.mode.innerHTML = Object.entries(modes).map(([id, mode]) => `<option value="${id}" ${id === (room.mode || 'free') ? 'selected' : ''}>${tr(mode.name)} · ${tr(mode.hint)}</option>`).join('');
    // 麦序时长只在麦序模式下显示;收起时放回原值照旧提交(免得一个看不见的非法值卡住保存)
    form.elements.mode.onchange = () => {
      const queue = form.elements.mode.value === 'queue';
      form.elements.micTime.closest('label').hidden = !queue;
      if (!queue) form.elements.micTime.value = room.micTime || 300;
    };
    form.elements.mode.onchange();
    form.elements.minRole.innerHTML = minRoleOptions(room.minRole || '');
    // 接待频道不能设最低身份:收起这一项,原值照旧提交(老数据不改)
    form.elements.minRole.closest('label').hidden = room.id === ctx.state.guild?.reception;
    form.elements.hidden.checked = Boolean(room.hidden);
    form.dataset.groupHidden = room.hidden && room.allowedGroups?.length ? '1' : '';
    // 外部系统设的可见 / 看人数规则(Bot API rooms/:id/access)只读显示;最低身份与权限组要同时满足,组之间满足其一
    form.dataset.seeRule = hasSeeRule(room) ? '1' : '';
    const rule = (minRole, groups) => [minRole && tr(minRole === 'owner' ? 'app.privacy.ownerOnly' : 'app.room.atLeast', { role: ctx.roleText(minRole) }),
      (groups || []).map(id => groupList().find(group => group.id === id)?.name).filter(Boolean).join(' / ')].filter(Boolean).join(' + ');
    const lines = [hasSeeRule(room) && trh('app.room.seeRule', { value: rule(room.seeMinRole, room.seeGroups) }), hasPeekRule(room) && trh('app.room.peekRule', { value: rule(room.peekMinRole, room.peekGroups) })].filter(Boolean);
    $('#room-rules').hidden = !lines.length;
    setHtml($('#room-rules'), lines.length ? [...lines, tr('app.room.externalRules')].join('<br>') : '');
    form.elements.minRole.onchange = () => syncHidden(form, room.id === ctx.state.guild?.reception);
    fillRoomGroups(form, room.allowedGroups || [], room.id === ctx.state.guild?.reception);
    form.elements.minRole.onchange();
    // 单向监听:只在转发模式下、且我还管理着别的频道时出现;只列出我同时管理的其他频道
    const sources = ctx.state.sfu ? rooms().filter(item => canSetListenFrom(ctx.state.member, room, item, groupList(), rooms())) : [];
    // 所属上级(持「管理频道」能力):只列挪过去不超过 3 层、不是自己子孙的频道;保存时先移动再改设置
    const parentField = $('#room-parent-field');
    parentField.hidden = !hasPerm(ctx.state.member, 'manageRooms', groupList());
    form.elements.parent.innerHTML = `<option value="">${tr('app.room.noParent')}</option>${treeOrder().filter(item => canPlaceRoom(room, item, rooms())).map(item => `<option value="${esc(item.id)}">${esc(roomPath(item))}</option>`).join('')}`;
    form.elements.parent.value = room.parent || '';
    const pick = $('#room-listen');
    pick.hidden = !sources.length;
    pick.dataset.initial = sources.filter(item => room.listenFrom?.includes(item.id)).map(item => item.id).join();
    pick.innerHTML = `<legend>${tr('app.room.listenFrom')}</legend>${sources.map(item => `<label class="inline"><input type="checkbox" name="listen" value="${esc(item.id)}"${room.listenFrom?.includes(item.id) ? ' checked' : ''}><span class="truncate">${esc(item.name)}</span></label>`).join('')}<small>${tr('app.room.listenHint')}</small>`;
    trackForm(form, () => roomImageData);
    $('#room-dialog').showModal();
  }

  // 社区设置「准入与邀请」里的身份组列表:彩色圆点 + 组名 + 管理权重 + 成员数 / 频道数 / 能力数;成员数与频道数按本人看得到的成员与频道计
  // (看不到的密室不计入,不借计数漏出密室);OW / VP / 站长可新建、编辑、删除,MA 只读
  function renderGroups() {
    const manage = Boolean(canManageGroups(ctx.state.member) || ctx.state.superAdmin);
    $('#group-form').hidden = !manage;
    setHtml($('#group-list'), groupList().length ? groupList().map(group => {
      const summary = [trh('app.groups.summary', { members: members().filter(item => item.groups?.includes(group.id)).length, rooms: rooms().filter(item => ruleGroups(item).includes(group.id)).length }),
        group.permissions?.length ? trh('app.groups.perms', { count: group.permissions.length }) : tr('app.groups.accessOnly')].join(' \xB7 ');
      const actions = manage && freeGroup(group.id) ? `<button class="button" type="button" data-group-edit="${esc(group.id)}">${tr('app.groups.edit')}</button><button class="button" type="button" data-group-delete="${esc(group.id)}">${tr('app.groups.delete')}</button>` : '';
      const dot = group.color ? `<span class="group-dot" style="--badge:${group.color}"></span>` : '';
      const weight = group.priority ? `<span class="mode-tag" title="${trh('app.groups.priorityTip', { value: group.priority })}">P${group.priority}</span>` : '';
      return `<div class="ban-row"><div><strong class="group-title" title="${esc(group.name)}">${dot}<span class="truncate">${esc(group.name)}</span>${weight}</strong><small class="truncate">${summary}</small></div>${actions}</div>`;
    }).join('') : `<p class="empty">${tr('app.groups.empty')}</p>`);
  }
  // 身份组编辑弹窗:新建(不带 group)或编辑;能力按 3 组列出,每项短标签 + 悬停说明
  const permSets = [['app.groups.permVoice', ['prioritySpeak', 'shout', 'moveMembers', 'record']], ['app.groups.permChannel', ['muteMembers', 'manageRooms', 'publishAlerts']], ['app.groups.permPeople', ['manageInvites', 'kickMembers', 'viewAudit', 'assignGroups']]];
  function openGroupDialog(group) {
    const form = $('#group-edit-form');
    setText($('#group-edit-title'), group ? tr('app.groups.editTitle', { name: group.name }) : tr('app.groups.newTitle'));
    $('#group-edit-title').title = $('#group-edit-title').textContent;
    form.elements.id.value = group?.id || '';
    form.elements.name.value = group?.name || '';
    form.elements.showBadge.checked = Boolean(group?.showBadge);
    form.elements.priority.value = group?.priority || 0;
    const color = group?.color || '';
    const custom = color && !groupColors.includes(color);
    setHtml($('#group-color-row'), `<label class="swatch follow-swatch" title="${esc(tr('app.groups.noColor'))}"><input type="radio" name="color" value=""${color ? '' : ' checked'}><span style="--c:var(--line)"></span><small class="follow truncate">${esc(tr('app.groups.noColor'))}</small></label>
      ${groupColors.map(value => `<label class="swatch" style="--c:${value}"><input type="radio" name="color" value="${value}" aria-label="${value}"${value === color ? ' checked' : ''}><span></span></label>`).join('')}
      <label class="swatch custom-swatch ${custom ? 'selected' : ''}" title="${tr('app.accent.custom')}" style="--c:${esc(color || groupColors[0])}"><input type="color" id="group-color-custom" value="${esc(color || groupColors[0])}" aria-label="${tr('app.accent.customLabel')}"><span></span>${icon('plus')}</label>`);
    setHtml($('#group-perms'), permSets.map(([legend, keys]) => `<fieldset class="checks"><legend>${tr(legend)}</legend>${keys.map(key => `<label title="${esc(tr(`perm.${key}.hint`))}"><input type="checkbox" name="perm" value="${key}"${group?.permissions?.includes(key) ? ' checked' : ''}><span class="truncate">${tr(`perm.${key}`)}</span></label>`).join('')}</fieldset>`).join(''));
    trackForm(form);
    $('#group-dialog').showModal();
  }
  $('#group-new').onclick = () => openGroupDialog();
  bindForm('#group-edit-form', async values => {
    const form = $('#group-edit-form');
    const picked = form.querySelector('#group-color-row [type=radio]:checked');
    const permissions = groupPermissions.filter(key => form.querySelector(`[name=perm][value="${key}"]`).checked);
    const fields = { name: values.name, color: picked ? picked.value : $('#group-color-custom').value, showBadge: values.showBadge === 'on', priority: Number(values.priority), permissions };
    await api('/api/guild-groups', values.id ? { edit: values.id, ...fields } : fields);
  });
  $('#group-list').onclick = async event => {
    const edit = event.target.closest('[data-group-edit]')?.dataset.groupEdit;
    const remove = event.target.closest('[data-group-delete]')?.dataset.groupDelete;
    const group = groupList().find(item => item.id === (edit || remove));
    if (!group) return;
    if (edit) openGroupDialog(group);
    else if (await ctx.confirmBox(tr('app.groups.deleteConfirm', { name: group.name }), { danger: true })) {
      api('/api/guild-groups', { delete: group.id }).catch(error => notify(error.message));
    }
  };
  // 成员的权限组(右键菜单 / 资料卡「管理」进入):操作者动不了的组置灰,服务端会原样保留
  function openMemberGroups(member) {
    const form = $('#member-groups-form');
    form.elements.member.value = member.id;
    setText($('#member-groups-subject'), tr('app.groups.subject', { name: member.name }));
    $('#member-groups-subject').title = member.name;
    setHtml($('#member-groups-picks'), groupChecks(member.groups || []));
    trackForm(form);
    $('#member-groups-dialog').showModal();
  }
  bindForm('#member-groups-form', async values => {
    const groups = [...$('#member-groups-picks').querySelectorAll(':checked')].map(input => input.value);
    await api('/api/member-groups', { member: values.member, groups });
    notify(tr('app.groups.saved', { name: members().find(item => item.id === values.member)?.name || '' }));
  });

  // ===== 个人资料卡:左键点成员打开,右键仍是管理菜单 =====
  let profilePoint;
  function positionProfile() {
    const card = $('#profile-card');
    if (card.hidden) return;
    const top = Math.max(8, $('.titlebar').getBoundingClientRect().bottom + 8);
    const bottom = Math.min(innerHeight, $('.statusbar').getBoundingClientRect().top) - 8;
    card.style.maxHeight = `${bottom - top}px`;
    const y = Math.max(top, profilePoint.y ?? bottom);
    const upward = y + card.offsetHeight > bottom;
    card.style.left = `${Math.max(8, Math.min(profilePoint.x, innerWidth - card.offsetWidth - 8))}px`;
    card.style.top = upward ? 'auto' : `${y}px`;
    card.style.bottom = upward ? `${innerHeight - bottom}px` : 'auto';
    card.style.transformOrigin = upward ? 'bottom left' : 'top left';
  }
  window.addEventListener('resize', positionProfile);
  document.addEventListener('scroll', positionProfile, true);

  function renderProfileVoice() {
    const card = $('#profile-card');
    if (card.hidden) return;
    const member = members().find(item => item.id === card.dataset.target);
    if (!member) return closeProfile();
    // 社区开了「成员列表不显示他人所在频道」时,他人的资料卡只写在线 / 离线
    const showRoom = member.room && !(ctx.state.guild?.hideMemberRoom && member.id !== ctx.state.member?.id);
    const location = showRoom ? tr('app.profile.inRoom', { room: roomName(member.room) }) : tr(member.online ? 'app.status.online' : 'app.status.offline');
    setText(card.querySelector('.pc-meta'), [location, talkLabel(member)].filter(Boolean).join(' · ') + (member.joinedAt ? tr('app.profile.joined', { date: ctx.joinedDate.format(member.joinedAt) }) : ''));
    const listening = member.room && member.room === ctx.state.member?.room && member.id !== ctx.state.member.id;
    card.querySelector('.volume')?.toggleAttribute('hidden', !listening);
    setHtml(card.querySelector('.quality'), listening && !ctx.state.sfu ? qualityBadge(member.id) : '');
    positionProfile();
  }

  function openProfile(id, point) {
    const member = members().find(item => item.id === id);
    if (!member) return;
    const self = member.id === ctx.state.member?.id;
    const card = $('#profile-card');
    card.dataset.target = id;
    const hours = Math.floor((member.voiceSeconds || 0) / 3600);
    // 名字尽量完整显示:主名(有游戏身份时是「[缩写] 角色名」)可换行(最多 3 行,再长看悬停提示),昵称不同时另起一行(最多 2 行)
    const game = gameName(member);
    // 所属身份组(成员列表里只显示 1 枚徽章,资料卡里全部列出,各组带自定义颜色)
    const memberGroupList = (member.groups || []).map(id => groupList().find(group => group.id === id)).filter(Boolean);
    card.innerHTML =`<div class="pc-banner"></div>
    <div class="pc-head">${avatar({ ...member, talking: null }, 'big')}<div><strong title="${esc(fullName(member))}">${nameHtml(game ? { ...member, name: game.tag } : member)}${activeDot(member)}</strong>${game?.nick ? `<small class="pc-nick" title="${esc(game.nick)}">${esc(game.nick)}</small>` : ''}<div class="pc-role">${roleTag(member.role)}${member.scope ? `<small class="truncate" title="${esc(roomName(member.scope))}">${esc(roomName(member.scope))}</small>` : ''}</div></div></div>
    <div class="pc-body">
      <div class="pc-level">${levelHtml(member, true)}<small>${trh('app.profile.hours', { hours })}${member.level !== undefined ? trh('app.profile.nextLevel', { hours: Math.ceil(hoursToNext(member.voiceSeconds)) }) : ''}</small></div>
      ${member.bio ? `<p class="pc-bio">${esc(member.bio)}</p>` : ''}
      ${member.tags?.length ? `<div class="pc-tags">${member.tags.map(tag => `<span>${esc(tag)}</span>`).join('')}</div>` : ''}
      ${memberGroupList.length ? `<div class="pc-groups" title="${trh('app.profile.groups', { groups: memberGroupList.map(group => group.name).join(tr('app.list.separator')) })}">${memberGroupList.map(group => `<span class="badge group-badge"${group.color ? ` style="--badge:${group.color}"` : ''}><span class="truncate">${esc(group.name)}</span></span>`).join('')}</div>` : ''}
      <small class="pc-meta"></small>
      ${ctx.state.altUserIds?.includes(member.id) ? `<button class="text-button pc-alts" type="button" data-pc="alts">${tr('app.alts.profileHint')}</button>` : ''}
      ${!self && isGlobal(ctx.state.member?.role) && ctx.state.guild?.eveLogin ? '<details class="pc-eve" hidden></details>' : ''}
      <span class="quality"></span>
      ${ctx.coarse && !self ? ctx.memberVolume(member) : ''}
      <div class="pc-actions${self ? " self" : ""}">${self ? `${ctx.state.account?.temp ? '' : `<button class="button primary" type="button" data-pc="edit">${tr("app.profile.edit")}</button>`}<button class="button danger" type="button" data-pc="logout">${tr('ui.logout')}</button>` : ''}${!self && ctx.state.member && !ctx.state.account?.temp && !member.temp ? `<button class="button" type="button" data-pc="dm">${tr('app.member.dm')}</button>` : ''}${!self && menuItems(member).some(item => item.action !== 'dm') ? `<button class="button" type="button" data-pc="manage">${tr('app.profile.manage')}</button>` : ''}</div>
    </div>`;
    profilePoint = point;
    card.hidden = false;
    renderProfileVoice();
    // 已绑定角色(含小号)只有 MA+ 能查,按需拉取
    const section = card.querySelector('.pc-eve');
    if (section) api(`/api/member-identities?${new URLSearchParams({ member: id })}`).then(({ identities }) => {
      const list = identities.filter(item => item.provider === 'eve');
      if (!list.length || card.dataset.target !== id) return;
      section.innerHTML = `<summary>${trh('app.eve.adminOnly', { count: list.length })}</summary>${list.map(item => eveRow(item)).join('')}`;
      section.hidden = false;
      positionProfile();
    }).catch(error => notify(error.message));
  }
  // 一行角色:[缩写] 角色名 + 主角色标记 + 可选操作按钮
  const eveRow = (item, actions = '') => `<div class="eve-item"><span class="truncate" title="${esc(item.allianceName ? `${item.corpName} / ${item.allianceName}` : item.corpName)}">${esc(`[${item.corpTicker}] ${item.name}`)}</span>${item.main ? `<span class="eve-main">${tr('app.eve.main')}</span>` : ''}${actions}</div>`;
  const closeProfile = () => { $('#profile-card').hidden = true; };
  // 成员列表、频道树、舞台、公屏头像和状态栏头像都可打开资料卡。
  document.addEventListener('click', event => {
    if (event.target.closest('#profile-card')) return;
    const node = event.target.closest('#members [data-member], .tree-member[data-member], .tile[data-member], .sb-avatar[data-member], #m-me[data-member], .queue-list [data-member], #alt-list [data-member], #messages .message > .avatar');
    if (!node) return closeProfile();
    const point = node.matches('.sb-avatar') ? { x: node.getBoundingClientRect().left } : { x: event.clientX, y: event.clientY };
    openProfile(node.dataset.member || node.parentElement.dataset.author, point);
  });
  document.addEventListener('keydown', event => { if (event.key === 'Escape') closeProfile(); });
  $('#profile-card').onclick = event => {
    if (event.target.closest('.volume, .pc-eve')) return;
    const action = event.target.closest('[data-pc]')?.dataset.pc;
    const id = $('#profile-card').dataset.target;
    const rect = $('#profile-card').getBoundingClientRect();
    closeProfile();
    if (action === 'edit') openProfileEditor();
    if (action === 'dm') openDm(id);
    if (action === 'manage') openMenu(id, rect.left, rect.top);
    if (action === 'logout') logout();
    if (action === 'alts') openGuildSettings('moderation', 'alts');
  };

  // ===== 编辑资料 =====
  let avatarData = null;
  function openProfileEditor() {
    const self = members().find(item => item.id === ctx.state.member.id);
    const form = $('#profile-form');
    avatarData = null;
    $('#avatar-preview').outerHTML = avatar({ ...self, talking: null }, 'big').replace('class="avatar', 'id="avatar-preview" class="avatar');
    form.elements.name.value = self.name;
    form.elements.bio.value = self.bio || '';
    form.elements.tags.value = (self.tags || []).join(',');
    $('#name-colors').innerHTML = `<legend>${tr('app.profile.nameColor')}</legend>${Object.entries(nameColors).map(([key, color]) => {
      const locked = !canUseNameColor(self, key);
      const label = tr(color.name) + (locked ? trh('app.profile.unlocks', { level: color.level }) : '');
      return `<label class="swatch ${key === 'rainbow' ? 'rainbow-swatch' : ''}" title="${label}" style="${color.color ? `--c:${color.color}` : ''}"><input type="radio" name="nameColor" value="${key}" aria-label="${label}" ${key === (self.nameColor || '') ? 'checked' : ''} ${locked ? 'disabled' : ''}><span></span>${locked ? icon('lock') : ''}</label>`;
    }).join('')}`;
    trackForm(form, () => avatarData);
    $('#profile-dialog').showModal();
  }
  // 头像:居中裁成正方形,缩放到 256×256,压缩为 WebP
  $('#avatar-file').onchange = async event => {
    const file = event.target.files[0];
    event.target.value = '';
    if (!file) return;
    try {
      avatarData = await squareImage(file, 256);
      $('#avatar-preview').innerHTML = `<img src="${avatarData}" alt="">`;
    } catch {
      notify(tr('app.image.readFailed'));
    }
  };
  async function squareImage(file, size) {
    const bitmap = await createImageBitmap(file);
    const side = Math.min(bitmap.width, bitmap.height);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    canvas.getContext('2d').drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, size, size);
    bitmap.close();
    return canvas.toDataURL('image/webp', 0.85);
  }
  bindForm('#profile-form', async values => {
    if (avatarData) await api('/api/upload', { purpose: 'avatar', data: avatarData });
    await api('/api/profile', { ...values, tags: values.tags.split(/[,，、\s]+/) });
    notify(tr('app.profile.saved'));
  });

  // 重置密码结果:明文临时密码只在本弹窗显示一次,由管理员私下转交
  function showResetPassword(member, { username, password }) {
    $('#reset-password-text').textContent = [
      tr('app.reset.member', { name: member.name }),
      username ? tr('app.reset.username', { username }) : tr('app.reset.noUsername'),
      tr('app.reset.password', { password }),
    ].join('\n');
    $('#reset-password-dialog').showModal();
  }
  $('#reset-password-copy').onclick = () => copyText($('#reset-password-text').textContent, tr('app.reset.copied'));

  function openRoleDialog(member) {
    const id = member.id;
    const form = $('#role-form');
    $('#role-subject').textContent = tr('app.member.currentRole', { name: member.name, role: ctx.roleText(member.role) });
    form.elements.member.value = id;
    form.elements.role.innerHTML = assignable(ctx.state.member.role, member.role).map(role => `<option value="${role}" ${role === member.role ? 'selected' : ''}>${ctx.roleLabel(role, true)} · ${ctx.roleLabel(role)}</option>`).join('');
    syncScope();
    trackForm(form);
    $('#role-dialog').showModal();
  };


  // 按成员调节收听音量:桌面端在成员右键菜单里,触屏(没有右键)留在资料卡里;拖动的处理在主文件(memberVolume)


  // ===== 个人设置中心(状态栏 / 手机顶栏的齿轮进入):偏好项改了即生效;手机上没有键盘,不显示「快捷键」(见 mobile.css)=====
  let userSection = 'audio';
  function openUserSettings(section = 'audio') {
    if (!$('#settings-dialog').open) {
      ctx.fillAccount();
      trackForm($('#account-form'));
      trackForm($('#email-change-form'));
      $('#settings-dialog').showModal();
    }
    // 离开「快捷键」分区时取消还在等待的按键绑定;离开「语音与音频」分区时收起试麦
    if (section !== userSection) capturing = null;
    if (section !== 'audio') voice.stopMicTest();
    userSection = section;
    renderSettings();
  }
  $('#settings-nav').onclick = event => {
    const section = event.target.closest('[data-section]')?.dataset.section;
    if (section) openUserSettings(section);
  };
  const keyLabels = { current: 'app.voice.talkHere', direct: 'app.voice.shout', all: 'app.voice.broadcast' };
  // 悬浮窗外观的四个滑块:表单项名 → [overlayStyle 里的键, 显示单位]
  const overlayInputs = { overlayScale: ['scale', '%'], overlayFontSize: ['fontSize', 'px'], overlayOpacity: ['opacity', '%'], overlayTextOpacity: ['textOpacity', '%'] };
  let capturing = null;
  function renderSettings() {
    showSection($('#settings-nav'), userSection);
    if (userSection === 'audio') renderMicPermission();
    const form = $('#settings-form');
    form.elements.language.value = ctx.lang;
    form.elements.theme.value = document.documentElement.dataset.theme;
    form.elements.mode.value = settings.mode;
    form.elements.threshold.value = settings.threshold;
    // 麦克风音量、输出音量:滑块右侧显示百分比
    for (const name of ['micGain', 'outputVolume']) {
      form.elements[name].value = settings[name];
      form.elements[name].nextElementSibling.textContent = `${settings[name]}%`;
    }
    // 语音保持(松键延迟闭麦):滑块右侧显示毫秒数
    form.elements.pttDelay.value = settings.pttDelay;
    form.elements.pttDelay.nextElementSibling.textContent = `${settings.pttDelay} ms`;
    form.elements.autoMic.checked = settings.autoMic;
    // 悬浮窗总开关:桌面端看原生悬浮窗的显隐,浏览器里看置顶浮窗开着没有
    $('#overlay-toggle').checked = desktop ? ctx.overlayVisible : Boolean(ctx.pip);
    form.elements.overlay.value = settings.overlay;
    // 悬浮窗外观:滑块右侧显示当前值
    for (const [name, [key, unit]] of Object.entries(overlayInputs)) {
      form.elements[name].value = settings.overlayStyle[key];
      form.elements[name].nextElementSibling.textContent = `${settings.overlayStyle[key]}${unit}`;
    }
    form.elements.overlayTheme.value = settings.overlayStyle.theme;
    form.elements.channelSounds.checked = settings.channelSounds;
    form.elements.voiceSounds.checked = settings.voiceSounds;
    form.elements.ducking.checked = settings.ducking;
    form.elements.keepAwake.checked = settings.keepAwake;
    $('#keep-awake-field').hidden = !(ctx.coarse && 'wakeLock' in navigator);
    renderAccents($('#accent-row'), localStorage.getItem('echo-accent') || '');
    for (const [key, on] of Object.entries(settings.noise)) form.elements[key].checked = on;
    // 强力降噪开着时浏览器噪声抑制不生效(voice.js 采集时强制关闭),置灰但保留勾选值
    form.elements.noiseSuppression.disabled = settings.noise.rnnoise;
    renderDevices();
    $('#vad-row').hidden = settings.mode !== 'vad';
    $('#ptt-delay-row').hidden = settings.mode === 'vad';
    $('#vad-mark').style.left = `${settings.threshold / 30 * 100}%`;
    $('#key-list').innerHTML = Object.entries(keyLabels).map(([id, label]) => {
      const action = esc(tr(label));
      const key = esc(capturing === id ? tr('app.key.capture') : keyName(settings.keys[id]));
      return `<div class="key-row"><span class="truncate" title="${action}">${action}</span><button type="button" class="key-capture truncate ${capturing === id ? 'waiting' : ''}" data-capture="${id}" title="${key}">${key}</button><button type="button" class="text-button" data-reset="${id}">${tr('app.key.reset')}</button></div>`;
    }).join('');
  }
  $('#settings-form').oninput = event => {
    const { name, value } = event.target;
    // 悬浮窗总开关没有 name,由主文件自己处理(在这里重画会把还没打开浮窗的勾选复位)
    if (!name) return;
    // 界面语言:与顶栏、登录页的一键切换共用一套
    if (name === 'interfaceScale') return ctx.setScale(value);
    if (name === 'language') return ctx.setLanguage(value);
    // 明暗主题:与顶栏的切换按钮共用一份设置
    if (name === 'theme') {
      localStorage.setItem('echo-theme', value);
      return ctx.applyTheme(value);
    }
    if (name === 'mode') {
      // 换说话方式:正在说的(含语音保持中的)立即停
      stopTalk();
      settings.mode = value;
    }
    if (name === 'threshold') settings.threshold = Number(value);
    if (name === 'pttDelay') settings.pttDelay = Number(value);
    if (name === 'autoMic') settings.autoMic = event.target.checked;
    // 拖动即生效:麦克风音量热更新给门控节点,输出音量重算各路收听音量
    if (name === 'micGain') voice.setMicGain((settings.micGain = Number(value)) / 100);
    if (name === 'outputVolume') voice.setMasterVolume((settings.outputVolume = Number(value)) / 100);
    if (name === 'channelSounds') settings.channelSounds = event.target.checked;
    if (name === 'voiceSounds') settings.voiceSounds = event.target.checked;
    if (name === 'ducking') voice.setDucking(settings.ducking = event.target.checked);
    if (name === 'keepAwake') voice.setKeepAwake(settings.keepAwake = event.target.checked);
    if (name === 'audioOut') {
      deviceRun++;
      seenSavedOutput = false;
      failedOutputId = '';
      settings.audioOut = value;
      voice.setOutput(value);
    }
    if (name === 'audioIn') settings.audioIn = value;
    if (Object.hasOwn(settings.noise, name) || name === 'audioIn') {
      if (name !== 'audioIn') settings.noise[name] = event.target.checked;
      if (voice.mic || voice.micOpening) reacquireMic();
    }
    if (name === 'overlay') {
      settings.overlay = value;
      renderPip();
    }
    // 悬浮窗外观:拖动或切换即推给桌面悬浮窗与网页置顶浮窗
    if (Object.hasOwn(overlayInputs, name) || name === 'overlayTheme') {
      settings.overlayStyle = { ...settings.overlayStyle, ...(name === 'overlayTheme' ? { theme: value } : { [overlayInputs[name][0]]: Number(value) }) };
      renderPip();
    }
    saveSettings();
    renderSettings();
    renderVoice();
  };
  $('#overlay-style-reset').onclick = () => {
    settings.overlayStyle = { ...overlayDefaults };
    saveSettings();
    renderSettings();
    renderPip();
  };
  $('#key-list').onclick = event => {
    const capture = event.target.closest('[data-capture]')?.dataset.capture;
    const reset = event.target.closest('[data-reset]')?.dataset.reset;
    if (capture) capturing = capturing === capture ? null : capture;
    if (reset) assignKey(reset, defaultKeys[reset]);
    renderSettings();
  };
  // 绑定新按键;与其他动作冲突时互换
  function assignKey(id, code) {
    const keys = { ...(ctx.requestedKeys || settings.keys) };
    const other = Object.keys(keys).find(key => keys[key] === code);
    if (other && other !== id) keys[other] = keys[id];
    keys[id] = code;
    capturing = null;
    if (desktop) requestKeys(keys);
    else {
      settings.keys = keys;
      saveSettings();
    }
    renderSettings();
    renderVoice();
  }
  window.addEventListener('keydown', event => {
    if (!capturing) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.code === 'Escape') {
      capturing = null;
      return renderSettings();
    }
    if (['Tab', 'Enter', 'NumpadEnter', 'Space'].includes(event.code)) return notify(tr('app.key.reserved'));
    assignKey(capturing, event.code);
  }, true);
  // 鼠标中键(1)与后退 / 前进键(3 / 4):这一下的松开与 auxclick 一并拦下,中键不开链接、侧键不后退 / 前进
  let captured = -1;
  window.addEventListener('mousedown', event => {
    captured = capturing && (event.button === 1 || event.button >= 3) ? event.button : -1;
    if (captured < 0) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    assignKey(capturing, `Mouse${event.button}`);
  }, true);
  for (const type of ['mouseup', 'auxclick']) window.addEventListener(type, event => { if (event.button === captured) event.preventDefault(); }, true);
  $('#settings-dialog').addEventListener('close', () => {
    capturing = null;
    voice.stopMicTest();
  });
  // 试麦:只在本机回放自己的声音(按钮文字随 voice.micTesting 在 renderVoice 里切换);重新采集麦克风时试麦不中断(见 voice.releaseMic)
  const startMicTest = () => voice.startMicTest(settings.noise, settings.audioIn);
  $('#mic-test-toggle').onclick = () => {
    if (voice.micTesting) return voice.stopMicTest();
    startMicTest().catch(error => micError(error, startMicTest));
  };

  // ===== 无法访问麦克风:开麦被拒时按桌面端 / Android App / 浏览器给恢复步骤与按钮,代替一闪而过的轻提示 =====
  // 「重试开麦」重做被拒的那一步(开麦或试麦),成功就关掉;仍被拒时在弹窗里说明
  const micDialog = $('#mic-dialog');
  const micSteps = {
    desktop: ['app.mic.desktop1', 'app.mic.desktop2', 'app.mic.retryStep'],
    mac: ['app.mic.mac1', 'app.mic.mac2', 'app.mic.retryStep'],
    android: ['app.mic.android1', 'app.mic.retryStep'],
    browser: ['app.mic.browser1', 'app.mic.browser2', 'app.mic.retryStep'],
  };
  const micBlocked = error => ['NotAllowedError', 'PermissionDeniedError'].includes(error.name);
  let micRetry;
  function openMicHelp(retry = () => voice.enableMic(settings.noise, settings.audioIn)) {
    const platform = desktop ? (/Mac/i.test(navigator.platform) ? 'mac' : 'desktop') : window.RallyVoxMobile ? 'android' : 'browser';
    micRetry = retry;
    setHtml($('#mic-steps'), micSteps[platform].map(key => `<li>${tr(key)}</li>`).join(''));
    $('#mic-fix').hidden = platform === 'browser';
    $('#mic-fix').textContent = tr(desktop ? 'app.mic.openSettings' : 'app.mic.allow');
    $('#mic-retry-failed').hidden = true;
    if (!micDialog.open) micDialog.showModal();
    renderMicPermission();
  }
  // 开麦失败:被拒弹引导,其他原因(没有麦克风、被别的程序占用等)照旧轻提示
  function micError(error, retry) {
    if (micBlocked(error)) openMicHelp(retry);
    else notify(error.message);
  }
  $('#mic-fix').onclick = () => {
    if (desktop) window.__TAURI__.core.invoke('open_mic_settings').catch(error => notify(String(error)));
    else window.RallyVoxMobile.requestMicPermission();
  };
  $('#mic-retry').onclick = async () => {
    try {
      await micRetry();
      micDialog.close();
      renderMicPermission();
    } catch (error) {
      if (micBlocked(error)) $('#mic-retry-failed').hidden = false;
      else {
        micDialog.close();
        notify(error.message);
      }
    }
  };
  // 个人设置里的麦克风权限状态:浏览器支持 permissions.query 才显示,不支持就整行隐藏;被拒绝时给恢复入口(重试即试麦)
  async function renderMicPermission() {
    const status = await navigator.permissions?.query({ name: 'microphone' }).catch(() => null);
    $('#mic-permission').hidden = !status;
    if (!status) return;
    $('#mic-permission').classList.toggle('denied', status.state === 'denied');
    $('#mic-permission span').textContent = tr(`app.mic.state.${status.state}`);
    $('#mic-permission-fix').hidden = status.state !== 'denied';
  }
  $('#mic-permission-fix').onclick = () => openMicHelp(startMicTest);

  async function reacquireMic() {
    const muted = voice.micMuted;
    stopTalk();
    voice.releaseMic();
    // 等待设备时仍记住闭麦意图,此时再手动换设备也会沿用它。
    voice.micMuted = muted;
    const pending = voice.enableMic(settings.noise, settings.audioIn);
    const epoch = voice.micEpoch;
    try {
      await pending;
    } catch (error) {
      if (epoch !== voice.micEpoch) return;
      voice.stopMicTest();
      if (epoch === voice.micEpoch) voice.releaseMic();
      return notify(error.message);
    }
    if (muted && epoch === voice.micEpoch) voice.muteMic();
  }

  // Windows 可能为同一次蓝牙切换同时报告断流和多次设备变化。
  let micRecoveryTimer;
  function scheduleMicRecovery() {
    clearTimeout(micRecoveryTimer);
    if (!voice.raw && !voice.micOpening) return;
    const epoch = voice.micEpoch;
    const timer = micRecoveryTimer = setTimeout(async () => {
      if (epoch !== voice.micEpoch) return;
      if (voice.micOpening) {
        // 插回可能发生在默认麦仍在打开时，等这次采集完成再判断。
        try { await voice.micPending; } catch { return; }
        if (timer !== micRecoveryTimer || epoch !== voice.micEpoch) return;
      }
      const raw = voice.raw;
      if (!raw) return;
      if (raw.readyState !== 'ended') {
        if (voice.mic?.readyState !== 'live') return;
        try {
          if (!await voice.inputNeedsRecovery(settings.audioIn)) return;
        } catch (error) {
          return notify(error.message);
        }
      }
      // 枚举期间可能又有设备事件,或用户已经离开、停试麦、手动换麦。
      if (timer !== micRecoveryTimer || voice.raw !== raw) return;
      if (voice.micTesting || (ctx.away() ? ctx.state.voice?.roomId : ctx.state.member?.room)) reacquireMic();
    }, 300);
  }
  voice.onMicEnded = scheduleMicRecovery;

  // 输入 / 输出设备:未授权麦克风时浏览器可能不给设备名,按序号显示;不支持切换输出设备的浏览器隐藏扬声器选项
  const canPickOutput = 'setSinkId' in HTMLMediaElement.prototype;
  $('#audio-out-field').hidden = !canPickOutput;
  let deviceRun = 0;
  let seenSavedOutput = false;
  let failedOutputId = '';
  async function scanDevices() {
    const run = ++deviceRun;
    const devices = await navigator.mediaDevices?.enumerateDevices().catch(() => []) || [];
    if (run === deviceRun) return devices;
  }
  async function syncOutputDevice(devices) {
    if (!canPickOutput || !settings.audioOut) return;
    devices ??= await scanDevices();
    if (!devices) return;
    const real = devices.filter(item => item.kind === 'audiooutput' && item.deviceId && !['default', 'communications'].includes(item.deviceId));
    if (real.some(item => item.deviceId === settings.audioOut)) {
      seenSavedOutput = true;
      if (failedOutputId !== settings.audioOut) voice.setOutput(settings.audioOut);
    } else if (real.length || seenSavedOutput) {
      voice.setOutput('');
    }
  }
  voice.onOutputFallback = id => { failedOutputId = id; };
  voice.onMicReady = () => {
    failedOutputId = '';
    syncOutputDevice();
  };
  syncOutputDevice();
  async function renderDevices() {
    const devices = await scanDevices();
    if (!devices) return;
    syncOutputDevice(devices);
    const fill = (select, kind, label, value) => {
      const list = devices.filter(item => item.kind === kind && item.deviceId && !['default', 'communications'].includes(item.deviceId));
      const def = devices.find(item => item.kind === kind && item.deviceId === 'default');
      // Chromium 的默认别名可能带「默认 -」或「Default -」前缀。
      const defaultName = (def?.groupId && list.find(item => item.groupId === def.groupId)?.label)
        || def?.label.replace(/^(?:\u9ed8\u8ba4|Default)\s*[-–—]\s*/i, '').trim();
      const defaultLabel = defaultName ? tr('app.voice.defaultDeviceNamed', { name: defaultName }) : tr('app.voice.defaultDevice');
      select.replaceChildren(new Option(defaultLabel, ''), ...list.map((item, index) => new Option(item.label || tr(label, { n: index + 1 }), item.deviceId)));
      select.value = list.some(item => item.deviceId === value) ? value : '';
    };
    const form = $('#settings-form');
    fill(form.elements.audioIn, 'audioinput', 'app.voice.micN', settings.audioIn);
    if (canPickOutput) fill(form.elements.audioOut, 'audiooutput', 'app.voice.speakerN', settings.audioOut);
  }
  navigator.mediaDevices?.addEventListener('devicechange', () => {
    failedOutputId = '';
    if ($('#settings-dialog').open) renderDevices();
    else syncOutputDevice();
    scheduleMicRecovery();
  });

  // ===== 站长管理(社区栏「+」上方的盾牌进入,只有站长看得到):打开或切分区时拉取全服概览,不走实时推送;关闭或失去站长身份时清空 =====
  // 4 个分区:概览与运维 / 网络与发信 / 全服策略 / 全部社区。每次重新拉取或清空都让 adminRun 加一,之前还在路上的结果作废
  let adminSection = 'overview';
  let adminRun = 0;
  let adminView = null;
  async function openAdmin(section = 'overview') {
    if (!ctx.state.superAdmin) return;
    adminSection = section;
    if (!$('#admin-dialog').open) $('#admin-dialog').showModal();
    renderAdminDialog();
    const run = ++adminRun;
    try {
      const view = await api('/api/admin/overview');
      if (run === adminRun && $('#admin-dialog').open) renderAdmin(view);
    } catch (error) {
      if (run === adminRun) notify(error.message);
    }
  }
  function clearAdmin() {
    adminRun++;
    adminView = null;
    for (const id of ['#admin-stats', '#admin-server', '#admin-sfu', '#admin-backup', '#admin-errors', '#admin-guild-list']) setHtml($(id), '');
    $('#admin-probe-result').hidden = true;
  }
  $('#admin-dialog').addEventListener('close', clearAdmin);
  // 每次重画都核对:站长身份没了(被收回、退出登录)立即关闭
  function renderAdminDialog() {
    if (!$('#admin-dialog').open) return;
    if (ctx.state.superAdmin) return showSection($('#admin-nav'), adminSection);
    $('#admin-dialog').close();
    if ($('#admin-transfer-dialog').open) $('#admin-transfer-dialog').close();
    if ($('#admin-domain-dialog').open) $('#admin-domain-dialog').close();
  }
  const sizeText = bytes => {
    const mb = bytes >= 1_048_576;
    return new Intl.NumberFormat(ctx.lang, { style: 'unit', unit: mb ? 'megabyte' : 'kilobyte', maximumFractionDigits: 1 }).format(bytes / (mb ? 1_048_576 : 1024));
  };
  // 键值行:[词条, 值, 是否告警色];整行说明用 <small>
  const kvHtml = rows => rows.map(([key, value, warn]) => `<span>${esc(tr(key))}</span><strong class="${warn ? 'admin-warn' : ''}">${esc(value)}</strong>`).join('');
  // 状态徽标:面板配置生效为主色,环境变量 / 未配置为灰,配置不完整为红
  function setBadge(el, info) {
    const key = info.partial ? 'app.admin.src.partial' : info.configured ? `app.admin.src.${info.source}` : 'app.admin.src.none';
    setText(el, tr(key));
    el.style.setProperty('--badge', info.partial ? 'var(--danger)' : info.configured && info.source === 'panel' ? 'var(--green)' : 'var(--muted)');
  }
  // 环境变量强制开启的开关:显示为勾选并置灰;邮箱验证在没配发信时置灰(已开着的仍可关掉)。
  // 发信与中继表单只回填面板保存的值(密码、密钥不回显,已保存时占位提示「留空不修改」);环境变量生效时表单留空,免得一保存就把环境变量的地址抄进面板
  function renderAdmin(view, saved) {
    adminView = view;
    const { stats, server, system, smtp, turn, sfu, backup, errors, guilds } = view;
    const time = new Intl.DateTimeFormat(ctx.lang, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    setHtml($('#admin-stats'), [['guilds', stats.guilds], ['users', stats.users], ['online', stats.online], ['inVoice', stats.inVoice]]
      .map(([key, value]) => `<div class="admin-stat"><strong>${value}</strong><small class="truncate">${tr(`app.admin.stat.${key}`)}</small></div>`).join(''));
    const serverRows = [['app.admin.server.version', `v${server.version}`], ['app.admin.server.build', server.build]];
    if (server.builtAt) serverRows.push(['app.admin.server.builtAt', new Date(server.builtAt).toLocaleString(ctx.lang)]);
    setHtml($('#admin-server'), kvHtml(serverRows));
    const sfuRows = [['app.admin.sfu.mode', tr(sfu.mode === 'sfu' ? 'app.admin.sfu.modeSfu' : 'app.admin.sfu.modeMesh')]];
    if (sfu.mode === 'sfu') sfuRows.push(['app.admin.sfu.status', sfu.running ? tr('app.admin.sfu.running') : tr('app.admin.sfu.down', { count: sfu.restarts }), !sfu.running],
      ['app.admin.sfu.workers', sfu.workers], ['app.admin.sfu.port', sfu.port], ['app.admin.sfu.slots', sfu.slots]);
    if (sfu.stats) sfuRows.push(['app.admin.sfu.traffic', tr('app.admin.sfu.trafficValue', { in: sfu.stats.inPps, out: sfu.stats.outPps, peers: sfu.stats.peers })]);
    setHtml($('#admin-sfu'), kvHtml(sfuRows) + (sfu.mode === 'mesh' ? `<small>${esc(tr('app.admin.sfu.meshHint'))}</small>` : '')
      + (sfu.localOnly ? `<small class="admin-warn">${esc(tr('app.admin.sfu.localOnly'))}</small>` : ''));
    const unreadable = backup.lastError === 'Cannot read backup directory';
    const latest = unreadable ? tr('app.admin.backup.unreadable') : backup.lastAt == null ? tr('app.admin.backup.never') : `${time.format(backup.lastAt)} · ${sizeText(backup.lastSize)}`;
    const backupRows = [['app.admin.backup.policy', backup.enabled ? tr('app.admin.backup.every', { hours: backup.intervalHours, keep: backup.keep }) : tr('app.admin.backup.off')],
      ['app.admin.backup.last', latest, unreadable]];
    if (backup.lastError && !unreadable) backupRows.push(['app.admin.backup.error', backup.lastError, true]);
    setHtml($('#admin-backup'), kvHtml(backupRows));
    setHtml($('#admin-errors'), errors.length ? errors.map(item => `<div class="ban-row"><div><strong class="truncate">${esc(tr(`app.admin.source.${item.source}`))} · ${time.format(item.at)}</strong><small>${esc(item.message)}</small></div></div>`).join('')
      : `<p class="empty">${tr('app.admin.errorsEmpty')}</p>`);
    // 网络与发信
    setBadge($('#admin-smtp-badge'), smtp);
    setTip($('#admin-smtp-badge'), smtp.configured ? `${smtp.host}:${smtp.port} · ${smtp.from}` : '');
    const mine = smtp.source === 'panel';
    refill($('#admin-smtp-config'), saved, mail => {
      mail.host.value = mine ? smtp.host : '';
      mail.port.value = mine ? smtp.port : 465;
      mail.secure.value = mine ? smtp.secure : '1';
      mail.user.value = mine ? smtp.user : '';
      mail.from.value = mine ? smtp.from : '';
      mail.pass.value = '';
      mail.pass.placeholder = mine && smtp.hasPass ? tr('app.admin.secretSaved') : '';
    });
    $('#admin-smtp-clear').hidden = !mine;
    $('#admin-smtp-form').hidden = !smtp.configured;
    setBadge($('#admin-turn-badge'), turn);
    refill($('#admin-turn-form'), saved, relay => {
      relay.urls.value = turn.source === 'panel' ? turn.urls.join('\n') : '';
      relay.urls.placeholder = turn.source === 'env' ? turn.urls.join('\n') : tr('ui.adminTurnUrlsHint');
      relay.secret.value = '';
      relay.secret.placeholder = turn.source === 'panel' && turn.hasSecret ? tr('app.admin.secretSaved') : '';
      relay.relayOnly.checked = turn.relayOnly;
    });
    $('#admin-turn-clear').hidden = turn.source !== 'panel' && turn.relayOnly === turn.envRelayOnly;
    // 全服策略
    const policy = $('#admin-system-form');
    refill(policy, saved, form => {
      form.siteName.value = system.siteName;
      form.baseDomain.value = system.panelBaseDomain;
      form.allowGuildSlug.checked = system.allowGuildSlug;
      form.allowUserCreateGuild.checked = system.allowUserCreateGuild || system.envAllowUserCreateGuild;
      form.maxGuildsPerUser.value = system.maxGuildsPerUser;
      form.requireEmailVerify.checked = system.requireEmailVerify || system.envRequireEmailVerify;
    });
    $('#admin-domain-env').hidden = !(system.envBaseDomain && !system.panelBaseDomain);
    setText($('#admin-domain-env'), tr('app.admin.baseDomainEnv', { domain: system.envBaseDomain }));
    policy.elements.allowUserCreateGuild.disabled = system.envAllowUserCreateGuild;
    $('#admin-create-env').hidden = !system.envAllowUserCreateGuild;
    policy.elements.requireEmailVerify.disabled = system.envRequireEmailVerify || (!smtp.configured && !system.requireEmailVerify);
    const hint = system.envRequireEmailVerify ? 'app.admin.verifyEnv' : smtp.configured ? '' : 'app.admin.verifyNeedsSmtp';
    $('#admin-verify-hint').hidden = !hint;
    setText($('#admin-verify-hint'), hint && tr(hint));
    // 全部社区:首字 / 标志、名称、频道号与所有者、人数、专属网址(点击复制);已加入的可「前往」,不止一个社区时可「解散」
    setHtml($('#admin-guild-list'), guilds.map(item => {
      const url = ctx.guildUrl(item.slug, system.baseDomain);
      const face = item.logo ? `<img src="/files/${esc(item.logo)}" alt="">` : esc([...item.name.trim()][0] || '#');
      const info = `${trh('app.guild.number', { number: item.number })} \xB7 ${item.ownerName ? trh('app.admin.owner', { name: item.ownerName }) : tr('app.admin.noOwner')}`;
      const counts = trh('app.admin.counts', { members: item.memberCount, online: item.onlineCount, voice: item.voiceCount });
      return `<div class="ban-row"><span class="admin-face" style="--gc:${esc(item.accent || '#0284c7')};--on-gc:${ctx.onAccent(item.accent)}">${face}</span>`
        + `<div><span class="admin-name"><strong class="truncate" title="${esc(item.name)}">${esc(item.name)}</strong></span>`
        + `<small class="truncate" title="${info}">${info}</small><small class="truncate admin-counts" title="${counts}">${counts}</small>`
        + `${url ? `<button class="text-button admin-url truncate" type="button" data-admin-url="${esc(url)}" title="${esc(tr('app.guild.urlCopy'))}">${esc(url)}</button>` : ''}</div>`
        + `${item.isMember ? `<button class="button" type="button" data-admin-go="${esc(item.id)}">${tr('app.admin.go')}</button>` : ''}`
        + `${item.memberCount > (item.ownerName ? 1 : 0) ? `<button class="button" type="button" data-admin-transfer="${esc(item.id)}">${tr('app.admin.transfer')}</button>` : ''}`
        + `<button class="button" type="button" data-admin-domain="${esc(item.id)}">${tr('app.admin.domain')}</button>`
        + `${guilds.length > 1 ? `<button class="button danger" type="button" data-admin-delete="${esc(item.id)}">${tr('app.admin.delete')}</button>` : ''}</div>`;
    }).join(''));
  }
  $('#admin-nav').onclick = event => {
    const section = event.target.closest('[data-section]')?.dataset.section;
    if (section) openAdmin(section);
  };
  // 站长面板的保存类请求:禁用按钮 → 请求 → 用回来的概览重画并提示。
  // 不用 bindForm:它在成功后 reset 表单,会把刚回填的已保存值清掉
  async function adminPost(button, path, payload, done) {
    button.disabled = true;
    try {
      const view = await api(path, payload);
      adminRun++;
      renderAdmin(view, button.form);
      notify(tr(done));
    } catch (error) {
      notify(error.message);
    } finally {
      button.disabled = false;
    }
  }
  // 全服策略:置灰(被环境变量强制、或没配发信)的开关不提交,服务端只改带了的项
  $('#admin-system-form').onsubmit = event => {
    event.preventDefault();
    const { siteName, baseDomain, allowGuildSlug, allowUserCreateGuild, maxGuildsPerUser, requireEmailVerify } = event.currentTarget.elements;
    adminPost(event.submitter, '/api/admin/system', { siteName: siteName.value, baseDomain: baseDomain.value, allowGuildSlug: allowGuildSlug.checked, maxGuildsPerUser: Number(maxGuildsPerUser.value),
      ...(!allowUserCreateGuild.disabled && { allowUserCreateGuild: allowUserCreateGuild.checked }), ...(!requireEmailVerify.disabled && { requireEmailVerify: requireEmailVerify.checked }) }, 'app.admin.saved');
  };
  // 语音 UDP 连通性自测(与开服向导共用)
  $('#admin-probe').onclick = event => ctx.runVoiceProbe(event.currentTarget, $('#admin-probe-result'), '/api/admin/voice-probe', {}, ctx.portRange(adminView?.sfu));
  // 发信预设:只填主机、端口与加密方式,账号与授权码由站长自己填
  $('#admin-smtp-presets').onclick = event => {
    const host = event.target.closest('[data-smtp-preset]')?.dataset.smtpPreset;
    if (!host) return;
    const mail = $('#admin-smtp-config').elements;
    mail.host.value = host;
    mail.port.value = 465;
    mail.secure.value = '1';
    mail.user.focus();
    notify(tr('app.admin.presetFilled', { host }));
  };
  // 密码 / 密钥留空不提交(服务端沿用已保存的)
  $('#admin-smtp-config').onsubmit = event => {
    event.preventDefault();
    const { host, port, secure, user, pass, from } = event.currentTarget.elements;
    adminPost(event.submitter, '/api/admin/smtp', { host: host.value, port: Number(port.value), secure: secure.value, user: user.value, from: from.value, ...(pass.value && { pass: pass.value }) }, 'app.admin.smtpSaved');
  };
  $('#admin-smtp-clear').onclick = event => adminPost(event.currentTarget, '/api/admin/smtp', { clear: true }, 'app.admin.envRestored');
  $('#admin-turn-form').onsubmit = event => {
    event.preventDefault();
    const { urls, secret, relayOnly } = event.currentTarget.elements;
    adminPost(event.submitter, '/api/admin/turn', { urls: urls.value, ...(secret.value && { secret: secret.value }), relayOnly: relayOnly.checked }, 'app.admin.turnSaved');
  };
  $('#admin-turn-clear').onclick = event => adminPost(event.currentTarget, '/api/admin/turn', { clear: true }, 'app.admin.envRestored');
  bindForm('#admin-smtp-form', async values => {
    await api('/api/admin/smtp-test', { to: values.to, lang: ctx.lang });
    notify(tr('app.admin.testSent', { email: values.to }));
  }, false);
  // 立即备份:成功后提示文件名与大小,重拉概览刷新备份卡片;下载快照是普通的下载链接,不离开页面
  $('#admin-backup-now').onclick = async event => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
      const result = await api('/api/admin/backup-now', {});
      notify(tr('app.admin.backup.done', { file: result.file, size: sizeText(result.size) }));
      openAdmin('overview');
    } catch (error) {
      notify(error.message);
    } finally {
      button.disabled = false;
    }
  };
  // 前往:关掉站长管理、切到该社区;解散:走共用危险确认框,成功后原地刷新全服列表
  $('#admin-guild-list').onclick = async event => {
    const go = event.target.closest('[data-admin-go]')?.dataset.adminGo;
    if (go) {
      $('#admin-dialog').close();
      return ctx.switchGuild(go);
    }
    const url = event.target.closest('[data-admin-url]')?.dataset.adminUrl;
    if (url) return copyText(url, tr('app.guild.urlCopied'));
    const moving = adminView?.guilds.find(entry => entry.id === event.target.closest('[data-admin-transfer]')?.dataset.adminTransfer);
    if (moving) return openTransfer(moving);
    const naming = adminView?.guilds.find(entry => entry.id === event.target.closest('[data-admin-domain]')?.dataset.adminDomain);
    if (naming) return openDomain(naming);
    const item = adminView?.guilds.find(entry => entry.id === event.target.closest('[data-admin-delete]')?.dataset.adminDelete);
    if (!item || !await ctx.confirmBox(tr('app.guilds.deleteConfirm', { name: item.name }), { danger: true, confirmText: item.name })) return;
    try {
      await api('/api/guilds/delete', { guild: item.id });
      notify(tr('app.guilds.deleted', { name: item.name }));
      if ($('#admin-dialog').open) openAdmin('guilds');
    } catch (error) {
      notify(error.message);
    }
  };
  // 移交紫马:拉该社区的成员清单(不走实时推送),下拉里排除当前所有者;提交前再走危险确认,成功后关弹窗并原地刷新全部社区
  let transfer = null;
  async function openTransfer(item) {
    try {
      const { members } = await api(`/api/admin/guild-members?guild=${encodeURIComponent(item.id)}`);
      transfer = { item, members };
      setText($('#admin-transfer-info'), `${item.name} · ${item.ownerName ? tr('app.admin.owner', { name: item.ownerName }) : tr('app.admin.noOwner')}`);
      $('#admin-transfer-form').elements.member.replaceChildren(...members.filter(member => member.role !== 'owner')
        .map(member => new Option(`${member.name}${member.username ? ` (@${member.username})` : ''} · ${tr(roles[member.role].short)}`, member.id)));
      trackForm($('#admin-transfer-form'));
      $('#admin-transfer-dialog').showModal();
    } catch (error) {
      notify(error.message);
    }
  }
  $('#admin-transfer-form').onsubmit = async event => {
    event.preventDefault();
    const button = event.submitter;
    const { item, members } = transfer;
    const member = members.find(entry => entry.id === event.currentTarget.elements.member.value);
    if (!await ctx.confirmBox(tr('app.admin.transferConfirm', { guild: item.name, name: member.name }), { danger: true, confirmText: member.name })) return;
    button.disabled = true;
    try {
      await api('/api/guilds/transfer', { guild: item.id, member: member.id });
      $('#admin-transfer-dialog').close();
      notify(tr('app.admin.transferred', { guild: item.name, name: member.name }));
      if ($('#admin-dialog').open) openAdmin('guilds');
    } catch (error) {
      notify(error.message);
    } finally {
      button.disabled = false;
    }
  };

  // 频道号与域名:站长给任意社区改 8 位频道号、设置 / 清空前缀与独立门户,输入时实时预览网址;保存后关弹窗并原地刷新全部社区
  let domainGuild = null;
  const domainForm = $('#admin-domain-form');
  function previewDomain() {
    $('#admin-domain-url').value = ctx.guildUrl(domainForm.elements.slug.value.trim().toLowerCase(), adminView.system.baseDomain);
  }
  function openDomain(item) {
    domainGuild = item;
    setText($('#admin-domain-info'), `${item.name} · ${tr('app.guild.number', { number: item.number })}`);
    domainForm.elements.number.value = item.number;
    domainForm.elements.slug.value = item.slug;
    domainForm.elements.standalone.checked = item.standalone;
    previewDomain();
    trackForm(domainForm);
    $('#admin-domain-dialog').showModal();
  }
  domainForm.elements.slug.oninput = previewDomain;
  domainForm.onsubmit = async event => {
    event.preventDefault();
    const button = event.submitter;
    const { number, slug, standalone } = domainForm.elements;
    button.disabled = true;
    try {
      const view = await api('/api/admin/guild-domain', { guild: domainGuild.id, number: number.value.trim(), slug: slug.value, standalone: standalone.checked && Boolean(slug.value.trim()) });
      $('#admin-domain-dialog').close();
      adminRun++;
      renderAdmin(view);
      notify(tr('app.admin.domainSaved', { guild: domainGuild.name }));
    } catch (error) {
      notify(error.message);
    } finally {
      button.disabled = false;
    }
  };

  return {
    renderBans, renderLogs, formatModLog, renderGuild, openShare, applyAccent, defaultInvite, createAndCopyInvite, renderInvites, openChannelDialog,
      openRoomSettings, positionProfile, renderProfileVoice, eveRow, showResetPassword, openRoleDialog, renderSettings, renderAccents,
    openGuildSettings, renderGuildHub, openUserSettings, openAdmin, renderAdminDialog, openMemberGroups, micError,
  };
}
