import { DownloadsManifestSchema, EXTENSION_RELEASES_URL, extensionReleaseUrl, SHORTCUT_VERSION, type DownloadsResponse } from '@nexus/shared';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * v0.5 下载中心: the install packages this deployment serves itself (from NEXUS_DOWNLOADS_DIR, built
 * into the image) and what the page says about them. Read once at start-up and checked: a file the
 * manifest names must be there with that size and SHA-256, else it is not offered (a damaged image
 * links to the releases instead of handing out a broken ZIP).
 */
export interface Downloads {
  info: DownloadsResponse;
  /** The file for /downloads/<name>, only for names the manifest lists. */
  file(name: string): { path: string; size: number } | null;
  /** What was wrong with the folder, for the start-up log (empty: nothing). */
  problems: string[];
}

export function loadDownloads(dir: string | null, shortcutUrl: string | null): Downloads {
  const problems: string[] = [];
  const files = new Map<string, { path: string; size: number }>();
  let extension: DownloadsResponse['extension'] = null;
  if (dir) {
    try {
      const manifest = DownloadsManifestSchema.parse(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')));
      if (manifest.extension) {
        const ok = manifest.extension.files.filter((f) => {
          const path = join(dir, f.name);
          try {
            const size = statSync(path).size;
            const sha = createHash('sha256').update(readFileSync(path)).digest('hex');
            if (size !== f.size || sha !== f.sha256) {
              problems.push(`${f.name} 与清单不符（大小或 SHA-256）`);
              return false;
            }
            files.set(f.name, { path, size });
            return true;
          } catch {
            problems.push(`缺少 ${f.name}`);
            return false;
          }
        });
        if (ok.length) extension = { version: manifest.extension.version, files: ok.map((f) => ({ ...f, url: `/downloads/${f.name}` })), releaseUrl: extensionReleaseUrl(manifest.extension.version) };
      }
    } catch (e) {
      problems.push(`下载目录的 manifest.json 无法读取：${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return {
    info: { extension, releasesUrl: EXTENSION_RELEASES_URL, shortcut: { version: SHORTCUT_VERSION, installUrl: shortcutUrl } },
    file: (name) => files.get(name) ?? null,
    problems,
  };
}

/**
 * The start-up log lines of 下载中心: what this deployment offers, and what was wrong with the folder.
 * Read after every deployment — an upgrade that lost NEXUS_SHORTCUT_URL (a compose file or .env
 * without it) shows here at once instead of as a missing button on the page.
 */
export function downloadsLog(d: Downloads): { info: string[]; warn: string[] } {
  const ext = d.info.extension;
  const extension = ext ? `浏览器扩展 ${ext.version}（${ext.files.map((f) => f.browser).join('、')}）` : '浏览器扩展：镜像里没有安装包，链接到 GitHub Releases';
  const shortcut = d.info.shortcut.installUrl ? `iOS 快捷指令：${d.info.shortcut.installUrl}` : 'iOS 快捷指令：未设置 NEXUS_SHORTCUT_URL，只显示手动创建步骤';
  return { info: [`下载中心：${extension}；${shortcut}`], warn: d.problems.map((p) => `下载中心：${p}`) };
}
