// 语法检查(npm run check):自动遍历服务端、前端、官网、插件、测试与脚本里的全部 .js / .mjs 逐个 node --check,
// 新增文件不用再手写进清单;第三方代码 public/vendor/ 不查。任一失败打印文件名并以非零退出
import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = join(import.meta.dirname, '..');
const skip = new Set([join(root, 'public', 'vendor')]);
const walk = dir => readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
  const path = join(dir, entry.name);
  if (entry.isDirectory()) return skip.has(path) ? [] : walk(path);
  return /\.m?js$/.test(entry.name) ? [path] : [];
});
const files = ['server.mjs', 'store.mjs'].map(name => join(root, name))
  .concat(...['server', 'plugins', 'public', 'site', 'test', 'scripts'].map(name => walk(join(root, name))));

let failed = 0;
for (const file of files) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (error) {
    failed++;
    console.error(`语法错误:${relative(root, file)}\n${error.stderr}`);
  }
}
console.log(`已检查 ${files.length} 个文件${failed ? `,${failed} 个失败` : ',全部通过'}`);
if (failed) process.exit(1);
