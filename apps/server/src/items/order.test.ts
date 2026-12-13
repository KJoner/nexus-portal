import { type Config, type CreateFavoritesAnswer, type MoveItemsAnswer, type SnapshotResponse } from '@nexus/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DIALECTS } from '../db/testing';
import { buildTestApp, write, type TestApp } from '../testing/app';
import { fakeIdp } from '../testing/fake-idp';

/**
 * v0.5 首页快捷方式与服务的拖动排序（服务端）：两种新的写入各自只改自己的次序——
 * 首页快捷方式只改 pins，服务只改 servicePosition；分组内顺序、所在分组、固定状态都不动。
 * SQLite 与 PostgreSQL 各跑一遍。
 */
vi.setConfig({ testTimeout: 60_000 });
let n = 0;
const op = (p = 'op') => `${p}-${Date.now().toString(36)}-${++n}`;
type Json = Record<string, unknown> & { code?: string; details?: Record<string, unknown> };

let t: TestApp | null = null;
afterEach(async () => {
  await t?.close();
  t = null;
});

async function setup(dialect: 'sqlite' | 'pg') {
  t = await buildTestApp({ dialect, idp: await fakeIdp(), quotas: { items: 1000, wallpapers: 50, icons: 200, storageBytes: 1 << 30, groups: 100 } });
  const app = t;
  const as = async (sub: string) => {
    const cookie = (await app.loginOidc({ sub, email: `${sub}@example.org` })).cookie;
    const req = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const res = await app.app.request(path, { method, headers: { ...write, cookie, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, body: (await res.json().catch(() => ({}))) as Json };
    };
    const snapshot = async () => (await req('GET', '/api/v2/snapshot')).body as unknown as SnapshotResponse;
    const config = async () => ((await req('GET', '/api/config')).body as unknown as { config: Config }).config;
    const add = async (items: { title: string; url: string; folderId?: string; service?: boolean }[], pin = false) =>
      ((await req('POST', '/api/v2/favorites', { opId: op('f'), pin, items: items.map(({ service, ...i }) => ({ kind: 'app', ...i, ...(service ? { app: { kind: 'service' } } : {}) })) })).body as unknown as CreateFavoritesAnswer).results.map((r) => r.item);
    return { req, snapshot, config, add };
  };
  return { app, as };
}

const titles = (s: SnapshotResponse, ids: readonly string[]) => ids.map((id) => s.items.find((i) => i.id === id)!.title);
const inGroup = (s: SnapshotResponse, folderId: string) => s.items.filter((i) => i.folderId === folderId).sort((a, b) => a.position - b.position).map((i) => i.title);
/** 「服务」 as 我的收藏 shows it (same rule as serviceOrder). */
const services = (s: SnapshotResponse, c: Config) => {
  const rank = new Map(c.categories.map((k, i) => [k.id, i]));
  return s.items
    .filter((i) => i.app?.kind === 'service')
    .sort((a, b) => {
      const pa = a.servicePosition ?? null;
      const pb = b.servicePosition ?? null;
      if (pa !== null && pb !== null) return pa - pb;
      if (pa !== null) return -1;
      if (pb !== null) return 1;
      return (rank.get(a.folderId) ?? 1e6) - (rank.get(b.folderId) ?? 1e6) || a.position - b.position;
    })
    .map((i) => i.title);
};

describe.each(DIALECTS)('v0.5 首页快捷方式与服务排序 (%s)', (dialect) => {
  it('首页快捷方式：跨分组移动一块，只改 pins；分组、分组内顺序、固定状态都不变；锚点失效如实拒绝', async () => {
    const { as } = await setup(dialect);
    const a = await as(`pins-${dialect}`);
    const [w1, w2] = await a.add([{ title: 'W1', url: 'https://p.example.org/w1', folderId: 'work' }, { title: 'W2', url: 'https://p.example.org/w2', folderId: 'work' }], true);
    const [l1, l2] = await a.add([{ title: 'L1', url: 'https://p.example.org/l1', folderId: 'life' }, { title: 'L2', url: 'https://p.example.org/l2', folderId: 'life' }], true);
    const before = await a.snapshot();
    expect(titles(before, before.pins)).toEqual(['W1', 'W2', 'L1', 'L2']);
    const groups = { work: inGroup(before, 'work'), life: inGroup(before, 'life') };

    // L2 to the front, then W1 + L1 (a selected block) after W2.
    const first = await a.req('POST', '/api/v2/order/pins', { opId: op('p'), ids: [l2!.id], afterId: null });
    expect(first.status).toBe(200);
    expect(titles(await a.snapshot(), first.body.pins as string[])).toEqual(['L2', 'W1', 'W2', 'L1']);
    const block = await a.req('POST', '/api/v2/order/pins', { opId: op('p'), ids: [w1!.id, l1!.id], afterId: w2!.id });
    expect(block.status).toBe(200);
    const after = await a.snapshot();
    expect(titles(after, after.pins)).toEqual(['L2', 'W2', 'W1', 'L1']);
    // The home page shows that order; nothing else moved.
    expect(titles(after, (await a.config()).pins)).toEqual(['L2', 'W2', 'W1', 'L1']);
    expect({ work: inGroup(after, 'work'), life: inGroup(after, 'life') }).toEqual(groups);
    for (const i of [w1, w2, l1, l2]) {
      const now = after.items.find((x) => x.id === i!.id)!;
      expect([now.folderId, now.pinned, now.position, now.version]).toEqual([i!.folderId, true, i!.position, i!.version]);
    }

    // A favorite no longer pinned, or an anchor no longer pinned: ORDER_CONFLICT with the order now.
    expect((await a.req('DELETE', `/api/v2/pins/${w2!.id}?opId=${op('u')}`)).status).toBe(200);
    const stale = await a.req('POST', '/api/v2/order/pins', { opId: op('p'), ids: [l1!.id], afterId: w2!.id });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('ORDER_CONFLICT');
    expect(stale.body.details?.order).toEqual([l2!.id, w1!.id, l1!.id]);
    const gone = await a.req('POST', '/api/v2/order/pins', { opId: op('p'), ids: [w2!.id], afterId: null });
    expect(gone.status).toBe(409);
    expect(titles(await a.snapshot(), (await a.snapshot()).pins)).toEqual(['L2', 'W1', 'L1']);

    // Same opId again: the stored answer, applied once.
    const id = op('p');
    const once = await a.req('POST', '/api/v2/order/pins', { opId: id, ids: [l1!.id], afterId: null });
    const replay = await a.req('POST', '/api/v2/order/pins', { opId: id, ids: [l1!.id], afterId: null });
    expect(replay.body).toEqual(once.body);
    expect((await a.req('POST', '/api/v2/order/pins', { opId: id, ids: [w1!.id], afterId: null })).body.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('服务：自己的顺序，与分组内顺序、首页固定互不改写；第一次排序给全部服务编号；之后只写移动的那几条', async () => {
    const { as } = await setup(dialect);
    const a = await as(`svc-${dialect}`);
    const [s1, s2] = await a.add([{ title: 'S1', url: 'https://s.example.org/1', folderId: 'work', service: true }, { title: 'S2', url: 'https://s.example.org/2', folderId: 'work', service: true }]);
    const [s3] = await a.add([{ title: 'S3', url: 'https://s.example.org/3', folderId: 'life', service: true }], true);
    await a.add([{ title: 'Site', url: 'https://s.example.org/site', folderId: 'work' }]);
    const before = await a.snapshot();
    const config = await a.config();
    // Never ordered: groups in tree order, then their own order.
    expect(services(before, config)).toEqual(['S1', 'S2', 'S3']);
    expect(before.items.every((i) => (i.servicePosition ?? null) === null)).toBe(true);
    const groups = { work: inGroup(before, 'work'), life: inGroup(before, 'life') };

    // S3 (in another group, pinned) to the front of 服务.
    const mv = await a.req('POST', '/api/v2/order/services', { opId: op('s'), ids: [s3!.id], afterId: null, baseVersions: { [s3!.id]: s3!.version } });
    expect(mv.status).toBe(200);
    // The first order numbers every service (they had none).
    expect((mv.body as unknown as MoveItemsAnswer).items.map((i) => [i.title, i.servicePosition])).toEqual(
      expect.arrayContaining([
        ['S3', 1],
        ['S1', 2],
        ['S2', 3],
      ]),
    );
    let now = await a.snapshot();
    expect(services(now, config)).toEqual(['S3', 'S1', 'S2']);
    expect({ work: inGroup(now, 'work'), life: inGroup(now, 'life') }).toEqual(groups);
    expect(now.pins).toEqual(before.pins);
    expect(now.items.find((i) => i.id === s3!.id)!.folderId).toBe('life');

    // The home page's services carry their place (the drawer and 快速打开 sort by it).
    const home = (await a.config()).apps.filter((x) => x.kind === 'service');
    expect(Object.fromEntries(home.map((x) => [x.name, x.servicePosition]))).toEqual({ S3: 1, S1: 2, S2: 3 });

    // Then only the moved one is written (between its neighbours).
    const v1 = now.items.find((i) => i.id === s1!.id)!.version;
    const v3 = now.items.find((i) => i.id === s3!.id)!.version;
    const again = await a.req('POST', '/api/v2/order/services', { opId: op('s'), ids: [s2!.id], afterId: s3!.id });
    expect((again.body as unknown as MoveItemsAnswer).items.map((i) => i.title)).toEqual(['S2']);
    now = await a.snapshot();
    expect(services(now, config)).toEqual(['S3', 'S2', 'S1']);
    expect(now.items.find((i) => i.id === s1!.id)!.version).toBe(v1);
    expect(now.items.find((i) => i.id === s3!.id)!.version).toBe(v3);
    expect({ work: inGroup(now, 'work'), life: inGroup(now, 'life') }).toEqual(groups);

    // A group move afterwards leaves the services' order alone (and the reverse was checked above).
    await a.req('POST', '/api/v2/items/move', { opId: op('m'), ids: [s1!.id], folderId: 'work', afterId: null });
    expect(services(await a.snapshot(), config)).toEqual(['S3', 'S2', 'S1']);
  });

  it('服务：别处排过（baseVersions）是 FIELD_CONFLICT；不是服务、锚点不是服务都拒绝；设备令牌不能调用', async () => {
    const { app, as } = await setup(dialect);
    const a = await as(`svc-conflict-${dialect}`);
    const [s1, s2] = await a.add([{ title: 'S1', url: 'https://c.example.org/1', service: true }, { title: 'S2', url: 'https://c.example.org/2', service: true }]);
    const [site] = await a.add([{ title: 'Site', url: 'https://c.example.org/site' }]);
    expect((await a.req('POST', '/api/v2/order/services', { opId: op('s'), ids: [s2!.id], afterId: null })).status).toBe(200);
    const stale = await a.req('POST', '/api/v2/order/services', { opId: op('s'), ids: [s2!.id], afterId: s1!.id, baseVersions: { [s2!.id]: s2!.version } });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('FIELD_CONFLICT');
    expect(stale.body.details?.conflictFields).toEqual(['servicePosition']);
    const notService = await a.req('POST', '/api/v2/order/services', { opId: op('s'), ids: [site!.id], afterId: null });
    expect([notService.status, notService.body.code]).toEqual([409, 'ORDER_CONFLICT']);
    const badAnchor = await a.req('POST', '/api/v2/order/services', { opId: op('s'), ids: [s1!.id], afterId: site!.id });
    expect([badAnchor.status, badAnchor.body.code]).toEqual([409, 'ORDER_CONFLICT']);
    const self = await a.req('POST', '/api/v2/order/services', { opId: op('s'), ids: [s1!.id], afterId: s1!.id });
    expect([self.status, self.body.code]).toEqual([409, 'ORDER_CONFLICT']);

    // Session only: a browser extension's token reorders nothing here.
    const ownerId = (await app.deps.users.byIdentity(app.deps.env.oidc!.issuer, `svc-conflict-${dialect}`))!.id;
    const token = (await app.deps.devices.create(ownerId, '扩展', '', ['config:read', 'items:read', 'items:write', 'pins:write'])).token;
    for (const path of ['/api/v2/order/services', '/api/v2/order/pins']) {
      const res = await app.app.request(path, { method: 'POST', headers: { ...write, authorization: `Bearer ${token}` }, body: JSON.stringify({ opId: op('d'), ids: [s1!.id], afterId: null }) });
      expect(res.status).toBe(401);
    }
  });
});

