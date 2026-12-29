// 聊天输入:公屏 / 私聊输入框、回复草稿、图片压缩与上传、@ 补全、表情回应与删除、消息就地更新
import { manages } from '../model.js';

export function initComposer(ctx) {
  const {
    $, esc, tr, trh, older, api, notify, rooms, members, avatar, fullName, nameHtml, icon, renderTree, reactionEmojis, everyonePattern, renderMessages,
      renderDmDot, renderDm, needMember, bindForm,
  } = ctx;

  // ===== 聊天输入:回复、图片、@ 补全、表情回应 =====
  // 输入框只展示当前草稿，切换目标时保留原草稿及其正在进行的上传、发送。
  const roomDrafts = new Map();
  const peerDrafts = new Map();
  const composers = {
    chat: { form: $('#chat-form'), list: $('#messages'), drafts: roomDrafts },
    dm: { form: $('#dm-form'), list: $('#dm-messages'), drafts: peerDrafts },
  };
  const composerOf = node => (node.closest('#dm-dialog') ? composers.dm : composers.chat);
  function switchDraft(composer, id) {
    const { drafts, form } = composer;
    if (!drafts.has(id)) drafts.set(id, { text: '', textVersion: 0, reply: null, mentions: new Set(), image: null });
    composer.draft = drafts.get(id);
    form.elements.text.value = composer.draft.text;
    if (composer === composers.chat) {
      closeMentions();
    }
    renderDraft(composer);
    composer.fit();
  }
  function resetDrafts(includeDm = true) {
    for (const drafts of includeDm ? [roomDrafts, peerDrafts] : [roomDrafts]) {
      for (const draft of drafts.values()) clearImage(draft);
      drafts.clear();
    }
    switchDraft(composers.chat, ctx.selected);
    if (includeDm) switchDraft(composers.dm, ctx.dm?.peer);
  }
  const findMessage = id => [...(ctx.state.messages || []), ...[...older.values()].flat(), ...(ctx.dm?.messages || [])].find(item => item.id === id);

  function renderDraft(composer) {
    const { draft, form } = composer;
    const bar = form.querySelector('.draft-bar');
    const parts = [];
    if (draft.reply) {
      const author = members().find(member => member.id === draft.reply.author)?.name || tr('app.member.left');
      parts.push(`<span class="draft-reply">${icon('reply')}<span class="truncate" title="${esc(author)}">${trh('app.chat.replyingTo', { name: author })}${draft.reply.text ? ` \xB7 ${esc([...draft.reply.text].slice(0, 40).join(''))}` : ''}</span><button class="ghost-icon" type="button" data-draft-clear="reply" title="${tr('ui.cancel')}" aria-label="${tr('ui.cancel')}"><svg aria-hidden="true"><use href="#i-win-close"/></svg></button></span>`);
    }
    const { image } = draft;
    if (image) {
      parts.push(`<span class="draft-image${image.uploading ? ' uploading' : ''}"><img src="${image.preview}" alt=""><small>${tr(image.uploading ? 'app.chat.uploading' : 'app.chat.imageReady')}</small><button class="ghost-icon" type="button" data-draft-clear="image" title="${tr('ui.cancel')}" aria-label="${tr('ui.cancel')}"><svg aria-hidden="true"><use href="#i-win-close"/></svg></button></span>`);
    }
    bar.toggleAttribute('hidden', !parts.length);
    bar.innerHTML = parts.join('');
  }

  function clearImage(draft) {
    if (draft.image) URL.revokeObjectURL(draft.image.preview);
    draft.image = null;
  }

  // 压缩:最长边 1600px 转 WebP;GIF 保留动图原样;仍超 500KB 就降质量、再缩小
  async function compressImage(file) {
    const limit = 500 * 1024;
    const toData = blob => new Promise(done => { const reader = new FileReader(); reader.onload = () => done(reader.result); reader.readAsDataURL(blob); });
    if (file.type === 'image/gif') {
      if (file.size > limit) throw new Error(tr('app.chat.imageTooLarge'));
      return toData(file);
    }
    const bitmap = await createImageBitmap(file);
    for (const [side, quality] of [[1600, 0.82], [1600, 0.6], [1200, 0.6], [900, 0.5]]) {
      const scale = Math.min(1, side / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(bitmap.width * scale);
      canvas.height = Math.round(bitmap.height * scale);
      canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise(done => canvas.toBlob(done, 'image/webp', quality));
      if (blob.size <= limit) {
        bitmap.close();
        return toData(blob);
      }
    }
    bitmap.close();
    throw new Error(tr('app.chat.imageTooLarge'));
  }

  async function attachImage(composer, file) {
    if (!file?.type.startsWith('image/') || !needMember()) return;
    const { draft } = composer;
    clearImage(draft);
    const preview = URL.createObjectURL(file);
    const token = Symbol();
    draft.image = { token, preview, file: null, uploading: true, submitting: false };
    renderDraft(composer);
    try {
      const data = await compressImage(file);
      if (draft.image?.token !== token) return;
      const { file: id } = await api('/api/upload', { purpose: 'chat', data });
      if (draft.image?.token !== token) return;
      draft.image.file = id;
      draft.image.uploading = false;
    } catch (error) {
      if (draft.image?.token !== token) return;
      clearImage(draft);
      notify(error.message);
    }
    if (composer.draft === draft) renderDraft(composer);
  }

  for (const composer of Object.values(composers)) {
    const { form } = composer;
    form.querySelector('[data-attach]').onclick = () => form.querySelector('.attach-file').click();
    form.querySelector('.attach-file').onchange = event => {
      attachImage(composer, event.target.files[0]);
      event.target.value = '';
    };
    // 粘贴截图、拖入图片
    form.elements.text.addEventListener('paste', event => {
      const file = [...event.clipboardData.files].find(item => item.type.startsWith('image/'));
      if (!file) return;
      event.preventDefault();
      attachImage(composer, file);
    });
    composer.list.addEventListener('dragover', event => { if ([...event.dataTransfer.types].includes('Files')) event.preventDefault(); });
    composer.list.addEventListener('drop', event => {
      const file = [...event.dataTransfer.files].find(item => item.type.startsWith('image/'));
      if (!file) return;
      event.preventDefault();
      attachImage(composer, file);
    });
    form.querySelector('.draft-bar').onclick = event => {
      const part = event.target.closest('[data-draft-clear]')?.dataset.draftClear;
      if (!part) return;
      if (part === 'image') clearImage(composer.draft);
      else composer.draft.reply = null;
      renderDraft(composer);
    };
  }

  // 回执只消费发出时的附件、引用和 @，文字按输入版本单独判断。
  async function send(composer) {
    if (!needMember()) return false;
    const { draft } = composer;
    const { text, textVersion, image } = draft;
    if (image?.uploading || image?.submitting) {
      notify(tr(image.uploading ? 'app.chat.uploading' : 'err.messageRate'));
      return false;
    }
    if (!text.trim() && !image) return false;
    const chat = composer === composers.chat;
    const target = chat ? ctx.selected : ctx.dm.peer;
    const accountId = ctx.state.account.id;
    const guildId = ctx.state.guild.id;
    const imageToken = image?.token;
    const replyId = draft.reply?.id;
    const mentions = [...draft.mentions].filter(id => text.includes(`@${members().find(member => member.id === id)?.name}`));
    const payload = { text, ...(image && { image: image.file }), ...(replyId && { replyTo: replyId }) };
    if (chat && mentions.length) payload.mentions = mentions;
    if (chat && everyonePattern.test(text)) payload.everyone = true;
    if (image) image.submitting = true;
    try {
      if (chat) await api('/api/message', { ...payload, room: target });
      else await api('/api/dm', { ...payload, to: target });
    } catch (error) {
      if (imageToken && draft.image?.token === imageToken) draft.image.submitting = false;
      throw error;
    }
    if (ctx.state.account?.id !== accountId || (chat && ctx.state.guild?.id !== guildId)) return false;
    if (imageToken && draft.image?.token === imageToken) clearImage(draft);
    if (replyId && draft.reply?.id === replyId) draft.reply = null;
    for (const id of mentions) draft.mentions.delete(id);
    const unchanged = draft.textVersion === textVersion;
    if (unchanged) draft.text = '';
    if (composer.draft !== draft) return false;
    if (unchanged) switchDraft(composer, target);
    else renderDraft(composer);
    ctx.typingSent = 0;
    return false;
  }
  bindForm('#chat-form', () => send(composers.chat));
  bindForm('#dm-form', () => send(composers.dm), false);

  // @ 补全(只在公屏):输入 @ 后列出成员,有权限时含「全体成员」
  const mentionPicker = $('#chat-form .mention-picker');
  let mentionState, blurTimer;
  function closeMentions() {
    clearTimeout(blurTimer);
    mentionState = undefined;
    mentionPicker.toggleAttribute('hidden', true);
  }
  function sameRange(found) {
    return found && mentionState && found.start === mentionState.start && found.query === mentionState.query;
  }
  function mentionQuery(input) {
    if (input.selectionEnd !== input.selectionStart) return;
    const before = input.value.slice(0, input.selectionStart);
    const match = before.match(/(?:^|\s)@([^\s@]{0,20})$/);
    return match && { query: match[1].toLowerCase(), start: before.length - match[1].length - 1 };
  }
  function renderMentionPicker() {
    const input = composers.chat.form.elements.text;
    const found = ctx.state.member && mentionQuery(input);
    if (!found) {
      return closeMentions();
    }
    const room = rooms().find(item => item.id === ctx.selected);
    const matchMention = member => [member.name, member.gameIdentity?.name, member.gameIdentity?.ticker].some(value => value?.toLowerCase().includes(found.query));
    const options = members().filter(member => member.id !== ctx.state.member.id && matchMention(member))
      .sort((a, b) => (b.online - a.online) || a.name.localeCompare(b.name)).slice(0, 8).map(member => ({ id: member.id, label: member.name, html: `${avatar(member)}<span class="truncate" title="${esc(fullName(member))}">${nameHtml(member, '', true)}</span>` }));
    const everyone = tr('app.chat.everyone');
    if (manages(ctx.state.member, room, rooms()) && everyone.toLowerCase().includes(found.query)) options.unshift({ id: '', label: everyone, html: `<span class="mention-all">@</span><span class="truncate">${esc(everyone)}</span>` });
    if (!options.length) {
      return closeMentions();
    }
    const index = sameRange(found) ? Math.min(mentionState.index, options.length - 1) : 0;
    mentionState = { ...found, options, index };
    mentionPicker.innerHTML = options.map((option, i) => `<button type="button" role="option" class="${i === index ? 'active' : ''}" aria-selected="${i === index}" data-mention-pick="${i}">${option.html}</button>`).join('');
    mentionPicker.toggleAttribute('hidden', false);
  }
  function pickMention(index) {
    const input = composers.chat.form.elements.text;
    if (!sameRange(mentionQuery(input)) || !mentionState.options[index]) return closeMentions();
    const option = mentionState.options[index];
    const tag = `@${option.label} `;
    input.value = input.value.slice(0, mentionState.start) + tag + input.value.slice(input.selectionStart);
    input.selectionStart = input.selectionEnd = mentionState.start + tag.length;
    if (option.id) composers.chat.draft.mentions.add(option.id);
    saveText(composers.chat);
    closeMentions();
    input.focus();
  }
  composers.chat.form.elements.text.addEventListener('input', renderMentionPicker);
  composers.chat.form.elements.text.addEventListener('keydown', event => {
    if (!mentionState || event.isComposing || event.keyCode === 229) return;
    if (!sameRange(mentionQuery(event.target))) return closeMentions();
    const count = mentionState.options.length;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      mentionState.index = (mentionState.index + (event.key === 'ArrowDown' ? 1 : count - 1)) % count;
      renderMentionPicker();
    } else if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault();
      pickMention(mentionState.index);
    }
  });
  const chatInput = composers.chat.form.elements.text;
  chatInput.addEventListener('compositionend', renderMentionPicker);
  chatInput.addEventListener('focus', () => clearTimeout(blurTimer));
  chatInput.addEventListener('blur', () => {
    clearTimeout(blurTimer);
    blurTimer = setTimeout(closeMentions, 150);
  });
  mentionPicker.addEventListener('mousedown', event => {
    const pick = event.target.closest('[data-mention-pick]');
    if (!pick) return;
    event.preventDefault();
    pickMention(Number(pick.dataset.mentionPick));
  });

  // 多行输入:Enter 发送,Shift+Enter 换行;高度随内容增长,超过约 5 行后滚动(须在 @ 补全的按键处理之后注册)
  function saveText(composer) {
    composer.draft.text = composer.form.elements.text.value;
    composer.draft.textVersion++;
    composer.fit();
  }
  for (const composer of Object.values(composers)) {
    const { form } = composer;
    const input = form.elements.text;
    composer.fit = () => {
      input.style.height = '';
      input.style.height = `${Math.min(input.scrollHeight + input.offsetHeight - input.clientHeight, 120)}px`;
    };
    input.addEventListener('input', () => saveText(composer));
    input.addEventListener('keydown', event => {
      if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;
      event.preventDefault();
      if (composer.draft.image?.submitting) return notify(tr('err.messageRate'));
      if (!form.querySelector('[type=submit]').disabled) form.requestSubmit();
    });
  }

  // 表情选择、回复、跳到原消息、看大图、点已有回应
  const reactPicker = $('#react-picker');
  reactPicker.innerHTML = reactionEmojis.map(emoji => `<button type="button" data-react-pick="${emoji}">${emoji}</button>`).join('');
  const react = (message, emoji) => api('/api/react', { message, emoji }).catch(error => notify(error.message));
  document.addEventListener('click', event => {
    const pick = event.target.closest('[data-react-pick]');
    if (pick) {
      react(reactPicker.dataset.message, pick.dataset.reactPick);
      return reactPicker.toggleAttribute('hidden', true);
    }
    if (!event.target.closest('[data-action="react-message"]')) reactPicker.toggleAttribute('hidden', true);
    const row = event.target.closest('.message[data-message]');
    if (!row) return;
    const id = row.dataset.message;
    const target = event.target;
    if (target.closest('[data-action="react-message"]')) {
      const rect = target.closest('button').getBoundingClientRect();
      reactPicker.dataset.message = id;
      reactPicker.toggleAttribute('hidden', false);
      reactPicker.style.left = `${Math.max(8, Math.min(rect.right - reactPicker.offsetWidth, innerWidth - reactPicker.offsetWidth - 8))}px`;
      reactPicker.style.top = `${Math.max(8, rect.top - reactPicker.offsetHeight - 6)}px`;
    } else if (target.closest('[data-action="delete-message"]')) {
      ctx.confirmBox(tr(row.dataset.author === ctx.state.member?.id ? 'app.chat.recallConfirm' : 'app.chat.deleteConfirm'), { danger: true }).then(ok => ok && api('/api/message-delete', { message: id }).catch(error => notify(error.message)));
    } else if (target.closest('[data-action="reply-message"]')) {
      const composer = composerOf(row);
      const message = findMessage(id);
      if (!message) return;
      composer.draft.reply = message;
      renderDraft(composer);
      composer.form.elements.text.focus();
    } else if (target.closest('[data-react]')) {
      react(id, target.closest('[data-react]').dataset.react);
    } else if (target.closest('[data-jump]')) {
      const original = row.parentElement.querySelector(`[data-message="${CSS.escape(target.closest('[data-jump]').dataset.jump)}"]`);
      if (!original) return notify(tr('app.chat.replyNotLoaded'));
      original.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
      original.classList.remove('flash');
      void original.offsetWidth;
      original.classList.add('flash');
      setTimeout(() => original.classList.remove('flash'), 1600);
    } else if (target.closest('[data-image]')) {
      const dialog = $('#image-dialog');
      dialog.querySelector('img').src = `/files/${target.closest('[data-image]').dataset.image}`;
      dialog.showModal();
    }
  });
  $('#image-dialog').onclick = event => { if (event.target === event.currentTarget || event.target.tagName === 'IMG') event.currentTarget.close(); };

  // 回应变化:近 50 条随增量推送,其余(历史、私聊)靠 message-update
  function updateMessage(message) {
    if (ctx.state.messages?.some(item => item.id === message.id)) ctx.state = { ...ctx.state, messages: ctx.state.messages.map(item => (item.id === message.id ? message : item)) };
    for (const [room, list] of older) {
      const index = list.findIndex(item => item.id === message.id);
      if (index !== -1) older.set(room, list.map(item => item.id === message.id ? message : item));
    }
    const index = ctx.dm?.messages.findIndex(item => item.id === message.id) ?? -1;
    if (index !== -1) {
      ctx.dm.messages[index] = message;
      renderDm(true);
    }
    renderMessages(true);
  }

  // 撤回 / 删除:从实时窗口、已翻出的历史、私聊窗口里移除,引用它的回复草稿一并清掉
  function removeMessage(id) {
    // 回复过它的消息:引用改为「原消息已删除」,不留原文
    const strip = list => list.filter(item => item.id !== id).map(item => (item.reply?.id === id ? { ...item, reply: { id, deleted: true } } : item));
    if (ctx.state.messages) ctx.state = { ...ctx.state, messages: strip(ctx.state.messages) };
    for (const [room, list] of older) older.set(room, strip(list));
    if (ctx.dm) ctx.dm.messages = strip(ctx.dm.messages);
    for (const composer of Object.values(composers)) {
      for (const draft of composer.drafts.values()) {
        if (draft.reply?.id !== id) continue;
        draft.reply = null;
        if (composer.draft === draft) renderDraft(composer);
      }
    }
    for (const [peer, last] of ctx.dmLast) if (last.id === id) ctx.dmLast.delete(peer);
    if (ctx.dm) renderDm(true);
    renderMessages(true);
    renderTree();
    renderDmDot();
  }

  // 图片加载后高度变化:原本贴底的公屏继续贴底
  for (const list of [$('#messages'), $('#dm-messages')]) {
    list.addEventListener('load', event => {
      if (event.target.tagName !== 'IMG') return;
      if (list.scrollHeight - list.clientHeight - list.scrollTop <= event.target.offsetHeight + 8) list.scrollTop = list.scrollHeight;
    }, true);
  }

  resetDrafts();
  return {
    composers, switchDraft, resetDrafts, updateMessage, removeMessage, closeMentions,
  };
}
