import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import config from '../site/config.js';
import home from '../site/i18n.js';
import guide from '../site/guide-i18n.js';

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const index = read('site/index.html');
const css = read('site/styles.css');

test('site versions match both manifests and static release links', () => {
  assert.equal(config.serverVersion, JSON.parse(read('package.json')).version);
  assert.equal(config.desktopVersion, JSON.parse(read('desktop/src-tauri/tauri.conf.json')).version);
  for (const key of ['msStoreUrl', 'winInstallerUrl', 'winPortableUrl', 'macArmUrl', 'macX64Url', 'androidApkUrl', 'checksumUrl']) {
    assert.ok(index.includes(`href="${config[key]}" data-href="${key}"`), key);
    if (key !== 'msStoreUrl') assert.ok(config[key].includes('/v' + config.desktopVersion + '/'));
  }
  for (const [key, size] of Object.entries({
    installerSize: '2.3 MB', portableSize: '2.9 MB', armSize: '2.8 MB', intelSize: '3.0 MB', apkSize: '652 KB',
  })) {
    assert.equal(config[key], size);
    assert.ok(Object.values(home.en).some(line => line.includes('{' + key + '}')));
  }
  assert.match(index, /<noscript>[\s\S]*?Android APK[\s\S]*?<\/noscript>/);
  assert.match(read('site/guide.js'), /replaceAll\('\{version\}', config.serverVersion\)/);
});

test('both locales supply the showcase and guide sections', () => {
  for (const lang of ['en', 'zh']) {
    for (const [, key] of index.matchAll(/data-(?:nav|i18n(?:-alt|-title)?)="([^"]*)"/g)) assert.ok(home[lang][key], key);
    const blocks = guide[lang].sections.flatMap(section => section.blocks);
    for (const id of ['player-troubleshooting', 'host-capacity', 'faq-upgrade']) assert.ok(blocks.some(block => block.id === id));
  }
});

test('showcase image headers have the published dimensions', () => {
  function check(name, width, height) {
    const bytes = readFileSync(new URL('../site/assets/' + name, import.meta.url));
    assert.ok(bytes.length > 10000 && bytes.length < 500000, name);
    if (name.endsWith('.png')) {
      assert.equal(bytes.toString('ascii', 1, 4), 'PNG');
      assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [width, height]);
      return;
    }
    assert.equal(bytes.toString('ascii', 8, 12), 'WEBP');
    const format = bytes.toString('ascii', 12, 16);
    const dimensions = format === 'VP8X' ? [bytes.readUIntLE(24, 3) + 1, bytes.readUIntLE(27, 3) + 1]
      : format === 'VP8L' ? [1 + (bytes.readUInt32LE(21) & 16383), 1 + ((bytes.readUInt32LE(21) >>> 14) & 16383)]
      : [bytes.readUInt16LE(26) & 16383, bytes.readUInt16LE(28) & 16383];
    assert.deepEqual(dimensions, [width, height], name);
  }
  for (const lang of ['en', 'zh']) {
    for (const theme of ['dark', 'light']) {
      check(`app-desktop-${lang}-${theme}.webp`, 1920, 1200);
      check(`app-mobile-${lang}-${theme}.webp`, 750, 1624);
    }
    check(`scene-overlay-${lang}.webp`, 1600, 900);
    check(`scene-mobile-console-${lang}.webp`, 750, 1624);
    check(`scene-voice-diagnostics-${lang}.webp`, 1200, 800);
  }
  check('og-cover.png', 1200, 630);
});

test('mobile navigation and platform controls have destinations', () => {
  for (const page of ['index', 'guide', 'plugins', 'privacy']) {
    const html = read('site/' + page + '.html');
    const menu = html.match(/<details class="mobile-nav">([\s\S]+?)<\/details>/)[1];
    for (const link of ['guide.html', 'plugins.html', 'privacy.html', '#start-download', '#command', '#compare', '#start']) assert.ok(menu.includes(link));
    assert.match(html, /class="[^"]*nav-dl"[^>]+href="[^"]*#start-download"/);
    assert.match(html, /prefers-color-scheme/);
  }
  const tabs = [...index.matchAll(/role="tab" id="([^"]+)" aria-controls="([^"]+)"/g)];
  assert.equal(tabs.length, 4);
  for (const [, id, panel] of tabs) assert.ok(index.includes(`id="${panel}" aria-labelledby="${id}"`));
  assert.doesNotMatch(css, /\.tools \.button\s*\{\s*display: none/);
});

test('primary, ducking and status text clear AA in both palettes', () => {
  function luminance(hex) {
    const values = hex.match(/\w\w/g).map(pair => parseInt(pair, 16) / 255)
      .map(x => x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4);
    return values[0] * .2126 + values[1] * .7152 + values[2] * .0722;
  }
  function check(a, b, minimum = 4.5) {
    const [low, high] = [a, b].map(luminance).sort((x, y) => x - y);
    assert.ok((high + .05) / (low + .05) >= minimum, a + ' on ' + b);
  }
  const palettes = [...css.matchAll(/:root[^{]*\{([^}]*--accent-deep:[^}]*)\}/g)];
  assert.equal(palettes.length, 2);
  for (const [, block] of palettes) {
    const tokens = Object.fromEntries([...block.matchAll(/--([\w-]+): (#[a-f0-9]{6})/g)].map(([, key, value]) => [key, value]));
    check('#ffffff', tokens['accent-deep'], 5.9);
    for (const key of ['speak', 'shout', 'muted', 'accent']) check(tokens[key], tokens['bg-2']);
  }
  assert.match(css, /\.demo\.on \.demo-btn \{ color: #0e1529; background: #fb923c/);
  check('#0e1529', '#fb923c', 8);
  check('#ffffff', '#9a3412');
  check('#86efac', '#143624');
});
