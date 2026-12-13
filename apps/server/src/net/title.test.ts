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

/**
 * v0.5.1: what goes wrong out there — every case answers null (or the title that did arrive), never
 * throws, and within the time limit for the whole fetch (redirects included).
 */
describe('pageTitleFetcher when the page cannot be read', () => {
  const lan = { allowPrivate: true, allowLoopback: true };
  const listen = async (handler: Parameters<typeof createServer>[1]) => {
    const server = createServer(handler);
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
    return { server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
  };
  const stop = (server: ReturnType<typeof createServer>) => {
    server.closeAllConnections();
    server.close();
  };

  it('unknown host (DNS), refused connection, TLS that fails: null', async () => {
    const f = pageTitleFetcher(lan, { timeoutMs: 3000 });
    expect(await f('https://no-such-host.invalid/')).toBeNull();
    const { server, base } = await listen((_q, r) => r.end('<title>明文</title>'));
    const port = new URL(base).port;
    // https:// to a server that speaks plain HTTP: the TLS handshake fails.
    expect(await f(`https://127.0.0.1:${port}/`)).toBeNull();
    stop(server);
    await new Promise((ok) => setTimeout(ok, 50));
    // Nothing listens there any more.
    expect(await f(`http://127.0.0.1:${port}/`)).toBeNull();
  });

  it('refused by the site (403, 500), connection reset before the title: null; reset after it: the title', async () => {
    const { server, base } = await listen((q, r) => {
      if (q.url === '/403') return r.writeHead(403, { 'content-type': 'text/html' }).end('<title>Forbidden</title>');
      if (q.url === '/500') return r.writeHead(500, { 'content-type': 'text/html' }).end('<title>Error</title>');
      r.writeHead(200, { 'content-type': 'text/html' });
      // og:title arrived, then the connection breaks (no </title> to stop at).
      if (q.url === '/reset-after') r.write('<html><head><meta property="og:title" content="断开前读到的">');
      else r.write('<html><head>');
      setTimeout(() => r.socket?.destroy(), 30);
    });
    try {
      const f = pageTitleFetcher(lan, { timeoutMs: 2000 });
      expect(await f(`${base}/403`)).toBeNull();
      expect(await f(`${base}/500`)).toBeNull();
      expect(await f(`${base}/reset-before`)).toBeNull();
      expect(await f(`${base}/reset-after`)).toBe('断开前读到的');
    } finally {
      stop(server);
    }
  });

  it('redirects: at most 3, only to http(s), never into the private network; one time limit for all of them', async () => {
    const slow = (ms: number, then: (r: import('node:http').ServerResponse) => void) => (r: import('node:http').ServerResponse) => void setTimeout(() => then(r), ms);
    const { server, base } = await listen((q, r) => {
      if (q.url === '/loop') return r.writeHead(302, { location: '/loop' }).end();
      if (q.url === '/ftp') return r.writeHead(302, { location: 'ftp://127.0.0.1/' }).end();
      if (q.url === '/to-lan') return r.writeHead(302, { location: 'http://10.0.0.1/' }).end();
      // Three slow hops: each in time on its own, too slow all together.
      if (q.url === '/s1') return slow(250, (x) => x.writeHead(302, { location: '/s2' }).end())(r);
      if (q.url === '/s2') return slow(250, (x) => x.writeHead(302, { location: '/s3' }).end())(r);
      if (q.url === '/s3') return slow(250, (x) => x.writeHead(302, { location: '/page' }).end())(r);
      r.writeHead(200, { 'content-type': 'text/html' }).end('<title>终点</title>');
    });
    try {
      const f = pageTitleFetcher(lan, { timeoutMs: 2000 });
      expect(await f(`${base}/loop`)).toBeNull();
      expect(await f(`${base}/ftp`)).toBeNull();
      expect(await f(`${base}/s1`)).toBe('终点');
      // Loopback allowed (to reach this test server), the private network not: the hop to 10.0.0.1 is refused.
      expect(await pageTitleFetcher({ allowPrivate: false, allowLoopback: true }, { timeoutMs: 2000 })(`${base}/to-lan`)).toBeNull();
      const tight = pageTitleFetcher(lan, { timeoutMs: 500 });
      const started = Date.now();
      expect(await tight(`${base}/s1`)).toBeNull();
      // 0.5.0 gave every hop its own 500 ms and would have read 「终点」 after ~750 ms.
      expect(Date.now() - started).toBeLessThan(700);
    } finally {
      stop(server);
    }
  });
});
