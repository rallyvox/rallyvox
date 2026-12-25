// 测试辅助(零依赖):临时数据目录 + 随机空闲端口起真实服务端、带 Cookie 的请求、外部接口令牌请求、读 SSE 实时事件
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const root = dirname(import.meta.dirname);
export const ownerCode = 'test-owner-code-0123456789';
export const password = 'password-123';
export const tempDir = () => mkdtempSync(join(tmpdir(), 'rallyvox-test-'));

async function freePort() {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  await once(probe, 'close');
  return port;
}

// 本机环境里可能有改变服务端行为的变量(反代、转发服务、发信、备份等),起测试服务前一律去掉,只用各用例显式传入的
const serverEnv = /^(PUBLIC_ORIGIN|EXTRA_ORIGINS|TRUST_PROXY|HOST|PORT|DATA_|OWNER_CODE|INVITE_CODE|SFU_|SMTP_|TURN_|ICE_|BACKUP_|MAX_IMAGE_STORAGE_MB|DISK_LOW_MB|BASE_DOMAIN|HUB_DOMAIN|ALLOW_USER_CREATE_GUILD|BOT_|EVE_|MAX_ONLINE|MEMBER_MAX|ROOM_MAX|LISTEN_MAX)/;

// 起服务并等到 /api/state 可用;返回 { base, stop }
export async function startServer(dataDir, env = {}) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !serverEnv.test(key)));
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.mjs'], {
    cwd: root, env: { ...inherited, HOST: '127.0.0.1', PORT: String(port), DATA_DIR: dataDir, OWNER_CODE: ownerCode, BACKUP_INTERVAL_HOURS: '0', ...env }, stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  for (let i = 0; ; i++) {
    if (child.exitCode !== null || i > 100) throw new Error(`服务没起来:${stderr}`);
    try {
      await fetch(`${base}/api/state`);
      break;
    } catch {
      await delay(100);
    }
  }
  const stop = async () => {
    if (child.exitCode !== null) return;
    child.kill();
    await once(child, 'exit');
  };
  return { base, stop };
}

// 一个浏览器会话:自动带 Origin 与 Cookie,按 Set-Cookie 更新;JSON 响应解析成对象,其余给字节
export function client(base) {
  const cookies = new Map();
  const cookie = () => [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');
  async function call(method, path, body, headers = {}) {
    const res = await fetch(base + path, {
      method, redirect: 'manual',
      headers: { Origin: base, ...(body !== undefined && { 'Content-Type': 'application/json' }), ...(cookies.size && { Cookie: cookie() }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(';');
      const at = pair.indexOf('=');
      if (pair.slice(at + 1)) cookies.set(pair.slice(0, at), pair.slice(at + 1));
      else cookies.delete(pair.slice(0, at));
    }
    const data = (res.headers.get('content-type') || '').includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer());
    return { status: res.status, data, headers: res.headers };
  }
  return { call, cookie, get: (path, headers) => call('GET', path, undefined, headers), post: (path, body = {}, headers) => call('POST', path, body, headers) };
}

// 外部接口(Bot API)请求:只带 Bearer 令牌
export async function bot(base, token, method, path, body) {
  const res = await fetch(base + path, { method, headers: { Authorization: `Bearer ${token}`, ...(body !== undefined && { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, data: await res.json() };
}

// 打开 /events 实时连接(连上即进入接待频道);收到的命名事件按 { event, data } 依次记进 events
export async function openEvents(base, who, query = '') {
  const controller = new AbortController();
  const res = await fetch(`${base}/events${query}`, { headers: { Cookie: who.cookie() }, signal: controller.signal });
  if (res.status !== 200) throw new Error(`/events 返回 ${res.status}`);
  const events = [];
  const decoder = new TextDecoder();
  let buffer = '';
  const done = (async () => {
    try {
      for await (const chunk of res.body) {
        buffer += decoder.decode(chunk, { stream: true });
        for (let end = buffer.indexOf('\n\n'); end !== -1; end = buffer.indexOf('\n\n')) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const event = /^event: (.*)$/m.exec(block)?.[1];
          if (event) events.push({ event, data: JSON.parse(/^data: (.*)$/m.exec(block)[1]) });
        }
      }
    } catch (error) {
      // 用例主动断开时是 AbortError,其余照旧抛出
      if (error.name !== 'AbortError') throw error;
    }
  })();
  return { events, done, close: () => controller.abort() };
}

// 轮询等待条件成立
export async function until(check, what, ms = 5000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`等待超时:${what}`);
    await delay(20);
  }
}
