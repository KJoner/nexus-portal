import { ITEM_LIMITS } from './items';
import { canonicalUrl } from './url';

/**
 * v0.5 收藏到 Nexus（iOS 快捷指令，POST /api/v2/quick-save）: what was shared, read the forgiving
 * way. The shortcut sends whatever the share sheet gave it — Safari a web page (address + title),
 * Chrome / Edge only the address, other apps a sentence with a link in it — so the server finds the
 * address itself and keeps a title only when it is one.
 */
export interface QuickSaveInput {
  /** The address (or text containing it). */
  url?: unknown;
  /** Text shared by an app (may contain the address and a title around it). */
  text?: unknown;
  /** Same as text (the shortcut's 「快捷指令输入」). */
  input?: unknown;
  /** The page title when the sharing app gave one. */
  title?: unknown;
}

export interface QuickSaveRead {
  url: string;
  /** null: no usable title came with it (the server may look it up, else the host name). */
  title: string | null;
}

/** Text of a field: a string, or the strings of a list (the shortcut sends a list for several items). */
const text = (v: unknown): string => (typeof v === 'string' ? v : Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').join('\n') : '');

const URL_IN_TEXT = /https?:\/\/[^\s<>"'`{}|\\^\u3000-\u303f\uff01-\uff0f\uff1a-\uff20]+/gi;
/** Punctuation that ends a sentence, not an address (also the full-width ones). */
const TRAILING = /[)\]}>.,;:!?'"。，、；：！？）】」』》…]+$/u;

/** The first http(s) address in a text, without the punctuation that follows it in a sentence. */
export function firstUrl(s: string): string | null {
  for (const m of s.matchAll(URL_IN_TEXT)) {
    let u = m[0];
    // A closing bracket that belongs to the address ((…) in Wikipedia links) stays.
    while (TRAILING.test(u)) {
      const last = u[u.length - 1]!;
      if (last === ')' && (u.match(/\(/g)?.length ?? 0) >= (u.match(/\)/g)?.length ?? 0)) break;
      u = u.slice(0, -1);
    }
    if (u.length <= ITEM_LIMITS.url && canonicalUrl(u)) return u;
  }
  return null;
}

const hostOf = (u: string) => {
  try {
    return new URL(u).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
};
const clip = (s: string) => [...s].slice(0, ITEM_LIMITS.title).join('').trim();

/** A title worth keeping: not empty, not the address itself, not just its host. */
function usable(t: string, url: string): string | null {
  const s = t.replace(/\s+/g, ' ').trim();
  if (!s || s === url || s.replace(/\/$/, '') === url.replace(/\/$/, '')) return null;
  if (/^https?:\/\//i.test(s)) return null;
  // The address without its scheme (what some apps give as the 「name」 of a link) is no title either.
  const bare = (x: string) => x.replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/$/, '').toLowerCase();
  if (bare(s) === bare(url)) return null;
  const host = hostOf(url);
  if (host && (s.toLowerCase() === host.toLowerCase() || s.toLowerCase() === `www.${host}`.toLowerCase())) return null;
  return clip(s) || null;
}

/** The address and (if any) title of what was shared; null when there is no http(s) address in it. */
export function readQuickSave(body: QuickSaveInput): QuickSaveRead | null {
  const fields = [text(body.url), text(body.input), text(body.text)];
  let url: string | null = null;
  let around = '';
  for (const f of fields) {
    const u = firstUrl(f);
    if (u) {
      url = u;
      around = f.replace(u, ' ');
      break;
    }
  }
  if (!url) return null;
  const given = usable(text(body.title).replace(URL_IN_TEXT, ' '), url);
  // 「标题 - https://…」: what is left around the address, without separators at the ends.
  const rest = usable(around.replace(URL_IN_TEXT, ' ').replace(/^[\s\-–—|:：·•。，、；！？.,;!?]+|[\s\-–—|:：·•。，、；！？.,;!?]+$/gu, ''), url);
  return { url, title: given ?? rest };
}

/** The title to save when none came with the page and none could be read: its host name. */
export const fallbackTitle = (url: string) => clip(hostOf(url) || url);
