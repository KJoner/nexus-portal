import { z } from 'zod';

/**
 * v0.5 下载中心: the clients of Nexus Portal and where to get them. The browser extension's packages
 * are built into the server image from the same commit (scripts/downloads-manifest.mjs writes the
 * manifest), so the page never names a version by hand; a deployment without them links to the
 * project's releases. The 快捷指令 is installed from its iCloud link (NEXUS_SHORTCUT_URL) when the
 * deployment has one.
 */
export const NEXUS_REPO_URL = 'https://github.com/KJoner/nexus-portal';
/** Every release of the browser extension (tags ext-vX.Y.Z). */
export const EXTENSION_RELEASES_URL = `${NEXUS_REPO_URL}/releases?q=ext-v&expanded=true`;
export const extensionReleaseUrl = (version: string) => `${NEXUS_REPO_URL}/releases/tag/ext-v${version}`;

/**
 * The 「收藏到 Nexus」 快捷指令 as documented here (its steps, what it sends): 1.0 — the iCloud one
 * published 2026-12-13 (made and tested on iOS 27.2) — asks for the server address and the
 * authorization at import, sends only {url} as JSON to POST /api/v2/quick-save (the server reads
 * the page title) and shows the answer's `message`. A hand-made one may still send a `title`.
 */
export const SHORTCUT_VERSION = '1.0';
/**
 * The name the published iCloud 快捷指令 carries (what the share sheet lists after adding it from
 * NEXUS_SHORTCUT_URL). The feature itself is 「收藏到 Nexus」, like the extension's button.
 */
export const SHORTCUT_NAME = '收藏至 Nexus';
export const QUICK_SAVE_PATH = '/api/v2/quick-save';

export type DownloadBrowser = 'chrome' | 'edge';

const FileSchema = z.object({
  browser: z.enum(['chrome', 'edge']),
  name: z.string().regex(/^nexus-portal-(chrome|edge)-v\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?\.zip$/),
  size: z.number().int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

/** downloads/manifest.json, written at image build time. */
export const DownloadsManifestSchema = z.object({
  extension: z
    .object({
      version: z.string().regex(/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/),
      files: z.array(FileSchema).min(1).max(4),
    })
    .nullable(),
});
export type DownloadsManifest = z.infer<typeof DownloadsManifestSchema>;

export interface DownloadFile extends z.infer<typeof FileSchema> {
  /** Served by this deployment: /downloads/<name>. */
  url: string;
}

/** GET /api/v2/downloads (public: the page works signed out). */
export interface DownloadsResponse {
  extension: { version: string; files: DownloadFile[]; releaseUrl: string } | null;
  /** Where every extension release is (the fallback when this deployment ships none). */
  releasesUrl: string;
  shortcut: { version: string; installUrl: string | null };
}
