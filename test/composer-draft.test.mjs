import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { trh } from '../public/i18n.js';
import { initComposer } from '../public/app/composer.js';

// 接入真实的输入、选图和表单回调，手动控制请求完成顺序。
function setup(t) {
  const nodes = new Map();
  function $(key) {
    if (!nodes.has(key)) nodes.set(key, Object.assign(new EventTarget(), {
      value: '', style: {}, toggleAttribute() {}, querySelector: selector => $(key + ' ' + selector),
    }));
    return nodes.get(key);
  }
  globalThis.document = new EventTarget();
  globalThis.FileReader = class {
    readAsDataURL(file) { this.result = file.name; this.onload(); }
  };
  t.after(() => { delete globalThis.document; delete globalThis.FileReader; });
  const revoked = [], notices = [], requests = [];
  t.mock.method(URL, 'createObjectURL', file => 'blob:' + file.name);
  t.mock.method(URL, 'revokeObjectURL', url => revoked.push(url));
  for (const id of ['#chat-form', '#dm-form']) $(id).elements = { text: $(id + ' textarea') };
  const ctx = {
    $, selected: 'a', dm: { peer: 'b' }, state: { account: { id: 'me' }, guild: { id: 'g' } },
    tr: key => key, trh: trh.bind(null, 'en'), esc: text => text, icon: () => '', members: () => [{ id: 'b', name: 'Bob' }],
    reactionEmojis: [], everyonePattern: /@everyone/, needMember: () => ctx.online, online: true,
    notify: message => notices.push(message), bindForm: (id, send) => { $(id).send = send; },
    api(path, body) {
      const request = Promise.withResolvers();
      requests.push({ path, body, ...request });
      return request.promise;
    },
  };
  const { composers: { chat, dm }, switchDraft, resetDrafts } = initComposer(ctx);
  function type({ form }, value) {
    form.elements.text.value = value;
    form.elements.text.dispatchEvent(new Event('input'));
  }
  async function attach({ form }, name) {
    const input = form.querySelector('.attach-file');
    input.files = [{ name, type: 'image/gif', size: 1 }];
    input.onchange({ target: input });
    await setImmediate();
    assert.equal(requests.at(-1).path, '/api/upload');
    return requests.at(-1);
  }
  async function ready(composer, name) {
    (await attach(composer, name)).resolve({ file: name });
    await setImmediate();
    assert.equal(composer.draft.image.file, name);
  }
  return { ctx, chat, dm, switchDraft, resetDrafts, type, attach, ready, revoked, notices, requests };
}

test('频道切换隔离上传、回复和回执，回到原频道仍能发送就绪图片', async t => {
  const { ctx, chat, switchDraft, type, attach, requests, revoked } = setup(t);
  const upload = await attach(chat, 'A');
  type(chat, 'hello @Bob');
  chat.draft.mentions.add('b');
  chat.draft.reply = { id: 'r' };
  switchDraft(chat, ctx.selected = 'other');
  assert.equal(chat.form.elements.text.value, '');
  assert.equal(chat.draft.image, null);
  type(chat, 'other');
  upload.resolve({ file: 'A' });
  await setImmediate();
  const other = chat.form.send();
  assert.deepEqual(requests[1].body, { text: 'other', room: 'other' });
  requests[1].resolve();
  assert.equal(await other, false);
  switchDraft(chat, ctx.selected = 'a');
  assert.deepEqual(revoked, []);
  const first = chat.form.send();
  assert.deepEqual(requests[2].body, { room: 'a', text: 'hello @Bob', image: 'A', replyTo: 'r', mentions: ['b'] });
  switchDraft(chat, ctx.selected = 'other');
  type(chat, 'next');
  requests[2].resolve();
  assert.equal(await first, false);
  assert.equal(chat.form.elements.text.value, 'next');
  switchDraft(chat, ctx.selected = 'a');
  assert.equal(chat.form.elements.text.value, '');
  assert.equal(chat.draft.image, null);
  assert.equal(chat.draft.reply, null);
  assert.equal(chat.draft.mentions.size, 0);
  assert.deepEqual(revoked, ['blob:A']);
});

test('过期上传失败不提示也不解锁新图，取消后迟到的成功不复活预览', async t => {
  const { chat, type, attach, notices, requests, revoked } = setup(t);
  const old = await attach(chat, 'A');
  const current = await attach(chat, 'B');
  old.reject(new Error('stale'));
  await setImmediate();
  assert.deepEqual(notices, []);
  type(chat, 'pending');
  assert.equal(await chat.form.send(), false);
  assert.deepEqual(notices, ['app.chat.uploading']);
  assert.equal(requests.length, 2);
  assert.equal(chat.draft.image.uploading, true);
  chat.form.querySelector('.draft-bar').onclick({ target: { closest: () => ({ dataset: { draftClear: 'image' } }) } });
  current.resolve({ file: 'B' });
  await setImmediate();
  assert.equal(chat.draft.image, null);
  assert.equal(chat.draft.text, 'pending');
  assert.deepEqual(revoked, ['blob:A', 'blob:B']);
});

test('同频道续写时拦截重复带图，成功仅消费原图、原回复与已发的 @', async t => {
  const { chat, type, ready, requests, revoked } = setup(t);
  type(chat, '@Bob');
  chat.draft.mentions.add('b');
  chat.draft.reply = { id: 'old' };
  await ready(chat, 'A');
  const sent = chat.form.send();
  type(chat, 'next');
  chat.draft.reply = { id: 'new' };
  chat.draft.mentions.add('new');
  assert.equal(await chat.form.send(), false);
  assert.equal(requests.length, 2);
  requests[1].resolve();
  assert.equal(await sent, false);
  assert.deepEqual(revoked, ['blob:A']);
  assert.deepEqual([...chat.draft.mentions], ['new']);
  const next = chat.form.send();
  assert.deepEqual(requests[2].body, { text: 'next', room: 'a', replyTo: 'new' });
  requests[2].resolve();
  assert.equal(await next, false);
});

test('私聊只换图不改文字时，旧回执清掉已发文字并保留新图', async t => {
  const { dm, type, ready, requests, revoked } = setup(t);
  type(dm, 'sent');
  await ready(dm, 'A');
  const first = dm.form.send();
  await ready(dm, 'B');
  requests[1].resolve();
  assert.equal(await first, false);
  assert.equal(dm.form.elements.text.value, '');
  assert.equal(dm.draft.image.file, 'B');
  assert.deepEqual(revoked, ['blob:A']);
});

test('私聊同文重输、换图、换人后，旧回执不清理新草稿', async t => {
  const { ctx, dm, switchDraft, type, ready, requests, revoked } = setup(t);
  type(dm, 'same');
  await ready(dm, 'A');
  const first = dm.form.send();
  assert.deepEqual(requests[1].body, { text: 'same', image: 'A', to: 'b' });
  type(dm, '');
  type(dm, 'same');
  await ready(dm, 'B');
  switchDraft(dm, ctx.dm.peer = 'c');
  type(dm, 'other');
  requests[1].resolve();
  assert.equal(await first, false);
  assert.equal(dm.form.elements.text.value, 'other');
  switchDraft(dm, ctx.dm.peer = 'b');
  assert.equal(dm.form.elements.text.value, 'same');
  assert.equal(dm.draft.image.file, 'B');
  assert.deepEqual(revoked, ['blob:A']);
});

for (const name of ['chat', 'dm']) {
  test(name + ' 空白、离线与发送失败均保稿，重试成功才消费', async t => {
    const { ctx, [name]: composer, type, ready, requests, revoked } = setup(t);
    const { form, draft } = composer;
    type(composer, '  ');
    assert.equal(await form.send(), false);
    assert.equal(draft.text, '  ');
    type(composer, 'retry');
    draft.reply = { id: 'r' };
    await ready(composer, 'A');
    ctx.online = false;
    assert.equal(await form.send(), false);
    ctx.online = true;
    assert.equal(requests.length, 1);
    const first = form.send();
    requests[1].reject(new Error('failed'));
    await assert.rejects(first, /failed/);
    assert.equal(draft.image.submitting, false);
    assert.equal(draft.text, 'retry');
    assert.equal(draft.reply.id, 'r');
    assert.deepEqual(revoked, []);
    const second = form.send();
    assert.deepEqual(requests[2].body, requests[1].body);
    requests[2].resolve();
    assert.equal(await second, false);
    assert.equal(form.elements.text.value, '');
    assert.equal(draft.reply, null);
    assert.deepEqual(revoked, ['blob:A']);
  });
}

test('切社区只清频道草稿，私聊草稿保留且发送回执仍消费原附件', async t => {
  const { ctx, chat, dm, type, ready, switchDraft, resetDrafts, requests, revoked } = setup(t);
  type(chat, 'room');
  await ready(chat, 'A');
  type(dm, 'first');
  await ready(dm, 'B');
  const sent = dm.form.send();
  switchDraft(dm, ctx.dm.peer = 'other');
  type(dm, 'second');
  ctx.state.guild = { id: 'other' };
  resetDrafts(false);
  assert.equal(chat.form.elements.text.value, '');
  assert.deepEqual(revoked, ['blob:A']);
  requests[2].resolve();
  await sent;
  assert.equal(dm.form.elements.text.value, 'second');
  switchDraft(dm, ctx.dm.peer = 'b');
  assert.equal(dm.form.elements.text.value, '');
  assert.equal(dm.draft.image, null);
  assert.deepEqual(revoked, ['blob:A', 'blob:B']);
});

test('切账号销毁所有频道与私聊预览，迟到的上传和回执均不影响新上下文', async t => {
  const { ctx, chat, dm, type, ready, attach, switchDraft, resetDrafts, requests, notices, revoked } = setup(t);
  await ready(chat, 'A');
  const sent = chat.form.send();
  switchDraft(chat, ctx.selected = 'other');
  const pending = await attach(chat, 'B');
  await ready(dm, 'C');
  ctx.state.account = { id: 'other' };
  resetDrafts();
  type(chat, 'new');
  requests[1].resolve();
  pending.reject(new Error('stale'));
  assert.equal(await sent, false);
  await setImmediate();
  assert.equal(chat.form.elements.text.value, 'new');
  assert.equal(chat.draft.image, null);
  assert.equal(dm.draft.image, null);
  assert.deepEqual(notices, []);
  assert.deepEqual(revoked, ['blob:A', 'blob:B', 'blob:C']);
});
