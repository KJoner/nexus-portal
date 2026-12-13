import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { pageTitleFetcher, titleOf } from './title';

/** v0.5 收藏到 Nexus: the title of a page shared without one. */
describe('titleOf', () => {
  it('og:title first, then <title>; entities decoded, spaces collapsed', () => {
    expect(titleOf(Buffer.from('<html><head><title> A &amp; B\n  C </title></head>'), null)).toBe('A & B C');
    expect(titleOf(Buffer.from('<meta property="og:title" content="来自 OG &#x4e2d;"><title>T</title>'), null)).toBe('来自 OG 中');
    expect(titleOf(Buffer.from('<meta content="反过来" property="og:title">'), null)).toBe('反过来');
    expect(titleOf(Buffer.from('<p>no title</p>'), null)).toBeNull();
  });
  it('the page charset (header or meta), e.g. GBK', () => {
    const gbk = Buffer.from([0x3c, 0x74, 0x69, 0x74, 0x6c, 0x65, 0x3e, 0xd6, 0xd0, 0xce, 0xc4, 0x3c, 0x2f, 0x74, 0x69, 0x74, 0x6c, 0x65, 0x3e]); // <title>中文</title>
    expect(titleOf(gbk, 'gbk')).toBe('中文');
    expect(titleOf(Buffer.concat([Buffer.from('<meta charset="gb2312">'), gbk]), null)).toBe('中文');
  });
});

describe('pageTitleFetcher', () => {
  it('refuses loopback and private addresses under the public-only policy (never throws)', async () => {
    const server = createServer((_q, r) => r.end('<title>内网</title>'));
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    const port = (server.address() as AddressInfo).port;
    try {
      const publicOnly = pageTitleFetcher({ allowPrivate: false, allowLoopback: false });
      expect(await publicOnly(`http://127.0.0.1:${port}/`)).toBeNull();
      expect(await publicOnly('http://10.0.0.1/')).toBeNull();
      expect(await publicOnly('not a url')).toBeNull();
      // Allowed (as a deployment with the LAN allowed would be): read, redirects followed.
      const lan = pageTitleFetcher({ allowPrivate: true, allowLoopback: true });
      expect(await lan(`http://127.0.0.1:${port}/`)).toBe('内网');
    } finally {
      server.close();
    }
  });
  it('stops at the size limit and on time; a non-HTML answer has no title', async () => {
    const server = createServer((q, r) => {
      if (q.url === '/json') return r.writeHead(200, { 'content-type': 'application/json' }).end('{"title":"x"}');
      if (q.url === '/slow') return void setTimeout(() => r.end('<title>late</title>'), 2000);
      if (q.url === '/hop') return r.writeHead(302, { location: '/page' }).end();
      r.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<title>页面</title>');
    });
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const f = pageTitleFetcher({ allowPrivate: true, allowLoopback: true }, { timeoutMs: 500 });
      expect(await f(`${base}/json`)).toBeNull();
      expect(await f(`${base}/slow`)).toBeNull();
      expect(await f(`${base}/hop`)).toBe('页面');
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
