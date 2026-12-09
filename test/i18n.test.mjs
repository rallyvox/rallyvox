// 多语言静态红线:中英词典(共享词典与桌面端离线连接页词典)键名一一对应、译文非空、插值占位符一致;
// 前端业务源码(app.js、app/*.js、index.html)用到的词条都存在,且除注释与 console 外不写死中文
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { en, termFor, t, zh } from '../public/i18n.js';

const publicDir = new URL('../public/', import.meta.url);
const read = file => readFileSync(new URL(file, publicDir), 'utf8');
const slots = text => [...new Set([...text.matchAll(/\{(\w+)\}/g)].map(match => match[1]))].sort();

function sameDictionaries(chinese, english) {
  const keys = Object.keys(chinese).sort();
  assert.deepEqual(Object.keys(english).sort(), keys, '中英文词条必须一一对应');
  for (const key of keys) {
    assert.ok(chinese[key].trim() && english[key].trim(), `${key} 译文为空`);
    assert.deepEqual(slots(chinese[key]), slots(english[key]), `${key} 的插值参数不一致`);
  }
}

test('共享词典:中英键名一一对应、译文非空、插值占位符一致', () => sameDictionaries(zh, en));

test('桌面端离线连接页词典:中英键名一一对应、译文非空、插值占位符一致', () => {
  const offline = JSON.parse(read('i18n/desktop.json'));
  sameDictionaries(offline['zh-CN'], offline.en);
});

test('社区称呼与品牌名:默认称呼按语言,自定义英文称呼生效;品牌名全语言统一', () => {
  assert.equal(termFor('zh-CN'), '社区');
  assert.equal(termFor('en'), 'Community');
  assert.equal(termFor('en', { term: '战队', termEn: 'Squad' }), 'Squad');
  assert.equal(t('en', 'product.name'), 'RallyVox');
  assert.equal(t('zh-CN', 'product.name'), 'RallyVox');
});

test('前端业务源码:用到的词条都在词典里;除注释与 console 外没有写死的中文', () => {
  const files = ['app.js', ...readdirSync(new URL('app/', publicDir)).filter(name => name.endsWith('.js')).map(name => `app/${name}`), 'index.html'];
  const missing = [];
  const hardcoded = [];
  for (const file of files) {
    const source = read(file);
    const keys = file.endsWith('.html') ? /data-i18n(?:-[\w-]+)?="([\w.-]+)"/g : /\btr\('([\w.-]+)'/g;
    for (const match of source.matchAll(keys)) if (!Object.hasOwn(zh, match[1])) missing.push(`${file}: ${match[1]}`);
    // 块注释与 HTML 注释换成等长空白(保留行号),再去掉行尾注释与 console 调用
    const lines = source.replace(/<!--[\s\S]*?-->|\/\*[\s\S]*?\*\//g, comment => comment.replace(/[^\n]/g, ' ')).split(/\r?\n/);
    lines.forEach((line, index) => {
      const code = line.replace(/(?:^|\s)\/\/.*$/, '').replace(/\bconsole\.\w+\(.*\);?\s*$/, '');
      if (/\p{Script=Han}/u.test(code)) hardcoded.push(`${file}:${index + 1} ${code.trim()}`);
    });
  }
  assert.deepEqual(missing, [], '词典里缺少的词条');
  assert.deepEqual(hardcoded, [], '写死的中文');
});
