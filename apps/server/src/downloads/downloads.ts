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
