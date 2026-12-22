import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { finishSave, guardDialog, isDirty, trackForm } from '../public/app/dialogs.js';
import { en, zh, escapeHtml, t, trh } from '../public/i18n.js';

const root = new URL('../public/', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');

test('HTML translation encodes raw and nested values once and leaves plain text alone', () => {
  const room = `<>&"'`;
  assert.equal(trh('en', 'app.room.join', { room }), 'Join voice in &lt;&gt;&amp;&quot;&#39;');
  assert.equal(t('en', 'app.room.join', { room }), 'Join voice in ' + room);
  assert.equal(trh('en', 'app.guild.number', { number: 42 }), 'ID 42');
  const name = { code: 'app.room.join', params: { room: 'A & B' } };
  assert.equal(trh('en', 'app.chat.replyingTo', { name }), 'Replying to Join voice in A &amp; B');
});

// Group balanced delimiters and template substitutions before inspecting arguments.
// Commas in nested calls, strings, comments and regex literals are not separators.
function tokenize(source) {
  let pos = 0;
  const lex = /\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\[\s\S]|[^'\\])*'|"(?:\\[\s\S]|[^"\\])*"|[\w$]+|=>|&&|\|\||===?|!==?|\+=|\?\.|./sy;
  const regex = /\/(?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\\n])+\/[a-z]*/y;
  const ends = new Map([['(', ')'], ['[', ']'], ['{', '}']]);
  function group(end) {
    const tokens = [];
    while (pos < source.length) {
      const start = pos;
      lex.lastIndex = pos;
      let [text] = lex.exec(source);
      pos = lex.lastIndex;
      if (text === end) return tokens;
      if (/^(?:\s|\/\/|\/\*)/.test(text)) continue;
      if (text === '/' && /^(?:=|return|=>|,|:|!|\?|;|&&|\|\|)$/.test(tokens.at(-1)?.text ?? '=')) {
        regex.lastIndex = start;
        const match = regex.exec(source);
        if (match) { text = match[0]; pos = regex.lastIndex; }
      }
      const token = { text, start };
      if (ends.has(text)) token.children = group(ends.get(text));
      else if (text === '`') {
        token.parts = [];
        let raw = '';
        while (pos < source.length) {
          const char = source[pos++];
          if (char === '`') break;
          if (char === '\\') pos++;
          else if (char === '$' && source[pos] === '{') {
            pos++;
            token.parts.push(group('}'));
          } else raw += char;
        }
        token.raw = raw;
      }
      tokens.push(token);
    }
    assert.equal(end, undefined, 'Unclosed group near ' + source.slice(pos - 80));
    return tokens;
  }
  return group();
}

const placeholders = new Set([en, zh].flatMap(dict => Object.keys(dict).filter(key => /\{\w+\}/.test(dict[key]))));

// Follow local assignments in source order. Only the HTML argument of each sink
// matters. A translation nested in esc or trh is encoded by the outer call.
function unsafeHtml(source) {
  let finding;
  function scan(tokens, vars = new Map()) {
    const args = [false];
    let assign;
    let keyReference = false;
    const usesPlaceholder = token => placeholders.has(token.raw ?? token.text.slice(1, -1)) || vars.get(token.text)?.keyReference;
    function finish() {
      if (assign) vars.set(assign, { unsafe: args.at(-1), keyReference });
      keyReference = false;
      assign = undefined;
    }
    for (const [i, token] of tokens.entries()) {
      const { text, children, parts, start } = token;
      const prev = tokens[i - 1]?.text;
      const next = tokens[i + 1]?.text;
      const report = () => { finding ??= 'line ' + source.slice(0, start).split('\n').length; };
      if (text === ',' || text === ';') {
        finish();
        args.push(false);
        continue;
      }
      if (text === '=' || text === '+=') {
        assign = prev;
        args[args.length - 1] = text === '+=' && vars.get(prev)?.unsafe;
        continue;
      }
      if (assign && !children) keyReference ||= Boolean(usesPlaceholder(token));
      let unsafe = !['.', '?.'].includes(prev) && !(next === ':' && (!prev || prev === ',')) && vars.get(text)?.unsafe;
      if (parts) {
        unsafe = parts.map(part => scan(part, vars).some(Boolean)).some(Boolean);
        if (unsafe && /<\/?[a-z]/i.test(token.raw)) report();
      } else if (children) {
        const values = scan(children, text === '{' ? new Map(vars) : vars);
        unsafe = values.some(Boolean);
        if (text === '(') {
          if (prev === 'tr') {
            unsafe = values.length > 1 || children.some(usesPlaceholder);
          } else if (['esc', 'trh', 'escapeHtml', 'kvHtml'].includes(prev)) unsafe = false;
          else if (['setHtml', 'insertAdjacentHTML', 'showMenu'].includes(prev) && values[1]) report();
        } else if (text === '{' && (prev === '(' || prev === '=>')) unsafe = false;
      }
      if (unsafe && ['innerHTML', 'outerHTML'].includes(assign)) report();
      args[args.length - 1] ||= Boolean(unsafe);
    }
    finish();
    return args;
  }
  scan(tokenize(source));
  return finding;
}

test('HTML scan rejects unescaped translations in direct and indirect sinks', () => {
  for (const sink of ['setHtml(el, msg)', 'el.innerHTML = msg', 'el.outerHTML += msg',
    'el.insertAdjacentHTML("beforeend", msg)', 'showMenu(id, msg, items)', 'const row = `<p>${msg}</p>`']) {
    assert.ok(unsafeHtml("const msg = tr('key', args); " + sink), sink);
  }
  for (const sample of [
    "const msg = tr('key', args); el.outerHTML = valid ? msg : ''",
    "const key = 'ui.guildSettings'; const label = tr(key); setHtml(el, label)",
    "setHtml(el, ({ other: 1, html: tr('key', args) }).html)",
    "node.innerHTML = tr('key', args)", "setHtml(el, `\${tr(key, args)}`)",
    "const row = `<p>\n\${ok ? tr('key', { name }) : ''}</p>`",
    "showMenu(getId(a, b), prefix + tr('ui.guildSettings'), [])",
    "setHtml(el, ok({a: 1, b: 2}) ? prefix + tr(key, params) : '')",
    'el.outerHTML = `<p>${x ? `<b>${tr("key", { x })}</b>` : ""}</p>`',
    'const text = tr("app.room.join"); const row = text + "!"; el.innerHTML = row',
    'const icon = `<i title="${tr("ui.guildSettings")}">`',
  ]) assert.ok(unsafeHtml(sample), sample);
  for (const safe of ["setText(el, tr('key', args))", "setHtml(el, trh('ui.guildSettings'))",
    "el.innerHTML = esc(tr(key, params))", "setHtml(el, tr('ui.close'))", "// el.outerHTML = tr(key, params)"]) {
    assert.equal(unsafeHtml(safe), undefined, safe);
  }
});

test('application HTML sinks use escaped translations', () => {
  assert.match(read('app/dialogs.js'), /const kvHtml = .*esc\(value\)/);
  const modules = readdirSync(new URL('app/', root)).filter(name => name.endsWith('.js'));
  for (const file of ['app.js', ...modules.map(name => 'app/' + name)]) {
    const finding = unsafeHtml(read(file));
    assert.equal(finding, undefined, file + ' ' + finding);
  }
});

function setup(confirm) {
  const fields = [{ type: 'text', value: 'initial' }, { type: 'checkbox', checked: false }, { type: 'radio', checked: true }];
  const button = {};
  const form = { id: 'room-form', querySelectorAll: selector => selector === 'input[type=password]' ? fields.filter(field => field.type === 'password') : fields, querySelector: () => ({}),
    closest: () => dialog, reset() { fields[0].value = ''; } };
  const forms = [form];
  const dialog = Object.assign(new EventTarget(), {
    open: true, querySelectorAll: selector => selector === 'form' ? forms : [button],
    close() { this.open = false; this.dispatchEvent(new Event('close')); },
  });
  const answers = [];
  guardDialog(dialog, confirm ?? (() => { assert.ok(answers.length); return answers.shift(); }));
  trackForm(form);
  return { dialog, form, forms, fields, button, answers };
}

test('clean and reverted edits close without confirmation', async () => {
  const { dialog, fields, button } = setup();
  fields[1].checked = true;
  fields[1].checked = false;
  await button.onclick(new Event('click'));
  assert.equal(dialog.open, false);
});

test('Escape and Close preserve edits on cancel and discard on confirmation', async () => {
  const { dialog, fields, answers, button } = setup();
  answers.push(false, true);
  fields[2].checked = false;
  assert.equal(dialog.dispatchEvent(new Event('cancel', { cancelable: true })), false);
  await Promise.resolve();
  assert.equal(dialog.open, true);
  assert.equal(fields[2].checked, false);
  await button.onclick(new Event('click'));
  assert.equal(dialog.open, false);
  assert.deepEqual(answers, []);
});

test('successful explicit save bypasses confirmation and clears the snapshot', async () => {
  const { dialog, form, fields, button } = setup();
  fields[0].value = 'changed';
  const app = read('app.js');
  const bind = runInNewContext(app.slice(app.indexOf('function bindForm('), app.indexOf("bindForm('#login-form'")) + 'bindForm',
    { finishSave, $: () => form, FormData: class { constructor() { return [['name', fields[0].value]]; } }, notify: assert.fail });
  bind('#room-form', async values => assert.equal(values.name, 'changed'));
  await form.onsubmit({ currentTarget: form, preventDefault() {} });
  assert.equal(dialog.open, false);
  dialog.open = true;
  await button.onclick(new Event('click'));
  assert.equal(dialog.open, false);
});

test('a file picker cancel bubbles past the dialog without prompting', () => {
  let prompts = 0;
  const { dialog, fields } = setup(() => { prompts++; });
  const file = { type: 'file' };
  for (const value of ['initial', 'edited']) {
    fields[0].value = value;
    const cancel = new Event('cancel', { bubbles: true, cancelable: true });
    Object.defineProperty(cancel, 'target', { value: file });
    assert.equal(dialog.dispatchEvent(cancel), true);
    assert.equal(dialog.open, true);
  }
  assert.equal(prompts, 0);
});

test('Escape during IME composition leaves a dirty dialog alone', () => {
  let prompts = 0;
  const { dialog, fields } = setup(() => { prompts++; });
  fields[0].value = 'draft';
  const event = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape', isComposing: true });
  assert.equal(dialog.dispatchEvent(event), true);
  assert.equal(prompts, 0);
  assert.equal(dialog.open, true);
});

test('repeated Escape is intercepted once and respects a higher modal', async () => {
  const { dialog, fields, answers } = setup();
  fields[0].value = 'edited';
  const escape = () => dialog.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' }));
  dialog.ownerDocument = { activeElement: { closest: () => ({}) } };
  assert.equal(escape(), true);
  dialog.ownerDocument.activeElement = dialog;
  dialog.closest = () => dialog;
  answers.push(false, true);
  assert.equal(escape(), false);
  assert.equal(escape(), false);
  await Promise.resolve();
  assert.equal(dialog.open, true);
  assert.deepEqual(answers, [true]);
  assert.equal(escape(), false);
  await Promise.resolve();
  assert.equal(dialog.open, false);
});

test('programmatic close aborts a pending discard without resetting a reopened form', async () => {
  const { dialog, button, fields, form } = setup(signal => new Promise(resolve => {
    signal.addEventListener('abort', () => resolve(true));
  }));
  fields[0].value = 'draft';
  const pending = button.onclick(new Event('click'));
  dialog.close();
  dialog.open = true;
  fields[0].value = 'new session';
  trackForm(form);
  await pending;
  assert.equal(dialog.open, true);
  assert.equal(fields[0].value, 'new session');
  assert.equal(isDirty(form), false);
});

test('save and admin refresh leave unsaved sibling values and snapshots intact', () => {
  const { dialog, form, forms, fields } = setup();
  const other = [{ value: 'saved' }];
  const sibling = { ...form, elements: other, querySelectorAll: () => other };
  forms.push(sibling);
  trackForm(sibling);
  other[0].value = 'unsaved';
  fields[0].value = 'first edit';
  fields.push({ type: 'password', value: 'secret' });
  finishSave(form, true);
  assert.equal(dialog.open, true);
  assert.equal(fields[0].value, 'first edit');
  assert.equal(fields.at(-1).value, '');
  assert.equal(isDirty(form), false);
  const source = read('app/dialogs.js');
  const refill = runInNewContext(source.slice(source.indexOf('function refill('), source.indexOf('export function guardDialog')) + 'refill',
    { isDirty, trackForm });
  refill(sibling, form, assert.fail);
  assert.equal(other[0].value, 'unsaved');
  assert.equal(isDirty(sibling), true);
  refill(sibling, sibling, elements => { elements[0].value = 'server value'; });
  assert.equal(isDirty(sibling), false);
  finishSave(form, true);
  assert.equal(dialog.open, false);
});

test('SMTP refresh enables verification without overwriting a dirty policy', () => {
  const source = read('app/dialogs.js');
  const policy = { elements: { allowUserCreateGuild: {}, requireEmailVerify: { disabled: true }, siteName: { value: 'draft' } } };
  const hint = {};
  const start = source.indexOf("const policy = $('#admin-system-form')");
  runInNewContext(source.slice(start, source.indexOf('    //', start)), {
    $: id => id === '#admin-system-form' ? policy : id === '#admin-verify-hint' ? hint : {},
    saved: {}, refill() {}, system: {}, smtp: { configured: true }, tr: key => key, setText() {},
  });
  assert.equal(policy.elements.requireEmailVerify.disabled, false);
  assert.equal(hint.hidden, true);
  assert.equal(policy.elements.siteName.value, 'draft');
});

test('nonclosing saves reset and track the submitted form only', () => {
  const { dialog, form, fields } = setup();
  fields[0].value = 'token';
  finishSave(form, false);
  assert.equal(dialog.open, true);
  assert.equal(isDirty(form), false);
  fields[0].value = 'another token';
  assert.equal(isDirty(form), true);
});

test('alert cancel and EVE back preserve drafts until discard is confirmed', async () => {
  for (const [path, id] of [['app/alerts.js', '#alert-cancel'], ['app/integrations.js', '#game-back']]) {
    const { form, fields, button } = setup();
    const source = read(path);
    const start = source.indexOf("$('" + id + "').onclick");
    const answers = [false, true];
    const ctx = { trackForm, canDiscard: target => !isDirty(target) || answers.shift() };
    const closeGameConfig = () => { form.hidden = true; };
    runInNewContext(source.slice(start, source.indexOf('\n  };', start) + 5), {
      ctx, $: selector => selector === id ? button : form, alertForm: form, closeGameConfig, renderAlerts() {},
    });
    fields[0].value = 'unsaved';
    await button.onclick();
    assert.ok(!form.hidden);
    assert.equal(isDirty(form), true);
    await button.onclick();
    assert.equal(form.hidden, true);
    assert.deepEqual(answers, []);
  }
});

test('alert role names and custom community terms are encoded once', () => {
  const source = read('app/alerts.js');
  const ctx = { roleText: () => 'A & B' };
  const pick = { toggleAttribute() {} };
  const scope = runInNewContext(source.slice(source.indexOf('function alertScopeText'), source.indexOf('\n  }', source.indexOf('function alertScopeText')) + 4)
    + source.slice(source.indexOf('function renderAlertPick'), source.indexOf("$('#alerts-open').onclick"))
    + 'renderAlertPick(); alertScopeText', {
    ctx, tr: key => key, esc: escapeHtml, roles: { owner: {} }, $: () => pick, alertForm: { elements: { scope: { value: 'roles' } } },
  });
  assert.match(pick.innerHTML, /A &amp; B/);
  assert.match(trh('en', 'app.alert.cardMeta', { scope: scope({ scope: { type: 'roles', roles: ['owner'] } }) }), /A &amp; B/);
  assert.equal(trh('en', 'ui.guildSettings', { term: '"A & B"' }), '&quot;A &amp; B&quot; settings');
});
