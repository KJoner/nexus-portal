// v0.5 下载中心: the browser extension packages this image serves, and their manifest.
//   node scripts/downloads-manifest.mjs <release dir> <out dir>
// Copies nexus-portal-{chrome,edge}-v<version>.zip of the version in apps/chrome-extension/package.json
// from <release dir> (written by `npm run package -w @nexus/chrome-extension`) and writes
// <out dir>/manifest.json with each file's size and SHA-256. Nothing here is typed by hand: the
// page shows what this writes, the server re-checks it at start-up.
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const [from, to] = process.argv.slice(2).map((p) => resolve(p));
if (!from || !to) throw new Error('用法：node scripts/downloads-manifest.mjs <release 目录> <输出目录>');
const { version } = JSON.parse(readFileSync(resolve(import.meta.dirname, '../apps/chrome-extension/package.json'), 'utf8'));
mkdirSync(to, { recursive: true });
const files = ['chrome', 'edge'].map((browser) => {
  const name = `nexus-portal-${browser}-v${version}.zip`;
  const data = readFileSync(join(from, name));
  copyFileSync(join(from, name), join(to, name));
  return { browser, name, size: data.length, sha256: createHash('sha256').update(data).digest('hex') };
});
writeFileSync(join(to, 'manifest.json'), `${JSON.stringify({ extension: { version, files } }, null, 2)}\n`);
console.log(`下载中心：扩展 ${version}，${files.map((f) => `${f.name}（${(f.size / 1048576).toFixed(1)} MB）`).join('、')}`);
