import { GROUP_LIMITS, groupCount, type Category, type Config, type SnapshotResponse } from '@nexus/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigRepo } from '../config/repo';
import { LEGACY_ADMIN_ID } from '../db';
import { DIALECTS, testDb } from '../db/testing';
import { buildTestApp, write, type TestApp } from '../testing/app';
import { fakeIdp } from '../testing/fake-idp';

/**
 * v0.6 分组上限按账号（NEXUS_QUOTA_GROUPS）：Chrome 书签有 50 个以上文件夹时导入不再被 50 卡住。
 * 普通账号默认 100、可配置；管理员只受上限 500（GROUP_LIMITS.total）约束；「未分组」不计数。
 * 超出时：书签导入与备份恢复把多出的文件夹并入最近的上级分组（预览里写明按哪个上限算），
 * 新建分组返回 QUOTA_EXCEEDED；上限调低后已有的分组照常改名、移动、删除。SQLite 与 PostgreSQL 各跑一遍。
 */
vi.setConfig({ testTimeout: 90_000 });
let n = 0;
const op = (p = 'op') => `${p}-${Date.now().toString(36)}-${++n}`;
type Json = Record<string, unknown> & { code?: string; details?: Record<string, unknown>; folders?: Record<string, unknown> };

let t: TestApp | null = null;
afterEach(async () => {
  await t?.close();
  t = null;
});

async function setup(dialect: 'sqlite' | 'pg', groups: number) {
  t = await buildTestApp({ dialect, idp: await fakeIdp(), legacyPasswordLogin: 'on', quotas: { items: 1000, wallpapers: 50, icons: 200, storageBytes: 1 << 30, groups } });
  const app = t;
  const client = (cookie: string) => {
    const req = async (method: string, path: string, body?: unknown) => {
      const res = await app.app.request(path, { method, headers: { ...write, cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, body: (await res.json().catch(() => ({}))) as Json };
    };
    const config = async () => ((await req('GET', '/api/config')).body as unknown as { config: Config }).config;
    const ops = (...list: unknown[]) => req('POST', '/api/config/ops', { clientId: 'web', batchId: op('b'), ops: list });
    return { req, config, ops };
  };
  const user = async (sub: string) => client((await app.loginOidc({ sub, email: `${sub}@example.org` })).cookie);
  const admin = async () => client(await app.loginLegacy());
  return { user, admin };
}

/** A Chrome export: 书签栏 with `count` sub-folders, one page in each. */
const chrome = (count: number, prefix = 's') => Array.from({ length: count }, (_, i) => ({ title: `站点 ${i}`, url: `https://${prefix}${i}.example.org/`, path: ['书签栏', `文件夹 ${i}`] }));
const group = (id: string, label: string, parentId: string | null = null) => ({ type: 'group.create', group: { id, label, parentId } });

describe.each(DIALECTS)('v0.6 分组上限按账号 (%s)', (dialect) => {
  it('普通账号：60 个文件夹的书签按账号上限建分组，多出的书签并入上级分组，一条不丢；预览写明上限', async () => {
    const { user } = await setup(dialect, 30);
    const a = await user(`import-${dialect}`);
    const used = groupCount((await a.config()).categories);
    const items = chrome(60);
    const preview = await a.req('POST', '/api/v2/import', { opId: op('p'), folderMode: 'tree', items, dryRun: true });
    expect(preview.status).toBe(200);
    // 书签栏 itself is one of the new groups.
    expect(preview.body.folders).toMatchObject({ limit: 30, overLimit: 61 - (30 - used) });
    expect((preview.body.folders as { create: unknown[] }).create).toHaveLength(30 - used);

    const r = await a.req('POST', '/api/v2/import', { opId: op('i'), folderMode: 'tree', items });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ imported: 60, folders: { limit: 30 } });
    const cats = (await a.config()).categories;
    expect(groupCount(cats)).toBe(30);
    const snap = (await a.req('GET', '/api/v2/snapshot')).body as unknown as SnapshotResponse;
    expect(snap.items).toHaveLength(60);
    const bar = cats.find((k) => k.label === '书签栏')!;
    // Pages of the folders that were not created sit in 书签栏, never in a group that does not exist.
    const ids = new Set(cats.map((k) => k.id));
    expect(snap.items.every((i) => ids.has(i.folderId))).toBe(true);
    expect(snap.items.filter((i) => i.folderId === bar.id)).toHaveLength(61 - (30 - used));
  });

  it('默认 100：同一份 60 个文件夹的书签全部建成分组；/api/v2/me 告诉网页上限', async () => {
    const { user } = await setup(dialect, 100);
    const a = await user(`default-${dialect}`);
    expect((await a.req('GET', '/api/v2/me')).body).toMatchObject({ role: 'user', limits: { groups: 100 } });
    const r = await a.req('POST', '/api/v2/import', { opId: op('i'), folderMode: 'tree', items: chrome(60) });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ imported: 60, folders: { overLimit: 0, limit: 100 } });
    expect((await a.config()).categories.filter((k) => k.label.startsWith('文件夹 '))).toHaveLength(60);
  });

  it('管理员不受账号上限约束，只受 500 的上限；/api/v2/me 返回 500', async () => {
    const { admin } = await setup(dialect, 5);
    const a = await admin();
    expect((await a.req('GET', '/api/v2/me')).body).toMatchObject({ role: 'admin', limits: { groups: GROUP_LIMITS.total } });
    const r = await a.req('POST', '/api/v2/import', { opId: op('i'), folderMode: 'tree', items: chrome(80, 'adm') });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ imported: 80, folders: { overLimit: 0, limit: GROUP_LIMITS.total } });
    expect(groupCount((await a.config()).categories)).toBeGreaterThanOrEqual(81);
  });

  it('到达账号上限后新建分组返回 QUOTA_EXCEEDED（说明上限与已用），改名与删除照常', async () => {
    const { user } = await setup(dialect, 8);
    const a = await user(`create-${dialect}`);
    const used = groupCount((await a.config()).categories);
    for (let i = used; i < 8; i++) expect((await a.ops(group(`g${i}`, `组${i}`))).status).toBe(200);
    const refused = await a.ops(group('one-more', '再一个'));
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: 'QUOTA_EXCEEDED', details: { kind: 'categories', limit: 8, used: 8 } });
    expect(String(refused.body.message ?? refused.body.error)).toContain('最多 8 个分组');
    // A batch that adds one and removes one does not grow: allowed.
    const last = (await a.config()).categories.filter((k) => !k.locked).at(-1)!;
    expect((await a.ops({ type: 'group.rename', groupId: last.id, label: '改过名' })).status).toBe(200);
    expect((await a.ops({ type: 'group.delete', groupId: last.id }, group('swap', '换一个'))).status).toBe(200);
    expect(groupCount((await a.config()).categories)).toBe(8);
  });

  it('备份恢复同样按账号上限：多出的文件夹并入「未分组」并在预览中计数', async () => {
    const { user } = await setup(dialect, 6);
    const a = await user(`restore-${dialect}`);
    const used = groupCount((await a.config()).categories);
    const folders = Array.from({ length: 10 }, (_, i) => ({ id: `f${i}`, label: `备份 ${i}` }));
    const items = folders.map((f, i) => ({ id: `it${i}`, kind: 'page', title: `页 ${i}`, url: `https://r${i}.example.org/`, folderId: f.id }));
    const file = { format: 'nexus-collection', version: 2, folders, pins: [], items };
    const preview = await a.req('POST', '/api/v2/import/collection', { opId: op('r'), file, duplicates: 'skip', dryRun: true });
    expect(preview.status).toBe(200);
    expect((preview.body as { summary: { folders: Record<string, unknown> } }).summary.folders).toMatchObject({ limit: 6, overLimit: 10 - (6 - used) });
    expect((await a.req('POST', '/api/v2/import/collection', { opId: op('r'), file, duplicates: 'skip' })).status).toBe(201);
    expect(groupCount((await a.config()).categories)).toBe(6);
    expect(((await a.req('GET', '/api/v2/snapshot')).body as unknown as SnapshotResponse).items).toHaveLength(10);
  });

  it('上限调低之后：超出的账号不丢分组，仍可改名、移动、删除、整体替换，只是不能再多', async () => {
    const db = await testDb(dialect);
    let limit: number | null = 10;
    const repo = new ConfigRepo(db, undefined, undefined, undefined, { groupLimit: async () => limit });
    // The repository alone (no HTTP): the account row that exists in every database.
    const owner = LEGACY_ADMIN_ID;
    await repo.snapshot(owner);
    const apply = (...ops: unknown[]) => repo.apply(owner, op('b'), 'web', ops as never, { admin: false });
    const base = groupCount((await repo.snapshot(owner)).config.categories);
    for (let i = base; i < 6; i++) await apply(group(`g${i}`, `组${i}`));
    limit = 3;
    const cats = () => repo.snapshot(owner).then((s) => s.config.categories);
    const mine = (await cats()).filter((k) => !k.locked);
    await apply({ type: 'group.rename', groupId: mine[0]!.id, label: '还在' });
    await apply({ type: 'group.move', groupId: mine[1]!.id, parentId: mine[0]!.id });
    await apply({ type: 'group.delete', groupId: mine.at(-1)!.id });
    expect(groupCount(await cats())).toBe(5);
    const same: Category[] = await cats();
    await apply({ type: 'categories.replace', categories: same });
    await expect(apply(group('more', '更多'))).rejects.toMatchObject({ code: 'quota_exceeded', quota: { kind: 'categories', limit: 3, used: 5 } });
    await expect(apply({ type: 'categories.replace', categories: [...same, { id: 'sneak', label: '偷加', locked: false, parentId: null }] })).rejects.toMatchObject({ code: 'quota_exceeded' });
    expect(groupCount(await cats())).toBe(5);
    // Without a limit (the administrator): only the ceiling.
    limit = null;
    await apply(group('more', '更多'));
    expect(groupCount(await cats())).toBe(6);
    await db.close();
  });
});
