import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { isAllowed, type NetPolicy } from './ip';
import { guardedLookup } from './probe';

/**
 * v0.5 收藏到 Nexus（iOS 快捷指令）: the title of a page someone shared without one (Chrome and Edge
 * on iOS share only the address). Same network policy as the remote wallpaper import — public
 * addresses only, re-checked on every redirect hop (at most 3), DNS answers checked when connecting —
 * plus a short time limit and only the beginning of the page (the title is in the head). Never
 * throws: no title is an answer (the caller falls back to the host name).
 */
const MAX_BYTES = 256 * 1024;
const TIMEOUT_MS = 5000;
const MAX_HOPS = 3;

export type TitleFetcher = (url: string) => Promise<string | null>;

export function pageTitleFetcher(policy: NetPolicy, opts: { timeoutMs?: number; maxBytes?: number } = {}): TitleFetcher {
  return async (raw) => {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return null;
    }
    try {
      const page = await head(url, policy, opts.timeoutMs ?? TIMEOUT_MS, opts.maxBytes ?? MAX_BYTES, 0);
      return page ? titleOf(page.body, page.charset) : null;
    } catch {
      return null;
    }
  };
}

function head(url: URL, policy: NetPolicy, timeoutMs: number, maxBytes: number, hops: number): Promise<{ body: Buffer; charset: string | null } | null> {
  return new Promise((resolve) => {
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) return resolve(null);
    const literal = url.hostname.replace(/^\[|\]$/g, '');
    if (isIP(literal) && !isAllowed(literal, policy)) return resolve(null);
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
    let done = false;
    const finish = (v: { body: Buffer; charset: string | null } | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      req.destroy();
      resolve(v);
    };
    const req = send(url, { method: 'GET', lookup: guardedLookup(policy), headers: { accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1', 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8', 'user-agent': 'Mozilla/5.0 (compatible; NexusPortal/1; +page-title)' }, agent: false }, (res: IncomingMessage) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        if (hops >= MAX_HOPS) return finish(null);
        let next: URL;
        try {
          next = new URL(res.headers.location, url);
        } catch {
          return finish(null);
        }
        done = true;
        clearTimeout(timer);
        req.destroy();
        return void head(next, policy, timeoutMs, maxBytes, hops + 1).then(resolve, () => resolve(null));
      }
      const type = String(res.headers['content-type'] ?? '').toLowerCase();
      if (status >= 400 || (type && !/text\/html|application\/xhtml/.test(type))) {
        res.resume();
        return finish(null);
      }
      const charset = /charset=([\w-]+)/.exec(type)?.[1] ?? null;
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        chunks.push(c);
        size += c.length;
        // Enough: the title is in the head, and the head is at the start.
        if (size >= maxBytes || /<\/title>/i.test(c.toString('latin1'))) finish({ body: Buffer.concat(chunks).subarray(0, maxBytes), charset });
      });
      res.on('end', () => finish({ body: Buffer.concat(chunks), charset }));
      res.on('error', () => finish(null));
    });
    const timer = setTimeout(() => finish(null), timeoutMs);
    req.on('error', () => finish(null));
    req.end();
  });
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (m, e: string) => {
    const k = e.toLowerCase();
    if (k.startsWith('#x')) return safeChar(parseInt(k.slice(2), 16)) ?? m;
    if (k.startsWith('#')) return safeChar(parseInt(k.slice(1), 10)) ?? m;
    return ENTITIES[k] ?? m;
  });
}
const safeChar = (n: number) => (Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : null);

/** The page's title: og:title, else <title>; whitespace collapsed, at most 200 characters. Exported for tests. */
export function titleOf(body: Buffer, headerCharset: string | null): string | null {
  const ascii = body.toString('latin1');
  const metaCharset = /<meta[^>]+charset=["']?([\w-]+)/i.exec(ascii)?.[1] ?? null;
  const charset = (headerCharset ?? metaCharset ?? 'utf-8').toLowerCase();
  let text: string;
  try {
    text = new TextDecoder(charset === 'gb2312' ? 'gbk' : charset).decode(body);
  } catch {
    text = body.toString('utf8');
  }
  const og = /<meta[^>]+property=["']og:title["'][^>]*content=["']([^"']*)["']/i.exec(text)?.[1] ?? /<meta[^>]+content=["']([^"']*)["'][^>]*property=["']og:title["']/i.exec(text)?.[1];
  const tag = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(text)?.[1];
  for (const raw of [og, tag]) {
    if (!raw) continue;
    const clean = decodeEntities(raw).replace(/\s+/g, ' ').trim();
    if (clean) return [...clean].slice(0, 200).join('');
  }
  return null;
}
