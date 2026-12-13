import { MAX_SHORTCUT_DEVICES, type ChangesResponse, type DeviceInfo, type QuickSaveAnswer, type ShortcutGrant, type SnapshotResponse } from '@nexus/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DIALECTS } from '../db/testing';
import { buildTestApp, write, type TestApp } from '../testing/app';
import { fakeIdp } from '../testing/fake-idp';

/**
 * v0.5 收藏到 Nexus（iOS 快捷指令）: the authorization made on the 下载中心 page (signed in, no
 * pairing), and POST /api/v2/quick-save — token only, add only, into the chosen group, duplicates
 * reported, every answer with a sentence to show. SQLite and PostgreSQL.
 */
vi.setConfig({ testTimeout: 60_000 });
type Json = Record<string, unknown> & { code?: string; message?: string; error?: { code: string } };

let t: TestApp | null = null;
afterEach(async () => {
  await t?.close();
  t = null;
});

const titles: Record<string, string | null> = {};
/** v0.5.1: how the page of an address answers — a title, nothing, an error, or later (a promise). */
const pages: Record<string, () => Promise<string | null>> = {};
async function setup(dialect: 'sqlite' | 'pg', items = 5) {
  const fetched: string[] = [];
  t = await buildTestApp({
    dialect,
    idp: await fakeIdp(),
    quotas: { items, wallpapers: 50, icons: 200, storageBytes: 1 << 30, groups: 100 },
    pageTitle: async (url) => {
      fetched.push(url);
      return pages[url] ? pages[url]() : (titles[url] ?? null);
    },
  });
  const app = t;
  const as = async (sub: string) => {
    const cookie = (await app.loginOidc({ sub, email: `${sub}@example.org` })).cookie;
    const req = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const res = await app.app.request(path, { method, headers: { ...write, cookie, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, body: (await res.json().catch(() => ({}))) as Json };
    };
    const snapshot = async () => (await req('GET', '/api/v2/snapshot')).body as unknown as SnapshotResponse;
    const grant = async (body: Record<string, unknown> = {}, ua = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)') => req('POST', '/api/devices/shortcut', body, { 'user-agent': ua });
    return { req, snapshot, grant, cookie };
  };
  /** As the shortcut sends it: its token, JSON, no Nexus client header, no cookie. */
  const share = async (token: string | null, body: unknown, type = 'application/json') => {
    const res = await app.app.request('/api/v2/quick-save', { method: 'POST', headers: { 'content-type': type, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: typeof body === 'string' ? body : JSON.stringify(body) });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Json & Partial<QuickSaveAnswer> };
  };
  return { app, as, share, fetched };
}

describe.each(DIALECTS)('v0.5 收藏到 Nexus（%s）', (dialect) => {
  it('授权：登录后在下载中心生成，只能添加，名称来自设备；令牌只出现一次；列表里是「快捷指令」', async () => {
    const { app, as } = await setup(dialect);
    const a = await as(`qs-grant-${dialect}`);
    const res = await a.grant();
    expect(res.status).toBe(201);
    const grant = res.body as unknown as ShortcutGrant;
    expect(grant.token).toMatch(/^nxd_/);
    expect(grant.device).toMatchObject({ name: '收藏到 Nexus · iPhone', kind: 'shortcut', scopes: ['items:add'], folderId: null });
    const list = (await a.req('GET', '/api/devices')).body as unknown as DeviceInfo[];
    expect(list).toEqual([expect.objectContaining({ id: grant.device.id, kind: 'shortcut', folderId: null })]);
    expect(JSON.stringify(list)).not.toContain(grant.token);
    // Only a session can make one: no cookie, no authorization.
    const anon = await app.app.request('/api/devices/shortcut', { method: 'POST', headers: write, body: '{}' });
    expect(anon.status).toBe(401);
    // A group that does not exist is refused; at most MAX_SHORTCUT_DEVICES of them.
    expect((await a.grant({ folderId: 'nope' })).status).toBe(400);
    for (let i = 1; i < MAX_SHORTCUT_DEVICES; i++) expect((await a.grant()).status).toBe(201);
    const over = await a.grant();
    expect([over.status, over.body.error?.code]).toEqual([422, 'quota_exceeded']);
  });

  it('保存：网址与标题；再分享一次是「已经收藏过」；按设定的分组；分组删掉后放未分组；别的设备随后读到', async () => {
    const { as, share } = await setup(dialect);
    const a = await as(`qs-save-${dialect}`);
    const token = ((await a.grant({ folderId: 'work' })).body as unknown as ShortcutGrant).token;
    const before = (await a.req('GET', '/api/config')).body as { revision: number };
    const saved = await share(token, { url: 'https://example.org/a', title: '一篇文章' });
    expect(saved.status).toBe(201);
    expect(saved.body).toMatchObject({ ok: true, result: 'created', title: '一篇文章', url: 'https://example.org/a', group: '工作', message: '已收藏「一篇文章」到「工作」' });
    const item = (await a.snapshot()).items.find((i) => i.url === 'https://example.org/a')!;
    expect(item).toMatchObject({ title: '一篇文章', folderId: 'work', source: 'shortcut', kind: 'page', pinned: false });
    // The account's revision moved: the web app and the extension pick it up like any change.
    expect(((await a.req('GET', '/api/config')).body as { revision: number }).revision).toBeGreaterThan(before.revision);

    const again = await share(token, { url: 'https://example.org/a', title: '别的标题' });
    expect([again.status, again.body.result, again.body.message]).toEqual([200, 'exists', '已经收藏过了：「一篇文章」在「工作」']);
    expect((await a.snapshot()).items.filter((i) => i.url === 'https://example.org/a')).toHaveLength(1);

    // The group it saves into is gone: 未分组 (the authorization keeps working).
    expect((await a.req('POST', '/api/config/ops', { clientId: 'web', batchId: 'b-del-work-1', ops: [{ type: 'group.delete', groupId: 'work' }] })).status).toBe(200);
    const unfiled = await share(token, { url: 'https://example.org/b', title: 'B' });
    expect([unfiled.status, unfiled.body.group]).toEqual([201, '未分组']);
  });

  it('读法：Safari 网页、只有网址（先存域名，随后换成网页标题；读不到保留域名）、App 分享的一句话、表单与纯文本', async () => {
    const { app, as, share, fetched } = await setup(dialect);
    const a = await as(`qs-read-${dialect}`);
    const token = ((await a.grant()).body as unknown as ShortcutGrant).token;
    titles['https://news.example.org/p/1'] = '读到的标题';
    // Chrome / Edge: only the address (the title field is the address itself) → saved under the host
    // name at once (v0.5.1), the page's title replaces it right after.
    const chrome = await share(token, { input: 'https://news.example.org/p/1', title: 'https://news.example.org/p/1' });
    expect([chrome.status, chrome.body.title, chrome.body.titlePending]).toEqual([201, 'news.example.org', true]);
    expect(chrome.body.message).toBe('已收藏「news.example.org」到「未分组」，网页标题稍后自动补上');
    await app.settle();
    expect(fetched).toEqual(['https://news.example.org/p/1']);
    expect((await a.snapshot()).items.find((i) => i.url === 'https://news.example.org/p/1')!.title).toBe('读到的标题');
    // Nothing readable: the host name stays.
    const bare = await share(token, { url: ['https://www.quiet.example.org/x'] });
    expect([bare.status, bare.body.title]).toEqual([201, 'quiet.example.org']);
    await app.settle();
    expect((await a.snapshot()).items.find((i) => i.url === 'https://www.quiet.example.org/x')!.title).toBe('quiet.example.org');
    // An app shares a sentence: the address without the full stop after it, the words around it.
    const sentence = await share(token, '看看这个 - 好文章推荐 https://blog.example.org/post?id=7。', 'text/plain');
    expect([sentence.status, sentence.body.url, sentence.body.title]).toEqual([201, 'https://blog.example.org/post?id=7', '看看这个 - 好文章推荐']);
    const form = await share(token, new URLSearchParams({ url: 'https://form.example.org/', title: '表单' }).toString(), 'application/x-www-form-urlencoded');
    expect([form.status, form.body.title]).toEqual([201, '表单']);
    // The given title wins: no fetch for those, no 「稍后补上」.
    expect(fetched).toEqual(['https://news.example.org/p/1', 'https://www.quiet.example.org/x']);
    expect([form.body.titlePending, form.body.message]).toEqual([undefined, '已收藏「表单」到「未分组」']);
    const none = await share(token, { input: '没有链接的一段话' });
    expect([none.status, none.body.code]).toEqual([422, 'NO_URL']);
    expect(none.body.message).toContain('分享');
    const unsafe = await share(token, { url: 'javascript:alert(1)' });
    expect(unsafe.status).toBe(422);
    // The item limit applies (5 here): a clear sentence, nothing saved.
    await share(token, { url: 'https://four.example.org/', title: '4' });
    const full = await share(token, { url: 'https://six.example.org/', title: '6' });
    expect([full.status, full.body.code]).toEqual([409, 'QUOTA_EXCEEDED']);
    expect(full.body.message).toContain('最多');
  });

  it('权限：只认令牌、不认登录；快捷指令令牌只能添加；撤销后如实说明；扩展令牌看各自的权限', async () => {
    const { app, as, share } = await setup(dialect);
    const a = await as(`qs-auth-${dialect}`);
    const grant = (await a.grant()).body as unknown as ShortcutGrant;
    // No token: 401 with what to do — and a signed-in browser's cookie is not accepted on this path.
    const none = await share(null, { url: 'https://x.example.org/' });
    expect([none.status, none.body.code]).toEqual([401, 'SHORTCUT_UNAUTHORIZED']);
    expect(none.body.message).toContain('下载中心');
    const cookieOnly = await app.app.request('/api/v2/quick-save', { method: 'POST', headers: { ...write, cookie: a.cookie }, body: JSON.stringify({ url: 'https://x.example.org/' }) });
    expect(cookieOnly.status).toBe(401);
    expect((await a.snapshot()).items).toEqual([]);
    // A 快捷指令 token reads nothing and changes nothing else.
    const bearer = { authorization: `Bearer ${grant.token}` };
    for (const [method, path, body] of [
      ['GET', '/api/v2/folders', undefined],
      ['GET', '/api/v2/snapshot', undefined],
      ['GET', '/api/v2/items?url=https%3A%2F%2Fx.example.org%2F', undefined],
      ['POST', '/api/v2/items', { opId: 'op-qs-items-1', item: { title: 'x', url: 'https://x.example.org/' } }],
      ['GET', '/api/sync/config', undefined],
    ] as const) {
      const res = await app.app.request(path, { method, headers: { ...write, ...bearer }, body: body ? JSON.stringify(body) : undefined });
      expect([path, res.status]).toEqual([path, 403]);
    }
    // Revoked in the device list: the shortcut says so.
    expect((await a.req('DELETE', `/api/devices/${grant.device.id}`)).status).toBe(200);
    const revoked = await share(grant.token, { url: 'https://x.example.org/' });
    expect([revoked.status, revoked.body.code]).toEqual([401, 'DEVICE_REVOKED']);
    expect(revoked.body.message).toContain('重新生成授权码');
    // An extension token: with items:write it may use this path too; read-only it may not.
    const owner = (await app.deps.users.byIdentity(app.deps.env.oidc!.issuer, `qs-auth-${dialect}`))!.id;
    const reader = (await app.deps.devices.create(owner, '扩展', '', ['config:read'])).token;
    expect((await share(reader, { url: 'https://x.example.org/' })).status).toBe(403);
    const writer = (await app.deps.devices.create(owner, '扩展', '', ['config:read', 'items:read', 'items:write'])).token;
    expect((await share(writer, { url: 'https://x.example.org/', title: 'X' })).status).toBe(201);
  });

  it('分组：在设备列表里改保存位置；只能改自己的快捷指令', async () => {
    const { as, share } = await setup(dialect);
    const a = await as(`qs-folder-${dialect}`);
    const b = await as(`qs-folder-b-${dialect}`);
    const grant = (await a.grant()).body as unknown as ShortcutGrant;
    const list = (await a.req('PATCH', `/api/devices/${grant.device.id}`, { folderId: 'life' })).body as unknown as DeviceInfo[];
    expect(list.find((d) => d.id === grant.device.id)!.folderId).toBe('life');
    expect((await share(grant.token, { url: 'https://life.example.org/', title: 'L' })).body.group).toBe('生活');
    expect((await b.req('PATCH', `/api/devices/${grant.device.id}`, { folderId: 'work' })).status).toBe(404);
    expect((await a.req('PATCH', `/api/devices/${grant.device.id}`, { folderId: 'nope' })).status).toBe(400);
    expect((await a.req('PATCH', `/api/devices/${grant.device.id}`, { folderId: null })).status).toBe(200);
    expect((await share(grant.token, { url: 'https://none.example.org/', title: 'N' })).body.group).toBe('未分组');
  });
  it('v0.5.1 没有标题（缺少、空字符串、只有空格）：先用域名保存并立即回答，不等网页；随后换成网页标题，走正常同步', async () => {
    const { app, as, share, fetched } = await setup(dialect, 50);
    const a = await as(`qs-later-${dialect}`);
    const token = ((await a.grant({ folderId: 'work' })).body as unknown as ShortcutGrant).token;
    // The page answers only when we say so: the save must not wait for it.
    let release!: (title: string | null) => void;
    pages['https://slow.example.org/a'] = () => new Promise((ok) => (release = ok));
    const snap = await a.snapshot();
    const before = ((await a.req('GET', '/api/config')).body as { revision: number }).revision;
    const saved = await share(token, { url: 'https://slow.example.org/a' });
    expect(saved.status).toBe(201);
    expect(saved.body).toMatchObject({ result: 'created', title: 'slow.example.org', group: '工作', titlePending: true, message: '已收藏「slow.example.org」到「工作」，网页标题稍后自动补上' });
    expect(fetched).toEqual(['https://slow.example.org/a']);
    const item = (await a.snapshot()).items.find((i) => i.url === 'https://slow.example.org/a')!;
    expect([item.title, item.version, item.folderId]).toEqual(['slow.example.org', 1, 'work']);
    // Shared again while the title is still being read: 「已经收藏过」 at once, nothing fetched again.
    const again = await share(token, { url: 'https://slow.example.org/a' });
    expect([again.status, again.body.result, again.body.titlePending]).toEqual([200, 'exists', undefined]);
    expect(fetched).toHaveLength(1);
    release('  慢慢读到的\n 标题 ');
    await app.settle();
    const after = (await a.snapshot()).items.find((i) => i.id === item.id)!;
    expect([after.title, after.version, after.folderId]).toEqual(['慢慢读到的 标题', 2, 'work']);
    // A normal change: the account revision moved and the change feed has it (other devices sync it).
    expect(((await a.req('GET', '/api/config')).body as { revision: number }).revision).toBeGreaterThan(before + 1);
    const changes = ((await a.req('GET', `/api/v2/changes?cursor=${encodeURIComponent(snap.cursor)}`)).body as unknown as ChangesResponse).changes.filter((c) => c.id === item.id);
    expect(changes.map((c) => [c.action, c.version])).toEqual([
      ['upsert', 1],
      ['upsert', 2],
    ]);
    expect(changes.at(-1)!.item?.title).toBe('慢慢读到的 标题');

    // An empty title and one of spaces are the same as none.
    titles['https://empty.example.org/'] = '空标题的网页';
    titles['https://spaces.example.org/'] = '空格标题的网页';
    for (const [url, body] of [
      ['https://empty.example.org/', { url: 'https://empty.example.org/', title: '' }],
      ['https://spaces.example.org/', { url: 'https://spaces.example.org/', title: '   ' }],
    ] as const) {
      const res = await share(token, body);
      expect([res.status, res.body.titlePending, res.body.title]).toEqual([201, true, new URL(url).hostname]);
    }
    await app.settle();
    const titlesNow = Object.fromEntries((await a.snapshot()).items.map((i) => [i.url, i.title]));
    expect([titlesNow['https://empty.example.org/'], titlesNow['https://spaces.example.org/']]).toEqual(['空标题的网页', '空格标题的网页']);
  });

  it('v0.5.1 读不到标题（不可达、超时、拒绝、出错）：收藏照常，保留域名，不改版本', async () => {
    const { app, as, share } = await setup(dialect, 50);
    const a = await as(`qs-fail-${dialect}`);
    const token = ((await a.grant()).body as unknown as ShortcutGrant).token;
    // What the fetcher gives for an unreachable host, a timeout or a 403 is null; it may also throw.
    pages['https://down.example.org/'] = async () => null;
    pages['https://throws.example.org/'] = async () => {
      throw new Error('ECONNRESET');
    };
    pages['https://same.example.org/'] = async () => 'same.example.org';
    for (const url of ['https://down.example.org/', 'https://throws.example.org/', 'https://same.example.org/']) {
      const res = await share(token, { url });
      expect([url, res.status, res.body.title]).toEqual([url, 201, new URL(url).hostname]);
    }
    const revision = ((await a.req('GET', '/api/config')).body as { revision: number }).revision;
    await app.settle();
    for (const i of (await a.snapshot()).items) expect([i.url, i.title, i.version]).toEqual([i.url, new URL(i.url).hostname, 1]);
    // Nothing changed afterwards: no new revision for 「no title found」.
    expect(((await a.req('GET', '/api/config')).body as { revision: number }).revision).toBe(revision);
  });

  it('v0.5.1 后台读到标题之前，标题被手动改过或收藏被删除：都不覆盖', async () => {
    const { app, as, share } = await setup(dialect, 50);
    const a = await as(`qs-race-${dialect}`);
    const token = ((await a.grant()).body as unknown as ShortcutGrant).token;
    const urls = ['https://edited.example.org/', 'https://renamed-back.example.org/', 'https://deleted.example.org/', 'https://moved.example.org/'];
    const waiting: Record<string, (t: string) => void> = {};
    for (const url of urls) pages[url] = () => new Promise((ok) => (waiting[url] = ok));
    const ids: Record<string, string> = {};
    for (const url of urls) {
      expect((await share(token, { url })).status).toBe(201);
      ids[url] = (await a.snapshot()).items.find((i) => i.url === url)!.id;
    }
    // Edited on another device in the meantime.
    expect((await a.req('PATCH', `/api/v2/items/${ids['https://edited.example.org/']}`, { opId: 'op-qs-race-edit', baseVersion: 1, patch: { title: '我改的标题' } })).status).toBe(200);
    // Edited, then set back to the host name by hand: still someone's choice, not ours to replace.
    expect((await a.req('PATCH', `/api/v2/items/${ids['https://renamed-back.example.org/']}`, { opId: 'op-qs-race-back-1', baseVersion: 1, patch: { title: '临时' } })).status).toBe(200);
    expect((await a.req('PATCH', `/api/v2/items/${ids['https://renamed-back.example.org/']}`, { opId: 'op-qs-race-back-2', baseVersion: 2, patch: { title: 'renamed-back.example.org' } })).status).toBe(200);
    // Deleted.
    expect((await a.req('DELETE', `/api/v2/items/${ids['https://deleted.example.org/']}?opId=op-qs-race-del&baseVersion=1`)).status).toBe(200);
    // Only moved to another group: the title was not touched, so the page's title still comes in.
    expect((await a.req('PATCH', `/api/v2/items/${ids['https://moved.example.org/']}`, { opId: 'op-qs-race-move', baseVersion: 1, patch: { folderId: 'life' } })).status).toBe(200);
    // Every page is being read by now (the reads started right after each answer).
    await vi.waitFor(() => expect(Object.keys(waiting).sort()).toEqual([...urls].sort()));
    for (const [url, done] of Object.entries(waiting)) done(`网页标题 ${new URL(url).hostname}`);
    await app.settle();
    const now = Object.fromEntries((await a.snapshot()).items.map((i) => [i.url, i]));
    expect(now['https://edited.example.org/']!.title).toBe('我改的标题');
    expect(now['https://renamed-back.example.org/']!.title).toBe('renamed-back.example.org');
    expect(now['https://deleted.example.org/']).toBeUndefined();
    const gone = await app.db.get<{ title: string; deleted_at: number | null }>('select title, deleted_at from items where id = ?', [ids['https://deleted.example.org/']!]);
    expect([gone?.title, gone?.deleted_at !== null]).toEqual(['deleted.example.org', true]);
    expect([now['https://moved.example.org/']!.title, now['https://moved.example.org/']!.folderId]).toEqual(['网页标题 moved.example.org', 'life']);
  });
});
