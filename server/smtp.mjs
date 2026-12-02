// 零依赖 SMTP 发信:基于 node:net / node:tls 的最小会话(EHLO、STARTTLS、AUTH PLAIN / LOGIN、MAIL、RCPT、DATA、QUIT)。
// 配置优先用站长面板保存的(由 core.mjs 传入 panel,即 data.system.smtp),没有 host 时回落环境变量,都没配即整体关闭;不依赖 core.mjs
import { randomUUID } from 'node:crypto';
import { connect as plainConnect } from 'node:net';
import { connect as tlsConnect } from 'node:tls';

const envPort = Number(process.env.SMTP_PORT) || 465;
const envUser = process.env.SMTP_USER || '';
// '1' 直连 TLS、'starttls' 明文握手后升级、'0' 明文(内网 relay / 本地测试);省略时按端口:465 → '1',587 → 'starttls',其余 → '0'
const env = { host: process.env.SMTP_HOST || '', port: envPort, user: envUser, pass: process.env.SMTP_PASS || '', from: process.env.SMTP_FROM || envUser,
  secure: ['1', 'starttls', '0'].includes(process.env.SMTP_SECURE) ? process.env.SMTP_SECURE : envPort === 465 ? '1' : envPort === 587 ? 'starttls' : '0' };
// 当前生效的配置:面板填了 host 用面板的,否则用环境变量的
const config = panel => (panel?.host ? { ...panel, source: 'panel' } : { ...env, source: env.host && env.from ? 'env' : 'none' });

// 给站长面板与注册判断用:不含密码,只告知是否已设置
export function smtpInfo(panel) {
  const { host, port, from, secure, user, pass, source } = config(panel);
  return { configured: Boolean(host && from), source, host, port, from, secure, user, hasPass: Boolean(pass) };
}

// 读一条完整响应(多行 250-… 直到「250 …」),10 秒没读完即超时
function reader(socket, host) {
  let buffer = '';
  let waiter = null;
  let failure = null;
  const take = () => {
    const lines = [];
    let rest = buffer;
    let index;
    while ((index = rest.indexOf('\n')) !== -1) {
      const line = rest.slice(0, index).replace(/\r$/, '');
      rest = rest.slice(index + 1);
      lines.push(line);
      if (!/^\d{3}-/.test(line)) {
        buffer = rest;
        return { code: Number(line.slice(0, 3)), lines };
      }
    }
    return null;
  };
  const settle = () => {
    if (!waiter) return;
    const result = failure ? null : take();
    if (!failure && !result) return;
    const { resolve, reject, timer } = waiter;
    waiter = null;
    clearTimeout(timer);
    if (failure) reject(failure);
    else resolve(result);
  };
  const onData = chunk => { buffer += chunk; settle(); };
  const onError = error => { failure ??= new Error(`SMTP 连接失败:${error.code || error.message}`); settle(); };
  const onClose = () => { failure ??= new Error('SMTP 连接已断开'); settle(); };
  const attach = next => {
    socket = next;
    socket.setEncoding('utf8');
    socket.on('data', onData).on('error', onError).on('close', onClose);
  };
  attach(socket);
  return {
    get socket() { return socket; },
    read: () => new Promise((resolve, reject) => {
      waiter = { resolve, reject, timer: setTimeout(() => { failure ??= new Error('SMTP 响应超时'); settle(); }, 10_000) };
      settle();
    }),
    // STARTTLS:旧连接摘掉监听,换成包在它上面的 TLS 连接
    upgrade() {
      socket.off('data', onData).off('error', onError).off('close', onClose);
      attach(tlsConnect({ socket, servername: host }));
    },
  };
}

// 中文主题按 RFC 2047 编成 =?UTF-8?B?…?=
const encodeHeader = value => (/^[\x20-\x7e]*$/.test(value) ? value : `=?UTF-8?B?${Buffer.from(value).toString('base64')}?=`);

export async function sendMail({ to, subject, text }, panel) {
  const { host, port, secure, user, pass, from } = config(panel);
  if ([to, from, subject].some(value => /[\r\n]/.test(value))) throw new Error('邮件头不能含换行');
  const domain = from.split('@')[1] || 'localhost';
  const session = reader(secure === '1' ? tlsConnect({ host, port, servername: host }) : plainConnect({ host, port }), host);
  // 发一行命令(可不发)并核对响应码;出错只报步骤与响应码,不带命令本身(AUTH 命令里有密码)
  const step = async (name, line, codes) => {
    if (line !== undefined) session.socket.write(`${line}\r\n`);
    const reply = await session.read();
    if (!codes.includes(reply.code)) throw new Error(`SMTP ${name} 被拒绝:${reply.lines.at(-1).slice(0, 120)}`);
    return reply;
  };
  try {
    await step('greeting', undefined, [220]);
    let ehlo = await step('EHLO', `EHLO ${domain}`, [250]);
    if (secure === 'starttls') {
      await step('STARTTLS', 'STARTTLS', [220]);
      session.upgrade();
      ehlo = await step('EHLO', `EHLO ${domain}`, [250]);
    }
    const ability = ehlo.lines.map(line => line.slice(4).toUpperCase());
    if (user && pass) {
      // 优先标准 AUTH PLAIN;服务端只声明了 LOGIN 时用 LOGIN
      const auth = ability.find(line => line.startsWith('AUTH'))?.split(/[\s=]+/) || [];
      if (auth.includes('LOGIN') && !auth.includes('PLAIN')) {
        await step('AUTH', 'AUTH LOGIN', [334]);
        await step('AUTH', Buffer.from(user).toString('base64'), [334]);
        await step('AUTH', Buffer.from(pass).toString('base64'), [235]);
      } else await step('AUTH', `AUTH PLAIN ${Buffer.from(`\0${user}\0${pass}`).toString('base64')}`, [235]);
    }
    await step('MAIL FROM', `MAIL FROM:<${from}>${ability.includes('8BITMIME') ? ' BODY=8BITMIME' : ''}`, [250]);
    await step('RCPT TO', `RCPT TO:<${to}>`, [250, 251]);
    await step('DATA', 'DATA', [354]);
    // 正文统一 CRLF;以「.」开头的行按 RFC 5321 补一个点
    const body = text.replace(/\r?\n/g, '\r\n').split('\r\n').map(line => (line.startsWith('.') ? `.${line}` : line)).join('\r\n');
    const message = [`From: <${from}>`, `To: <${to}>`, `Subject: ${encodeHeader(subject)}`, `Date: ${new Date().toUTCString()}`, `Message-ID: <${randomUUID()}@${domain}>`,
      'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: 8bit', '', body].join('\r\n');
    await step('DATA', `${message}\r\n.`, [250]);
    session.socket.write('QUIT\r\n');
  } finally {
    session.socket.destroy();
  }
}
