// Host 头注入(任务 45b L10):没设 PUBLIC_ORIGIN 时只认合法主机名(可带端口)或 IPv6 字面量,不合法回落本机地址;
// 写接口的同源校验遇到不合法的 Host 直接拒绝。前半段进程内导入 core.mjs 测纯函数,后半段起真实服务端发原始请求
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { rmSync } from 'node:fs';
import { after, describe, test } from 'node:test';
import { startServer, tempDir } from './helpers.mjs';

const dir = tempDir();
// 须在导入服务端模块之前设好:core.mjs 导入时即按环境变量定下 origin / port 并打开数据库
for (const key of ['DATA_FILE', 'PUBLIC_ORIGIN', 'HOST']) delete process.env[key];
process.env.DATA_DIR = dir;
process.env.PORT = '17419';
process.env.BACKUP_INTERVAL_HOURS = '0';
const { requestOrigin, store } = await import('../server/core.mjs');
after(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

// 原始 HTTP 请求:fetch 不让改 Host,这里用 node:http 自带任意 Host 头
function raw(base, method, path, headers, body) {
  return new Promise((resolve, reject) => {
    const req = request(base + path, { method, headers }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe('requestOrigin(未设 PUBLIC_ORIGIN)', () => {
  const of = host => requestOrigin({ headers: { host } });
  test('合法主机名、带端口、IPv4 与 IPv6 字面量照用', () => {
    for (const host of ['localhost', 'voice.example.com', 'Voice.Example.COM', 'alpha.ab.com:8443', '127.0.0.1:7419', '[::1]', '[::1]:7419', '[2001:db8::1]:443']) {
      assert.equal(of(host), `http://${host}`, host);
    }
  });
  test('注入载荷、空值与超长一律回落 http://localhost:<端口>', () => {
    const bad = ['evil.com/x@victim', 'a b', 'user@evil.com', 'evil.com?x=1', 'evil.com#x', 'evil.com\\x', 'evil.com\tx', 'evil.com:99999x', 'evil.com:123456', '[::1', '::1', '', undefined, `${'a'.repeat(250)}.com`];
    for (const host of bad) assert.equal(of(host), 'http://localhost:17419', JSON.stringify(host));
  });
});

describe('真实服务端:Host 头校验', () => {
  const dataDirs = [tempDir(), tempDir()];
  const servers = [];
  after(async () => {
    for (const server of servers) await server.stop();
    for (const path of dataDirs) rmSync(path, { recursive: true, force: true });
  });

  test('未设 PUBLIC_ORIGIN:开服体检回落本机地址;写接口遇不合法 Host 直接 403 err.origin', async () => {
    const server = await startServer(dataDirs[0]);
    servers.push(server);
    const { port } = new URL(server.base);
    const status = host => raw(server.base, 'GET', '/api/setup/status', { Host: host });
    assert.equal((await status(`127.0.0.1:${port}`)).data.origin, `http://127.0.0.1:${port}`);
    assert.equal((await status('evil.com/x@victim')).data.origin, `http://localhost:${port}`);
    const login = (host, origin) => raw(server.base, 'POST', '/api/login', { Host: host, Origin: origin, 'Content-Type': 'application/json' }, JSON.stringify({ username: 'nobody', password: 'wrong-password' }));
    // 合法 Host 且同源:过了同源校验,走到凭据判断
    assert.equal((await login(`127.0.0.1:${port}`, `http://127.0.0.1:${port}`)).data.code, 'err.credentials');
    // 不合法 Host:哪怕 Origin 恰好等于回落地址也拒绝
    for (const host of ['evil.com/x@victim', 'a b']) {
      const res = await login(host, `http://localhost:${port}`);
      assert.deepEqual([res.status, res.data.code], [403, 'err.origin'], host);
    }
  });

  test('设了 PUBLIC_ORIGIN:不论 Host 是什么都用它', async () => {
    const server = await startServer(dataDirs[1], { PUBLIC_ORIGIN: 'https://voice.example.test' });
    servers.push(server);
    for (const host of ['evil.com', 'evil.com/x@victim']) {
      assert.equal((await raw(server.base, 'GET', '/api/setup/status', { Host: host })).data.origin, 'https://voice.example.test', host);
    }
  });
});
