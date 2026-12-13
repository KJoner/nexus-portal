import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildTestApp } from '../testing/app';
import { downloadsLog, loadDownloads } from './downloads';

/** v0.5 下载中心: what the image ships, checked at start-up; served signed out, nothing else. */
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
function folder(files: Record<string, Buffer>, manifest: unknown) {
  const dir = mkdtempSync(join(tmpdir(), 'nexus-dl-'));
  for (const [name, data] of Object.entries(files)) writeFileSync(join(dir, name), data);
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
  writeFileSync(join(dir, 'secret.txt'), 'not listed');
  return dir;
}
const chrome = Buffer.from('PK chrome package');
const edge = Buffer.from('PK edge package');
const entry = (browser: string, data: Buffer, size = data.length) => ({ browser, name: `nexus-portal-${browser}-v0.2.0.zip`, size, sha256: sha(data) });

describe('下载中心', () => {
  it('offers the listed packages with version, size, SHA-256 and where the release is', () => {
    const d = loadDownloads(folder({ 'nexus-portal-chrome-v0.2.0.zip': chrome, 'nexus-portal-edge-v0.2.0.zip': edge }, { extension: { version: '0.2.0', files: [entry('chrome', chrome), entry('edge', edge)] } }), 'https://www.icloud.com/shortcuts/0123456789abcdef0123456789abcdef');
    expect(d.problems).toEqual([]);
    expect(d.info.extension).toMatchObject({ version: '0.2.0', releaseUrl: 'https://github.com/KJoner/nexus-portal/releases/tag/ext-v0.2.0' });
    expect(d.info.extension!.files.map((f) => [f.browser, f.url])).toEqual([['chrome', '/downloads/nexus-portal-chrome-v0.2.0.zip'], ['edge', '/downloads/nexus-portal-edge-v0.2.0.zip']]);
    expect(d.info.shortcut.installUrl).toBe('https://www.icloud.com/shortcuts/0123456789abcdef0123456789abcdef');
    expect(d.file('secret.txt')).toBeNull();
    expect(d.file('manifest.json')).toBeNull();
  });

  it('a damaged or missing package is not offered; without a folder the page links to the releases', () => {
    const d = loadDownloads(folder({ 'nexus-portal-chrome-v0.2.0.zip': chrome }, { extension: { version: '0.2.0', files: [entry('chrome', chrome, 3), entry('edge', edge)] } }), null);
    expect(d.info.extension).toBeNull();
    expect(d.problems).toEqual(['nexus-portal-chrome-v0.2.0.zip 与清单不符（大小或 SHA-256）', '缺少 nexus-portal-edge-v0.2.0.zip']);
    const none = loadDownloads(null, null);
    expect(none.info).toEqual({ extension: null, releasesUrl: 'https://github.com/KJoner/nexus-portal/releases?q=ext-v&expanded=true', shortcut: { version: '1.0', installUrl: null } });
    // A manifest naming a file outside the folder is refused as a whole.
    expect(loadDownloads(folder({}, { extension: { version: '0.2.0', files: [{ ...entry('chrome', chrome), name: '../x.zip' }] } }), null).problems[0]).toContain('manifest.json');
  });

  it('the start-up log says what is offered — a lost NEXUS_SHORTCUT_URL shows at once — and what was wrong', () => {
    const full = loadDownloads(folder({ 'nexus-portal-chrome-v0.2.0.zip': chrome, 'nexus-portal-edge-v0.2.0.zip': edge }, { extension: { version: '0.2.0', files: [entry('chrome', chrome), entry('edge', edge)] } }), 'https://www.icloud.com/shortcuts/0123456789abcdef0123456789abcdef');
    expect(downloadsLog(full)).toEqual({ info: ['下载中心：浏览器扩展 0.2.0（chrome、edge）；iOS 快捷指令：https://www.icloud.com/shortcuts/0123456789abcdef0123456789abcdef'], warn: [] });
    const bare = loadDownloads(folder({ 'nexus-portal-chrome-v0.2.0.zip': chrome }, { extension: { version: '0.2.0', files: [entry('chrome', chrome), entry('edge', edge)] } }), null);
    expect(downloadsLog(bare)).toEqual({
      info: ['下载中心：浏览器扩展 0.2.0（chrome）；iOS 快捷指令：未设置 NEXUS_SHORTCUT_URL，只显示手动创建步骤'],
      warn: ['下载中心：缺少 nexus-portal-edge-v0.2.0.zip'],
    });
    expect(downloadsLog(loadDownloads(null, null)).info[0]).toContain('镜像里没有安装包');
  });

  it('GET /api/v2/downloads and /downloads/<name> work signed out; only listed names are served', async () => {
    const t = await buildTestApp({ downloads: loadDownloads(folder({ 'nexus-portal-chrome-v0.2.0.zip': chrome, 'nexus-portal-edge-v0.2.0.zip': edge }, { extension: { version: '0.2.0', files: [entry('chrome', chrome), entry('edge', edge)] } }), null) });
    try {
      const info = await t.app.request('/api/v2/downloads');
      expect(info.status).toBe(200);
      expect(((await info.json()) as { extension: { version: string } }).extension.version).toBe('0.2.0');
      const zip = await t.app.request('/downloads/nexus-portal-edge-v0.2.0.zip');
      expect(zip.status).toBe(200);
      expect(zip.headers.get('content-disposition')).toBe('attachment; filename="nexus-portal-edge-v0.2.0.zip"');
      expect(Buffer.from(await zip.arrayBuffer())).toEqual(edge);
      for (const p of ['/downloads/secret.txt', '/downloads/manifest.json', '/downloads/..%2Fmanifest.json', '/downloads/nexus-portal-chrome-v0.1.0.zip']) expect((await t.app.request(p)).status, p).toBe(404);
    } finally {
      await t.close();
    }
  });
});
