// 外部集成:社区设置中心的「游戏集成」(游戏插件清单与 EVE 配置面板)与外部接口令牌、账号与安全里的 EVE 角色、SSO 跳回提示
import { roles } from '../model.js';
import { setHtml } from '../overlay-view.js';

export function initIntegrations(ctx) {
  const {
    $, esc, tr, trh, api, notify, rooms, setText, copyText, bindForm, eveRow,
  } = ctx;

  // 账号与安全:本人绑定的 EVE 角色,可设为主角色、解绑、添加小号
  function renderAccountEve() {
    const list = (ctx.state.account?.identities || []).filter(item => item.provider === 'eve');
    $('#account-eve').hidden = !ctx.state.guild?.eveLogin && !list.length;
    const button = (action, id, label) => `<button class="text-button" type="button" data-eve-account="${action}" data-id="${esc(id)}">${label}</button>`;
    setHtml($('#account-eve-list'), list.length ? list.map(item => eveRow(item, `${item.main ? '' : button('set-main', item.id, tr('app.eve.setMain'))}${button('unbind', item.id, tr('app.eve.unbind'))}`)).join('') : `<p class="empty">${tr('app.eve.none')}</p>`);
  }
  $('#account-eve-list').onclick = async event => {
    const target = event.target.closest('[data-eve-account]');
    if (!target) return;
    const { eveAccount: action, id } = target.dataset;
    if (action === 'unbind' && !await ctx.confirmBox(tr('app.eve.unbindConfirm'), { danger: true })) return;
    try {
      await api('/api/account/eve', { action, id });
    } catch (error) {
      notify(error.message);
    }
  };
  // SSO 跳回:#eve=bound / #eve_err=原因
  {
    const params = new URLSearchParams(location.hash.slice(1));
    const result = params.get('eve_err') || params.get('eve');
    if (result) {
      // 只认已知结果码,其余按验证失败提示,不显示裸词条名
      const known = ['bound', 'state', 'sso', 'boundOther', 'banned', 'left', 'externalOnly', 'notAllowed', 'memberLimit', 'disabled', 'locked'];
      setTimeout(() => notify(tr(`app.eve.result.${known.includes(result) ? result : 'sso'}`)), 0);
      history.replaceState(null, '', location.pathname);
    }
  }

  // 外部接口令牌(频道所有者与站长):列表只有前缀,明文只在创建后显示一次
  function renderBotTokens() {
    if (!$('#guild-dialog').open) return;
    $('#bot-token-section').hidden = !ctx.state.botTokens;
    // 不是频道所有者或站长(含被降级、移交)时隐藏整块,并清掉令牌列表与刚生成的明文,不留旧数据在屏幕上
    if (!ctx.state.botTokens) {
      setHtml($('#bot-token-list'), '');
      $('#bot-token-value').value = '';
      $('#bot-token-new').hidden = true;
      return;
    }
    const date = new Intl.DateTimeFormat(ctx.lang, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    setHtml($('#bot-token-list'), ctx.state.botTokens.length ? ctx.state.botTokens.map(item => {
      const used = item.lastUsedAt ? tr('app.bot.used', { date: date.format(item.lastUsedAt) }) : tr('app.bot.unused');
      const summary = trh('app.bot.summary', { by: item.by, date: date.format(item.createdAt), used });
      return `<div class="ban-row"><div><strong class="truncate" title="${esc(item.name)}">${esc(item.name)} · ${esc(item.prefix)}…</strong><small class="bot-scopes">${item.scopes.map(scope => `<span class="badge" style="--badge:var(--green)">${tr(`app.bot.scope.${scope}`)}</span>`).join('')}</small><small class="truncate" title="${summary}">${summary}</small></div><button class="button" type="button" data-bot-revoke="${esc(item.id)}">${tr('app.bot.revoke')}</button></div>`;
    }).join('') : `<p class="empty">${tr('app.bot.empty')}</p>`);
  }
  // 关闭社区设置中心即清掉令牌明文,游戏配置面板也收回列表态
  $('#guild-dialog').addEventListener('close', () => {
    $('#bot-token-value').value = '';
    $('#bot-token-new').hidden = true;
    closeGameConfig();
  });
  bindForm('#bot-token-form', async values => {
    const scopes = ['members:read', 'members:write', 'alerts:write', 'ops:read', 'audit:read'].filter(scope => values[scope] === 'on');
    if (!scopes.length) throw new Error(tr('app.bot.pickScope'));
    const { token } = await api('/api/bot-tokens', { name: values.name, scopes });
    $('#bot-token-value').value = token;
    $('#bot-token-new').hidden = false;
  }, false);
  $('#bot-token-copy').onclick = () => copyText($('#bot-token-value').value, tr('app.bot.copied'));
  $('#bot-token-list').onclick = async event => {
    const id = event.target.closest('[data-bot-revoke]')?.dataset.botRevoke;
    const item = id && ctx.state.botTokens.find(entry => entry.id === id);
    if (item && await ctx.confirmBox(tr('app.bot.revokeConfirm', { name: item.name }), { danger: true })) api('/api/bot-tokens', { revoke: id }).catch(error => notify(error.message));
  };

  // ===== EVE 集成设置(频道所有者与站长) =====
  let eveDraft;
  const eveRoles = ['member', 'vip', 'guest'];
  const roleOptions = (list, value) => list.map(role => `<option value="${role}"${role === value ? ' selected' : ''}>${ctx.roleLabel(role)}</option>`).join('');
  const eveMain = () => ctx.state.account?.identities?.find(item => item.provider === 'eve' && item.main);
  function openEve() {
    const cfg = ctx.state.plugins.eve;
    eveDraft = structuredClone(cfg);
    const form = $('#eve-form');
    for (const name of ['enabled', 'protectAdmins', 'syncNickname', 'allowSameAlliance']) form.elements[name].checked = cfg[name];
    for (const name of ['clientId', 'authority', 'scopeMode', 'unmatched', 'onLeave']) form.elements[name].value = cfg[name];
    form.elements.clientSecret.value = '';
    form.elements.clientSecret.placeholder = cfg.hasSecret ? tr('app.eve.secretSet') : '';
    $('#eve-callback').value = `${location.origin}/api/auth/eve/callback`;
    $('#eve-primary-query').value = $('#eve-add-query').value = '';
    renderEve();
    ctx.trackForm(form, () => eveDraft);
    $('#game-list').hidden = true;
    $('#game-config').hidden = false;
    $('#game-config').closest('.hub-body').scrollTop = 0;
  }
  function renderEve() {
    const form = $('#eve-form');
    const mode = form.elements.scopeMode.value;
    const external = form.elements.authority.value === 'external';
    // 外部接管时收起规则与策略,只留说明
    $('#eve-rules').hidden = $('#eve-policy').hidden = external;
    $('#eve-external-hint').hidden = !external;
    setText($('#eve-primary-title'), tr(mode === 'corp' ? 'app.eve.primaryCorp' : 'app.eve.primaryAlliance'));
    setText($('#eve-rules-title'), tr(mode === 'corp' ? 'app.eve.extraRules' : 'app.eve.allianceRules'));
    const primary = eveDraft.primary?.type === mode ? eveDraft.primary : null;
    setText($('#eve-primary-name'), primary ? `[${primary.ticker}] ${primary.name}` : tr('app.eve.notSet'));
    $('#eve-primary-role').innerHTML = roleOptions(eveRoles, primary?.role || 'member');
    $('#eve-same-alliance').hidden = mode !== 'corp';
    setText($('#eve-same-label'), tr('app.eve.sameAlliance', { name: eveDraft.primaryAllianceName || '-' }));
    form.elements.sameAllianceRole.innerHTML = roleOptions(eveRoles, eveDraft.sameAllianceRole);
    const main = eveMain();
    const mine = $('#eve-mine');
    setText(mine, tr(mode === 'corp' ? 'app.eve.myCorp' : 'app.eve.myAlliance'));
    mine.disabled = !main || (mode === 'alliance' && !main.allianceId);
    const tops = rooms().filter(room => !room.parent);
    setHtml($('#eve-rule-list'), eveDraft.rules.length ? eveDraft.rules.map((rule, index) => `<div class="eve-item${rule.role === 'ca' ? ' scoped' : ''}">
    <span class="truncate" title="${esc(rule.name)}">${esc(`${tr(rule.type === 'corp' ? 'ui.eveCorp' : 'ui.eveAlliance')} · [${rule.ticker}] ${rule.name}`)}</span>
    <select data-rule-role="${index}" aria-label="${tr('app.eve.ruleRole')}">${roleOptions([...eveRoles, 'ca'], rule.role)}</select>
    ${rule.role === 'ca' ? `<select data-rule-scope="${index}" aria-label="${tr('app.eve.ruleScope')}">${tops.map(room => `<option value="${esc(room.id)}"${room.id === rule.scope ? ' selected' : ''}>${esc(room.name)}</option>`).join('')}</select>` : ''}
    <button class="ghost-icon" type="button" data-rule-remove="${index}" title="${tr('app.eve.remove')}" aria-label="${tr('app.eve.remove')}"><svg aria-hidden="true"><use href="#i-win-close"/></svg></button></div>`).join('') : `<p class="empty">${tr('app.eve.noRules')}</p>`);
    const sample = main || { corpTicker: 'CORP', name: 'PilotName' };
    setText($('#eve-preview'), form.elements.syncNickname.checked ? tr('app.eve.preview', { name: `[${sample.corpTicker}] ${sample.name}` }) : '');
  }
  // 配置面板收回列表态:清掉草稿与表单里的配置(含被降级、换社区、关闭设置中心时),不留旧值
  function closeGameConfig() {
    eveDraft = undefined;
    $('#eve-form').reset();
    ctx.trackForm($('#eve-form'));
    $('#game-config').hidden = true;
    $('#game-list').hidden = false;
  }
  $('#game-back').onclick = async () => {
    if (await ctx.canDiscard($('#eve-form'))) closeGameConfig();
  };

  // ===== 游戏插件清单(声明式):每款游戏一张卡片,点「配置」在内容区就地换成它的配置面板;接第二款游戏时在这里加一项 =====
  const GAME_PLUGINS = [{
    id: 'eve', name: 'EVE Online', description: 'app.games.eveDesc', open: openEve,
    // 卡片摘要:当前模式下的主军团 / 主联盟
    summary: cfg => {
      const primary = cfg.primary?.type === cfg.scopeMode ? cfg.primary : null;
      return `${tr(cfg.scopeMode === 'corp' ? 'app.eve.primaryCorp' : 'app.eve.primaryAlliance')} · ${primary ? `[${primary.ticker}] ${primary.name}` : tr('app.eve.notSet')}`;
    },
  }];
  function renderGames() {
    const plugins = ctx.state.plugins;
    setHtml($('#game-list'), plugins ? GAME_PLUGINS.map(game => {
      const cfg = plugins[game.id];
      const summary = esc(game.summary(cfg));
      return `<article class="game-card"><div class="game-head"><strong class="truncate">${esc(game.name)}</strong><span class="badge" style="--badge:var(${cfg.enabled ? '--green' : '--muted'})">${tr(cfg.enabled ? 'app.games.on' : 'app.games.off')}</span></div>
      <small>${tr(game.description)}</small><small class="truncate" title="${summary}">${summary}</small>
      <button class="button" type="button" data-game="${game.id}">${tr('app.games.configure')}</button></article>`;
    }).join('') : '');
  }
  $('#game-list').onclick = event => {
    const id = event.target.closest('[data-game]')?.dataset.game;
    if (id) GAME_PLUGINS.find(game => game.id === id).open();
  };
  $('#eve-form').oninput = event => {
    const { dataset, value } = event.target;
    if (dataset.ruleRole) {
      const rule = eveDraft.rules[dataset.ruleRole];
      rule.role = value;
      if (value === 'ca') rule.scope = rooms().find(room => !room.parent).id;
      else delete rule.scope;
    }
    if (dataset.ruleScope) eveDraft.rules[dataset.ruleScope].scope = value;
    if (event.target.id === 'eve-primary-role' && eveDraft.primary) eveDraft.primary.role = value;
    if (event.target.name === 'sameAllianceRole') eveDraft.sameAllianceRole = value;
    if (!['clientId', 'clientSecret'].includes(event.target.name) && !event.target.id.endsWith('-query')) renderEve();
  };
  // 设为主军团 / 主联盟(军团模式顺带记下其所属联盟,供「允许同联盟」使用)
  function setPrimary(found) {
    eveDraft.primary = { type: found.type, id: found.id, name: found.name, ticker: found.ticker, role: $('#eve-primary-role').value };
    if (found.type === 'corp') Object.assign(eveDraft, { primaryAllianceId: found.allianceId, primaryAllianceName: found.allianceName });
    renderEve();
  }
  $('#eve-form').onclick = async event => {
    const target = event.target.closest('button');
    if (!target) return;
    const mode = $('#eve-form').elements.scopeMode.value;
    try {
      if (target.dataset.eveResolve === 'primary') {
        const query = $('#eve-primary-query').value.trim();
        // 空着就点:把焦点放回输入框,提示先填名称或 ID
        if (!query) return $('#eve-primary-query').focus();
        setPrimary(await api('/api/plugins/eve/resolve', { type: mode, query }));
      } else if (target.dataset.eveResolve === 'rule') {
        const query = $('#eve-add-query').value.trim();
        if (!query) return $('#eve-add-query').focus();
        const found = await api('/api/plugins/eve/resolve', { type: $('#eve-add-type').value, query });
        if (!eveDraft.rules.some(rule => rule.type === found.type && rule.id === found.id)) eveDraft.rules.push({ type: found.type, id: found.id, name: found.name, ticker: found.ticker, role: 'vip' });
        $('#eve-add-query').value = '';
        renderEve();
      } else if (target.id === 'eve-mine') {
        const main = eveMain();
        setPrimary(mode === 'corp'
          ? { type: 'corp', id: main.corpId, name: main.corpName, ticker: main.corpTicker, allianceId: main.allianceId, allianceName: main.allianceName }
          : { type: 'alliance', id: main.allianceId, name: main.allianceName, ticker: main.allianceTicker });
      } else if (target.dataset.ruleRemove) {
        eveDraft.rules.splice(Number(target.dataset.ruleRemove), 1);
        renderEve();
      } else if (target.id === 'eve-callback-copy') {
        copyText($('#eve-callback').value, tr('app.eve.copied'));
      } else if (target.id === 'eve-sync') {
        notify(tr('app.eve.synced', await api('/api/plugins/eve/sync', {})));
      }
    } catch (error) {
      notify(error.message);
    }
  };
  bindForm('#eve-form', async values => {
    const primary = eveDraft.primary?.type === values.scopeMode ? eveDraft.primary : null;
    await api('/api/plugins/eve', {
      enabled: values.enabled === 'on', clientId: values.clientId, clientSecret: values.clientSecret, authority: values.authority, scopeMode: values.scopeMode, primary,
      allowSameAlliance: values.allowSameAlliance === 'on', sameAllianceRole: eveDraft.sameAllianceRole, primaryAllianceId: eveDraft.primaryAllianceId, primaryAllianceName: eveDraft.primaryAllianceName,
      rules: eveDraft.rules, unmatched: values.unmatched, onLeave: values.onLeave, syncNickname: values.syncNickname === 'on', protectAdmins: values.protectAdmins === 'on',
    });
    notify(tr('app.eve.saved'));
  });


  return {
    renderAccountEve, renderBotTokens, renderGames, closeGameConfig,
  };
}
