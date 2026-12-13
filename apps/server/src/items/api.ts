import {
  BookmarkImportSchema,
  bookmarkGroup,
  CreateFavoritesSchema,
  CreateItemSchema,
  DEVICE_SCOPE_LABELS,
  extraForNew,
  FavoriteRefused,
  favoriteConflicts,
  MoveItemsSchema,
  movePinsOrder,
  MovePinsSchema,
  MoveServicesSchema,
  fallbackTitle,
  groupPath,
  newGroupId,
  readQuickSave,
  type QuickSaveAnswer,
  placeServices,
  placeInGroup,
  planBookmarkTree,
  planFavoriteUpdate,
  SaveFavoriteSchema,
  ITEM_LIMITS,
  ItemInputSchema,
  itemUrlKey,
  LOCKED_CATEGORY,
  MAX_PINS,
  OpIdSchema,
  PatchItemSchema,
  type ChangesResponse,
  type DeviceScope,
  type Item,
  type ItemChange,
  type ItemWriteResult,
  type SnapshotResponse,
} from '@nexus/shared';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { DeviceAuth } from '../auth/devices';
import type { Session } from '../auth/sessions';
import type { ConfigRepo } from '../config/repo';
import type { DB } from '../db';
import { v2Error, type V2Status } from '../http/security';
import type { SecretBox } from '../integrations/secret';
import type { User } from '../users/users';
import type { IconStore } from '../icons/store';
import { COLLECTION_FORMAT, COLLECTION_VERSION, CollectionFileSchema, planRestore, summary, type CollectionFile } from './restore';
import { extraOf, PinRefused, type Row } from './store';

/**
 * 我的收藏 v2 API (需求 §8.3–8.4, 契约 §6): items, pins, snapshot and changes.
 *
 * - Every write carries an opId: the same request again returns the stored answer; a different
 *   request under the same opId is IDEMPOTENCY_KEY_REUSED.
 * - PATCH is field-level CAS against baseVersion: fields changed since are FIELD_CONFLICT, other
 *   fields merge. A tombstone answers ITEM_DELETED; only restore brings an item back.
 * - Every change gets a per-account sequence; cursors are sealed (owner, position, expiry), so a
 *   cursor of another account or a forged one is refused.
 * - Owner always comes from the credential: a session, or a paired device with the right scope.
 */
type Vars = { user: User; session: Session; device: DeviceAuth; viaDevice: boolean };
type C = Context<{ Variables: Vars }>;

export interface ItemsApiDeps {
  db: DB;
  repo: ConfigRepo;
  secrets: SecretBox;
  /** Live items an account may keep (null: no limit — the administrator). */
  itemLimit: (user: User) => number | null;
  /** v0.6 (NEXUS_QUOTA_GROUPS): groups the account may have; null: only the ceiling (the administrator). */
  groupLimit?: (user: User) => number | null;
  /** Uploaded icons: a backup carries them, a restore stores them for the account (NEX-06). */
  icons?: IconStore;
  /**
   * v0.5 收藏到 Nexus: the title of a page shared without one (guarded fetch, limited per account).
   * Absent or null: the host name is used.
   */
  fetchTitle?: (ownerId: string, url: string) => Promise<string | null>;
  /**
   * v0.5.1: runs work after the answer was sent (false: not started, too much running already).
   * Absent: the title of a save without one stays the host name.
   */
  later?: (label: string, task: () => Promise<void>) => boolean;
  now?: () => number;
}

class ApiError extends Error {
  constructor(
    readonly status: V2Status,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

const CHANGE_KEEP = 20_000;
const CURSOR_DAYS = 90;
const OP_KEEP_DAYS = 30;
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');

export function registerItemsApi(app: Hono<{ Variables: Vars }>, deps: ItemsApiDeps) {
  const { db, repo, secrets, icons } = deps;
  const now = deps.now ?? Date.now;
  const store = repo.items;

  const owner = (c: C) => c.get('user').id;
  /** v0.6: the account's group limit (null: only the ceiling, GROUP_LIMITS.total). */
  const groupLimitFor = (c: C) => deps.groupLimit?.(c.get('user')) ?? null;
  /** Sessions may do everything of their own account; a device only what it was granted. */
  const need = (c: C, scope: DeviceScope) => {
    if (c.get('viaDevice') && !c.get('device').scopes.includes(scope)) throw new ApiError(403, 'SCOPE_REQUIRED', `此设备没有「${DEVICE_SCOPE_LABELS[scope]}」的权限，请在扩展中重新授权`, { scope });
  };
  const fail = (c: C, e: unknown) => {
    if (e instanceof ApiError) return v2Error(c, e.status, e.code, e.message, { retryable: false, details: e.details });
    if (e instanceof FavoriteRefused) return v2Error(c, e.status, e.code, e.message, { retryable: false, details: e.details ?? undefined });
    throw e;
  };
  const body = async <T>(c: C, schema: z.ZodType<T>): Promise<T> => {
    const r = schema.safeParse(await c.req.json().catch(() => null));
    if (!r.success) {
      const i = r.error.issues[0];
      throw new ApiError(422, 'VALIDATION', i ? `${i.path.join('.') || '请求'}：${i.message}` : '请求格式不正确');
    }
    return r.data;
  };

  // ── cursors: sealed, bound to the account ──────────────────────────────
  type Cursor = { o: string; s?: number; w?: number; p?: [number, string]; e: number };
  const seal = (c: Omit<Cursor, 'e'>) => secrets.seal(JSON.stringify({ ...c, e: now() + CURSOR_DAYS * 86_400_000 }));
  const unseal = (raw: string, ownerId: string): Cursor => {
    let c: Cursor;
    try {
      c = JSON.parse(secrets.open(raw)) as Cursor;
    } catch {
      throw new ApiError(400, 'INVALID_CURSOR', '游标无效');
    }
    // Another account's cursor is answered like a forged one (no hint that it exists).
    if (c.o !== ownerId) throw new ApiError(400, 'INVALID_CURSOR', '游标无效');
    if (c.e < now()) throw new ApiError(410, 'CURSOR_EXPIRED', '游标已过期，请重新获取全部收藏');
    return c;
  };

  /**
   * One write: the account's lock, idempotency by opId, the change itself, a new configuration
   * revision (the home page view may change), and the answer stored for a replay.
   */
  async function write(c: C, opId: string, request: unknown, run: () => Promise<{ status: 200 | 201; body: unknown }>) {
    const ownerId = owner(c);
    const requestHash = hash(request);
    let revision = 0;
    const res = await db.tx(async () => {
      await repo.lock(ownerId);
      const seen = await store.findOp(ownerId, opId);
      if (seen) {
        if (seen.request_hash !== requestHash) throw new ApiError(409, 'IDEMPOTENCY_KEY_REUSED', '同一个 opId 已用于另一个请求');
        return { status: seen.status as 200 | 201, body: JSON.parse(seen.result) as unknown, replay: true };
      }
      const out = await run();
      revision = (await repo.bump(ownerId)).revision;
      const answer = out.body && typeof out.body === 'object' && 'ownerRevision' in (out.body as object) ? { ...(out.body as object), ownerRevision: revision } : out.body;
      await store.saveOp(ownerId, opId, requestHash, out.status, answer);
      if ((await store.seq(ownerId)) % 500 === 0) {
        await store.prune(ownerId, CHANGE_KEEP);
        await store.pruneOps(ownerId, now() - OP_KEEP_DAYS * 86_400_000);
      }
      return { status: out.status, body: answer, replay: false };
    });
    if (!res.replay && revision) repo.emit(ownerId, revision);
    return c.json(res.body as object, res.status);
  }

  const live = async (ownerId: string, id: string): Promise<Item> => {
    const item = await store.get(ownerId, id);
    if (!item) throw new ApiError(404, 'NOT_FOUND', '收藏不存在');
    if (item.deletedAt !== null) throw new ApiError(409, 'ITEM_DELETED', '这条收藏已被删除；需要时先恢复', { item });
    return item;
  };
  const folders = async (ownerId: string) => (await repo.snapshot(ownerId)).config.categories.map((k) => ({ id: k.id, label: k.label, locked: !!k.locked, parentId: k.parentId ?? null }));
  const folderOf = async (ownerId: string, folderId: string | undefined) => {
    if (!folderId) return LOCKED_CATEGORY.none;
    if (!(await folders(ownerId)).some((f) => f.id === folderId)) throw new ApiError(422, 'VALIDATION', '分组不存在');
    return folderId;
  };
  const admitItems = async (c: C, n: number) => {
    const limit = deps.itemLimit(c.get('user'));
    if (limit === null) return;
    const used = await store.countLive(owner(c));
    if (used + n > limit) throw new ApiError(409, 'QUOTA_EXCEEDED', `「我的收藏」最多 ${limit} 条，请先删除一些`, { kind: 'items', limit, used });
  };
  const result = (item: Item, r: ItemWriteResult['result']): ItemWriteResult => ({ item, result: r, ownerRevision: 0 });
  /**
   * pinToHome (NEX-07): the same rule as the pin interface, in this transaction. The item is saved
   * whatever happens to the pin; a refused pin is reported, never written past the limit.
   */
  const pinIfRoom = async (ownerId: string, id: string): Promise<NonNullable<ItemWriteResult['pin']>> => {
    try {
      await store.pin(ownerId, id);
      return { pinned: true };
    } catch (e) {
      if (!(e instanceof PinRefused) || (e.code !== 'PINS_FULL' && e.code !== 'NOT_PINNABLE')) throw e;
      return e.code === 'PINS_FULL' ? { pinned: false, code: 'PINS_FULL', limit: MAX_PINS, used: e.used } : { pinned: false, code: 'NOT_PINNABLE' };
    }
  };
  /** The pin interfaces answer a refusal like any other limit: QUOTA_EXCEEDED (kind pins) or NOT_PINNABLE. */
  const pinError = (e: unknown): never => {
    if (e instanceof PinRefused) {
      if (e.code === 'PINS_FULL') throw new ApiError(409, 'QUOTA_EXCEEDED', e.message, { kind: 'pins', limit: MAX_PINS, used: e.used });
      if (e.code === 'NOT_PINNABLE') throw new ApiError(409, 'NOT_PINNABLE', e.message);
      if (e.code === 'ITEM_DELETED') throw new ApiError(409, 'ITEM_DELETED', e.message);
      throw new ApiError(404, 'NOT_FOUND', e.message);
    }
    throw e;
  };

  // ── reads ──────────────────────────────────────────────────────────────
  app.get('/api/v2/folders', async (c) => {
    try {
      need(c, 'items:read');
      // The account too: a browser extension checks it before sending drafts saved while signed out.
      const u = c.get('user');
      return c.json({ folders: await folders(owner(c)), account: { id: u.id, label: u.email || u.displayName || (u.isAdmin ? '管理员' : u.id) } });
    } catch (e) {
      return fail(c, e);
    }
  });

  /** Search / lookup (the extension asks whether a page is already saved). The web app uses snapshot + changes. */
  app.get('/api/v2/items', async (c) => {
    try {
      need(c, 'items:read');
      const ownerId = owner(c);
      const url = c.req.query('url');
      if (url) {
        const found = await store.findByUrl(ownerId, url);
        return c.json({ items: found ? [found] : [], nextCursor: null });
      }
      const q = (c.req.query('q') ?? '').trim().toLowerCase();
      const folderId = c.req.query('folderId');
      const limit = Math.min(200, Math.max(1, Number(c.req.query('limit') ?? 100) || 100));
      const all = (await store.list(ownerId, { deleted: c.req.query('deleted') === '1' })).filter((i) => (!folderId || i.folderId === folderId) && (!q || i.title.toLowerCase().includes(q) || i.url.toLowerCase().includes(q) || i.tags.some((t) => t.toLowerCase().includes(q))));
      const cursor = c.req.query('cursor');
      const start = cursor ? (unseal(cursor, ownerId).p?.[0] ?? 0) : 0;
      const page = all.slice(start, start + limit);
      return c.json({ items: page, nextCursor: start + limit < all.length ? seal({ o: ownerId, p: [start + limit, ''] }) : null });
    } catch (e) {
      return fail(c, e);
    }
  });

  /** Full state with a watermark; pages share it, and changes continue from `cursor`. */
  app.get('/api/v2/snapshot', async (c) => {
    try {
      need(c, 'items:read');
      const ownerId = owner(c);
      const PAGE = 1000;
      const pageCursor = c.req.query('page');
      const res = await db.tx(async (): Promise<SnapshotResponse> => {
        const p = pageCursor ? unseal(pageCursor, ownerId) : null;
        const watermark = p?.w ?? (await store.seq(ownerId));
        const items = await store.list(ownerId, { limit: PAGE + 1, after: p?.p ? { position: p.p[0], id: p.p[1] } : null });
        const more = items.length > PAGE;
        const page = items.slice(0, PAGE);
        const last = page.at(-1);
        return {
          items: page,
          pins: await store.pinnedIds(ownerId),
          folders: await folders(ownerId),
          watermark,
          cursor: seal({ o: ownerId, s: watermark }),
          nextPage: more && last ? seal({ o: ownerId, w: watermark, p: [last.position, last.id] }) : null,
          starterVersion: await store.starterVersion(ownerId),
        };
      });
      return c.json(res);
    } catch (e) {
      return fail(c, e);
    }
  });

  app.get('/api/v2/changes', async (c) => {
    try {
      need(c, 'items:read');
      const ownerId = owner(c);
      const raw = c.req.query('cursor');
      if (!raw) throw new ApiError(400, 'INVALID_CURSOR', '缺少游标');
      const cur = unseal(raw, ownerId);
      const after = cur.s ?? 0;
      const oldest = await store.oldestSeq(ownerId);
      // Changes after this cursor were already pruned: only a full snapshot can catch up.
      if (oldest !== null && after < oldest - 1) throw new ApiError(410, 'CURSOR_EXPIRED', '游标太旧，请重新获取全部收藏');
      const LIMIT = 500;
      const rows = await store.changesSince(ownerId, after, LIMIT + 1);
      const page = rows.slice(0, LIMIT);
      const changes: ItemChange[] = [];
      for (const r of page) {
        const entity = r.entity;
        const change: ItemChange = { seq: Number(r.seq), entity, id: r.entity_id, version: Number(r.version), action: r.action as ItemChange['action'] };
        if (entity === 'item') change.item = (await store.get(ownerId, r.entity_id)) ?? undefined;
        changes.push(change);
      }
      const last = page.at(-1);
      const body: ChangesResponse & { pins?: string[]; folders?: Awaited<ReturnType<typeof folders>> } = { changes, nextCursor: seal({ o: ownerId, s: last ? Number(last.seq) : after }), hasMore: rows.length > LIMIT };
      // Pins and folders change as a whole: their current state rides along when they changed.
      if (page.some((r) => r.entity === 'pins')) body.pins = await store.pinnedIds(ownerId);
      if (page.some((r) => r.entity === 'folders')) body.folders = await folders(ownerId);
      return c.json(body);
    } catch (e) {
      return fail(c, e);
    }
  });

  // ── writes ─────────────────────────────────────────────────────────────
  app.post('/api/v2/items', bodyLimit({ maxSize: 64 * 1024 }), async (c) => {
    try {
      need(c, 'items:write');
      const req = await body(c, CreateItemSchema);
      if (req.pinToHome) need(c, 'pins:write');
      return await write(c, req.opId, ['create', req], async () => {
        const ownerId = owner(c);
        const input = req.item;
        const existing = await store.findByUrl(ownerId, input.url);
        if (existing && req.duplicatePolicy === 'prompt') throw new ApiError(409, 'DUPLICATE', '这个网址已经在「我的收藏」里', { item: existing });
        if (existing && req.duplicatePolicy === 'update') {
          const updated = await store.update(ownerId, existing.id, { title: input.title, folderId: await folderOf(ownerId, input.folderId), tags: input.tags, note: input.note || existing.note });
          const pin = req.pinToHome ? await pinIfRoom(ownerId, updated.id) : undefined;
          return { status: 200, body: { ...result((await store.get(ownerId, updated.id))!, 'updated'), ...(pin ? { pin } : {}) } };
        }
        await admitItems(c, 1);
        const item = await store.insert(ownerId, { kind: input.kind ?? 'page', source: req.source, catalogId: input.catalogId ?? null, title: input.title, url: input.url, folderId: await folderOf(ownerId, input.folderId), tags: input.tags, note: input.note, iconRef: input.iconRef });
        const pin = req.pinToHome ? await pinIfRoom(ownerId, item.id) : undefined;
        return { status: 201, body: { ...result((await store.get(ownerId, item.id))!, 'created'), ...(pin ? { pin } : {}) } };
      });
    } catch (e) {
      return fail(c, e);
    }
  });

  app.patch('/api/v2/items/:id', bodyLimit({ maxSize: 32 * 1024 }), async (c) => {
    try {
      need(c, 'items:write');
      const req = await body(c, PatchItemSchema);
      const id = c.req.param('id');
      return await write(c, req.opId, ['patch', id, req], async () => {
        const ownerId = owner(c);
        const item = await live(ownerId, id);
        const fields = await store.fieldVersions(ownerId, id);
        // Field-level CAS: a field someone changed after baseVersion cannot be overwritten blindly.
        const conflictFields = Object.keys(req.patch).filter((f) => (fields[f] ?? 0) > req.baseVersion);
        if (conflictFields.length) throw new ApiError(409, 'FIELD_CONFLICT', '这些字段在别处已被修改，请先合并', { currentVersion: item.version, conflictFields, item });
        const patch = { ...req.patch, ...(req.patch.folderId !== undefined ? { folderId: await folderOf(ownerId, req.patch.folderId) } : {}) };
        const updated = await store.update(ownerId, id, patch);
        return { status: 200, body: result(updated, 'updated') };
      });
    } catch (e) {
      return fail(c, e);
    }
  });

  /**
   * `expectedVersion`: exactly this version, or 409. `baseVersion` (v0.4.1, NEX-04 — what the web app
   * sends): the version the client saw; refused if its content was changed after that (order alone
   * does not count), the same field-level rule as PATCH — deleting what someone just edited is asked
   * again, not done blindly.
   */
  const CONTENT_FIELDS = ['title', 'url', 'folderId', 'tags', 'note', 'iconRef', 'extra', 'kind', 'catalogId'];
  app.delete('/api/v2/items/:id', async (c) => {
    try {
      need(c, 'items:write');
      const opId = OpIdSchema.safeParse(c.req.query('opId'));
      if (!opId.success) throw new ApiError(422, 'VALIDATION', '缺少 opId');
      const id = c.req.param('id');
      const expected = c.req.query('expectedVersion');
      const base = c.req.query('baseVersion');
      if (base !== undefined && !/^\d{1,12}$/.test(base)) throw new ApiError(422, 'VALIDATION', 'baseVersion 不正确');
      return await write(c, opId.data, base === undefined ? ['delete', id, expected ?? null] : ['delete', id, expected ?? null, Number(base)], async () => {
        const ownerId = owner(c);
        const item = await store.get(ownerId, id);
        if (!item) throw new ApiError(404, 'NOT_FOUND', '收藏不存在');
        if (item.deletedAt !== null) return { status: 200, body: result(item, 'unchanged') };
        if (expected !== undefined && Number(expected) !== item.version) throw new ApiError(409, 'REVISION_CONFLICT', '这条收藏在别处已被修改', { currentVersion: item.version, item });
        if (base !== undefined) {
          const fields = await store.fieldVersions(ownerId, id);
          const changed = CONTENT_FIELDS.filter((f) => (fields[f] ?? 0) > Number(base));
          if (changed.length) throw new ApiError(409, 'REVISION_CONFLICT', '这条收藏在你上次看到之后被修改过，没有删除；请确认后再删除', { currentVersion: item.version, conflictFields: changed, item });
        }
        return { status: 200, body: result(await store.tombstone(ownerId, id), 'deleted') };
      });
    } catch (e) {
      return fail(c, e);
    }
  });

  /**
   * Restore is its own explicit operation (NEX-04: no write of any other kind revives a tombstone).
   * `baseVersion`: the version the client saw (in 回收站); refused when the item was restored after
   * that and deleted again — a newer decision an old restore must not overturn.
   */
  app.post('/api/v2/items/:id/restore', bodyLimit({ maxSize: 4096 }), async (c) => {
    try {
      need(c, 'items:write');
      const req = await body(c, z.object({ opId: OpIdSchema, baseVersion: z.number().int().min(0).optional() }));
      const id = c.req.param('id');
      return await write(c, req.opId, req.baseVersion === undefined ? ['restore', id] : ['restore', id, req.baseVersion], async () => {
        const ownerId = owner(c);
        const item = await store.get(ownerId, id);
        if (!item) throw new ApiError(404, 'NOT_FOUND', '收藏不存在');
        if (item.deletedAt === null) return { status: 200, body: result(item, 'unchanged') };
        if (!(await store.restorable(ownerId, id, req.baseVersion))) throw new ApiError(409, 'REVISION_CONFLICT', '这条收藏在你上次看到之后已被恢复过、又被再次删除；请刷新回收站后再决定', { currentVersion: item.version, item });
        await admitItems(c, 1);
        return { status: 200, body: result(await store.restore(ownerId, id), 'restored') };
      });
    } catch (e) {
      return fail(c, e);
    }
  });

  // ── pins (references to items, 契约 §6) ──────────────────────────────────
  const PinSchema = z.object({ opId: OpIdSchema, position: z.number().int().min(0).optional() });
  const pinWrite = (action: 'pin' | 'move' | 'unpin') => async (c: C) => {
    try {
      need(c, 'pins:write');
      const id = c.req.param('itemId')!;
      const req = action === 'unpin' ? { opId: OpIdSchema.parse(c.req.query('opId')), position: undefined } : await body(c, PinSchema);
      return await write(c, req.opId, [action, id, req.position ?? null], async () => {
        const ownerId = owner(c);
        await live(ownerId, id);
        let pins: string[];
        try {
          if (action === 'unpin') pins = await store.unpin(ownerId, id);
          // Pin, or move (which pins what is not pinned yet): the one rule decides either way (NEX-07).
          else pins = await store.pin(ownerId, id, req.position ?? (action === 'move' ? Number.MAX_SAFE_INTEGER : undefined));
        } catch (e) {
          return pinError(e);
        }
        return { status: 200, body: { pins: pins!, ownerRevision: 0 } };
      });
    } catch (e) {
      if (e instanceof z.ZodError) return v2Error(c, 422, 'VALIDATION', '缺少 opId');
      return fail(c, e);
    }
  };
  app.post('/api/v2/pins/:itemId', bodyLimit({ maxSize: 4096 }), pinWrite('pin'));
  app.patch('/api/v2/pins/:itemId', bodyLimit({ maxSize: 4096 }), pinWrite('move'));
  app.delete('/api/v2/pins/:itemId', pinWrite('unpin'));

  // ── 我的收藏的统一保存与排序 (UI v2 · v12.0.3 N1/N2) ─────────────────────
  const favoriteRow = (r: Row) => ({ id: r.id, kind: r.kind, title: r.title, url: r.url, folderId: r.folder_id, tags: JSON.parse(r.tags || '[]') as string[], note: r.note, iconRef: r.icon_ref, catalogId: r.catalog_id, extra: r.extra, version: Number(r.version), fieldVersions: JSON.parse(r.field_versions || '{}') as Record<string, number>, deletedAt: r.deleted_at === null ? null : Number(r.deleted_at) });

  /**
   * 添加收藏 — one or many favorites with all their fields (CreateFavoritesSchema), one transaction.
   * Scopes as for saving an item (items:write; pins:write when pinning): an extension saves with the
   * permissions it was given, nothing more.
   */
  app.post('/api/v2/favorites', bodyLimit({ maxSize: 256 * 1024 }), async (c) => {
    try {
      need(c, 'items:write');
      const req = await body(c, CreateFavoritesSchema);
      if (req.pin) need(c, 'pins:write');
      return await write(c, req.opId, ['create-favorites', req], async () => {
        const ownerId = owner(c);
        const admin = c.get('user').isAdmin;
        const groups = new Set((await folders(ownerId)).map((f) => f.id));
        const folderFor = (id: string | undefined) => {
          if (!id) return LOCKED_CATEGORY.none;
          if (!groups.has(id)) throw new ApiError(422, 'VALIDATION', '分组不存在');
          return id;
        };
        const dupes: { index: number; id: string; title: string }[] = [];
        if (req.duplicatePolicy !== 'create') {
          for (const [index, input] of req.items.entries()) {
            const found = await store.findByUrl(ownerId, input.url);
            if (found) dupes.push({ index, id: found.id, title: found.title });
          }
        }
        if (dupes.length && req.duplicatePolicy === 'prompt') throw new ApiError(409, 'DUPLICATE', dupes.length === 1 ? '这个网址已经在收藏里' : `其中 ${dupes.length} 个网址已经在收藏里`, { item: await store.get(ownerId, dupes[0]!.id), duplicates: dupes });
        await admitItems(c, req.items.length - dupes.length);
        const results: { index: number; result: 'created' | 'updated' | 'skipped'; item: Item; duplicateOf?: string }[] = [];
        const toPin: string[] = [];
        let healthForcedOff = false;
        for (const [index, input] of req.items.entries()) {
          const folderId = folderFor(input.folderId ?? req.folderId);
          const existing = req.duplicatePolicy === 'create' ? null : await store.findByUrl(ownerId, input.url);
          if (existing && req.duplicatePolicy === 'skip') {
            results.push({ index, result: 'skipped', item: existing, duplicateOf: existing.id });
            continue;
          }
          if (existing) {
            const row = (await store.row(ownerId, existing.id))!;
            const plan = planFavoriteUpdate(favoriteRow(row), { title: input.title, folderId, tags: input.tags, ...(input.note ? { note: input.note } : {}), ...(input.app ? { app: input.app } : {}) }, { admin, groups: [...groups].map((id) => ({ id })) });
            healthForcedOff ||= plan.healthForcedOff;
            if (Object.keys(plan.set).length) await store.update(ownerId, existing.id, plan.set, 'upsert', plan.fields.filter((f) => f.startsWith('app.')));
            results.push({ index, result: 'updated', item: (await store.get(ownerId, existing.id))!, duplicateOf: existing.id });
            if (req.pin) toPin.push(existing.id);
            continue;
          }
          const extra = extraForNew({ title: input.title, url: input.url, folderId, catalogId: input.catalogId ?? null, app: input.app }, admin);
          healthForcedOff ||= extra.healthForcedOff;
          const item = await store.insert(ownerId, { kind: input.kind ?? 'page', source: req.source, catalogId: input.catalogId ?? null, title: input.title, url: input.url, folderId, tags: input.tags, note: input.note, iconRef: input.iconRef, extra: extra.extra });
          results.push({ index, result: 'created', item });
          if (req.pin) toPin.push(item.id);
        }
        const pinned: string[] = [];
        const notPinned: { id: string; code: 'PINS_FULL' | 'NOT_PINNABLE' }[] = [];
        for (const id of toPin) {
          const p = await pinIfRoom(ownerId, id);
          if (p.pinned) pinned.push(id);
          else notPinned.push({ id, code: p.code ?? 'NOT_PINNABLE' });
        }
        const final = await Promise.all(results.map(async (r) => ({ ...r, item: (await store.get(ownerId, r.item.id))! })));
        return { status: 201, body: { results: final, pin: { pinned, notPinned, limit: MAX_PINS, used: (await store.pinnedIds(ownerId)).length }, ...(healthForcedOff ? { healthForcedOff: true } : {}), ownerRevision: 0 } };
      });
    } catch (e) {
      return fail(c, e);
    }
  });

  /**
   * 保存 of the unified editor: every field — title, address, group, tags, note, icon, aliases, how
   * it opens, service options — and the pin, in one transaction (SaveFavoriteSchema). Fields changed
   * elsewhere after `baseVersion`: FIELD_CONFLICT with the favorite as it is now, nothing written.
   * A pin the rule refuses fails the whole save (QUOTA_EXCEEDED kind pins / NOT_PINNABLE).
   */
  app.patch('/api/v2/favorites/:id', bodyLimit({ maxSize: 64 * 1024 }), async (c) => {
    try {
      need(c, 'items:write');
      const req = await body(c, SaveFavoriteSchema);
      if (req.patch.pin !== undefined) need(c, 'pins:write');
      const id = c.req.param('id');
      return await write(c, req.opId, ['save-favorite', id, req], async () => {
        const ownerId = owner(c);
        const item = await live(ownerId, id);
        const row = (await store.row(ownerId, id))!;
        const groups = (await folders(ownerId)).map((f) => ({ id: f.id }));
        const plan = planFavoriteUpdate(favoriteRow(row), req.patch, { admin: c.get('user').isAdmin, groups });
        const conflictFields = favoriteConflicts(favoriteRow(row).fieldVersions, plan.fields, req.baseVersion);
        if (conflictFields.length) throw new ApiError(409, 'FIELD_CONFLICT', '这些字段在别处已被修改，请先合并', { currentVersion: item.version, conflictFields, item });
        if (Object.keys(plan.set).length) await store.update(ownerId, id, plan.set, 'upsert', plan.fields.filter((f) => f.startsWith('app.')));
        try {
          if (plan.pin === true) await store.pin(ownerId, id);
          else if (plan.pin === false) await store.unpin(ownerId, id);
        } catch (e) {
          return pinError(e);
        }
        const changed = Object.keys(plan.set).length > 0 || plan.pin !== undefined;
        return { status: 200, body: { ...result((await store.get(ownerId, id))!, changed ? 'updated' : 'unchanged'), ...(plan.healthForcedOff ? { healthForcedOff: true } : {}) } };
      });
    } catch (e) {
      return fail(c, e);
    }
  });

  /**
   * 移动 / 排序 (MoveItemsSchema): the favorites, in this order, into `folderId` right after `afterId`
   * (null: first; absent: last). One transaction; the order of the group only — pins and the order
   * of groups are not touched. An anchor no longer in that group: ORDER_CONFLICT (with the order now).
   */
  app.post('/api/v2/items/move', bodyLimit({ maxSize: 32 * 1024 }), async (c) => {
    try {
      need(c, 'items:write');
      const req = await body(c, MoveItemsSchema);
      return await write(c, req.opId, ['move-items', req], async () => {
        const ownerId = owner(c);
        const folderId = await folderOf(ownerId, req.folderId);
        const ids = [...new Set(req.ids)];
        for (const id of ids) {
          const item = await live(ownerId, id);
          const base = req.baseVersions?.[id];
          if (base !== undefined) {
            const f = await store.fieldVersions(ownerId, id);
            const moved = ['position', 'folderId'].filter((k) => (f[k] ?? 0) > base);
            if (moved.length) throw new ApiError(409, 'FIELD_CONFLICT', `「${item.title}」在别处已被移动，请刷新后再移动`, { currentVersion: item.version, conflictFields: moved, item });
          }
        }
        const moving = new Set(ids);
        const group = (await store.groupPositions(ownerId, folderId)).filter((p) => !moving.has(p.id));
        const placed = placeInGroup(group, ids.length, req.afterId);
        if (placed.renumber) for (const p of placed.renumber) await store.update(ownerId, p.id, { position: p.position });
        for (const [i, id] of ids.entries()) {
          const row = (await store.row(ownerId, id))!;
          await store.update(ownerId, id, { position: placed.positions[i]!, ...(row.folder_id !== folderId ? { folderId } : {}) });
        }
        return { status: 200, body: { items: await Promise.all(ids.map(async (id) => (await store.get(ownerId, id))!)), ownerRevision: 0 } };
      });
    } catch (e) {
      return fail(c, e);
    }
  });

  /**
   * v0.5 首页快捷方式排序 (MovePinsSchema): the pinned favorites, in this order, right after `afterId`
   * among the pins. Order only — nothing is pinned or unpinned, no group changes. Sessions only (not
   * under ITEMS_API: a device keeps the pin interfaces it had).
   */
  app.post('/api/v2/order/pins', bodyLimit({ maxSize: 8 * 1024 }), async (c) => {
    try {
      const req = await body(c, MovePinsSchema);
      return await write(c, req.opId, ['move-pins', req], async () => {
        const ownerId = owner(c);
        const next = movePinsOrder(await store.pinnedIds(ownerId), req.ids, req.afterId);
        let pins: string[];
        try {
          pins = await store.writePins(ownerId, next);
        } catch (e) {
          return pinError(e);
        }
        return { status: 200, body: { pins: pins!, ownerRevision: 0 } };
      });
    } catch (e) {
      return fail(c, e);
    }
  });

  /**
   * v0.5 服务排序 (MoveServicesSchema): the services, in this order, right after `afterId` in the
   * 「服务」 list. Writes servicePosition only — the order inside groups and the pins are untouched.
   * Services never ordered before get their place the first time (in the order shown until then).
   */
  app.post('/api/v2/order/services', bodyLimit({ maxSize: 32 * 1024 }), async (c) => {
    try {
      const req = await body(c, MoveServicesSchema);
      return await write(c, req.opId, ['move-services', req], async () => {
        const ownerId = owner(c);
        const ids = [...new Set(req.ids)];
        for (const id of ids) {
          const item = await live(ownerId, id);
          if (item.app?.kind !== 'service') throw new ApiError(409, 'ORDER_CONFLICT', `「${item.title}」已经不是服务了，请刷新后再排序`, { order: [] });
          const base = req.baseVersions?.[id];
          if (base !== undefined && ((await store.fieldVersions(ownerId, id)).servicePosition ?? 0) > base) throw new ApiError(409, 'FIELD_CONFLICT', `「${item.title}」在别处已被排序，请刷新后再排序`, { currentVersion: item.version, conflictFields: ['servicePosition'], item });
        }
        const categories = (await repo.snapshot(ownerId)).config.categories;
        const writes = placeServices(await store.serviceRows(ownerId), categories, ids, req.afterId);
        for (const [id, servicePosition] of writes) await store.update(ownerId, id, { servicePosition });
        return { status: 200, body: { items: await Promise.all([...writes.keys()].map(async (id) => (await store.get(ownerId, id))!)), ownerRevision: 0 } };
      });
    } catch (e) {
      return fail(c, e);
    }
  });

  // ── v0.5 收藏到 Nexus（iOS 快捷指令）────────────────────────────────────
  /**
   * What the shortcut sends from the share sheet, read the forgiving way (readQuickSave): JSON
   * `{url, title, text, input}`, a form, or the shared text itself. Only a 快捷指令 token (or an
   * extension's with items:write) gets here — never a session (csrf() lets this path through without
   * the client header because cookies are not accepted on it at all). Saves into the group the
   * authorization was given (未分组 if that group is gone). Every answer has a `message` the shortcut
   * shows as it is; an address saved before is `exists`, nothing changed.
   */
  app.post('/api/v2/quick-save', bodyLimit({ maxSize: 16 * 1024, onError: (c) => v2Error(c, 413, 'TOO_LARGE', '分享的内容太长了，只需要网页地址') }), async (c) => {
    try {
      if (!c.get('viaDevice')) throw new ApiError(401, 'SHORTCUT_UNAUTHORIZED', '缺少授权码：请到 Nexus「下载中心」生成授权码，再填到快捷指令里');
      const device = c.get('device');
      if (!device.scopes.includes('items:add') && !device.scopes.includes('items:write')) throw new ApiError(403, 'SCOPE_REQUIRED', '这个授权码不能添加收藏：请到 Nexus「下载中心」重新生成', { scope: 'items:add' });
      const raw = await c.req.text();
      const type = (c.req.header('content-type') ?? '').toLowerCase();
      let fields: Record<string, unknown> = {};
      if (type.includes('json')) {
        try {
          const parsed = JSON.parse(raw) as unknown;
          fields = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : { input: typeof parsed === 'string' ? parsed : '' };
        } catch {
          fields = { input: raw };
        }
      } else if (type.includes('x-www-form-urlencoded')) fields = Object.fromEntries(new URLSearchParams(raw));
      else fields = { input: raw };
      const shared = readQuickSave(fields);
      if (!shared) throw new ApiError(422, 'NO_URL', '没有找到网址：请在浏览器或 App 里点「分享」，再选「收藏到 Nexus」');
      const ownerId = owner(c);
      const groupLabel = async (folderId: string) => {
        const cats = (await repo.snapshot(ownerId)).config.categories;
        const path = folderId && folderId !== LOCKED_CATEGORY.none ? groupPath(cats, folderId) : [];
        return path.length ? path.join(' / ') : '未分组';
      };
      const answer = async (item: Item, result: QuickSaveAnswer['result'], status: 200 | 201, titlePending = false) => {
        const group = await groupLabel(item.folderId);
        const message = result === 'created' ? `已收藏「${item.title}」到「${group}」${titlePending ? '，网页标题稍后自动补上' : ''}` : `已经收藏过了：「${item.title}」在「${group}」`;
        const body: QuickSaveAnswer = { ok: true, result, title: item.title, url: item.url, group, message, ...(titlePending ? { titlePending: true } : {}) };
        return c.json(body, status);
      };
      // Saved before: say where, change nothing (and fetch nothing).
      const before = await store.findByUrl(ownerId, shared.url);
      if (before) return await answer(before, 'exists', 200);
      // v0.5.1: no title with the share (missing, empty, or just the address) — save under the host
      // name now and answer at once; the page's own title is read afterwards (refineTitle). Reading it
      // before answering made the shortcut wait on someone else's server (up to 20 s, 0.5.0).
      const title = shared.title ?? fallbackTitle(shared.url);
      let revision = 0;
      const saved = await db.tx(async () => {
        await repo.lock(ownerId);
        // Two shares of the same page at once: the second finds the first.
        const existing = await store.findByUrl(ownerId, shared.url);
        if (existing) return { item: existing, created: false };
        await admitItems(c, 1);
        const wanted = device.folderId ?? null;
        const folderId = wanted && (await folders(ownerId)).some((f) => f.id === wanted) ? wanted : LOCKED_CATEGORY.none;
        const item = await store.insert(ownerId, { kind: 'page', source: 'shortcut', title, url: shared.url, folderId });
        revision = (await repo.bump(ownerId)).revision;
        return { item, created: true };
      });
      if (revision) repo.emit(ownerId, revision);
      const pending = saved.created && !shared.title && !!deps.fetchTitle && !!deps.later?.('网页标题', () => refineTitle(ownerId, saved.item.id, saved.item.url, title));
      return await answer(saved.item, saved.created ? 'created' : 'exists', saved.created ? 201 : 200, pending);
    } catch (e) {
      return fail(c, e);
    }
  });

  /**
   * v0.5.1: the page title of a quick save that came without one, after the answer was sent. It
   * replaces the host name only while the item is live, its title is still that host name, and no
   * one has set its title since it was saved (no field version for `title`) — an edit made in the
   * meantime, on any device, is never overwritten. A normal change: new version, change record,
   * account revision, so the web app and the extension get it through the usual sync. No title
   * found (unreachable, refused, timed out, not HTML): nothing happens, the host name stays.
   */
  async function refineTitle(ownerId: string, id: string, url: string, placeholder: string): Promise<void> {
    const found = await deps.fetchTitle!(ownerId, url).catch(() => null);
    const real = found ? [...found.replace(/\s+/g, ' ').trim()].slice(0, ITEM_LIMITS.title).join('').trim() : '';
    if (!real || real === placeholder) return;
    let revision = 0;
    await db.tx(async () => {
      await repo.lock(ownerId);
      const item = await store.get(ownerId, id);
      if (!item || item.deletedAt !== null || item.title !== placeholder) return;
      if ((await store.fieldVersions(ownerId, id)).title) return;
      await store.update(ownerId, id, { title: real });
      revision = (await repo.bump(ownerId)).revision;
    });
    if (revision) repo.emit(ownerId, revision);
  }

  // ── import / export (需求 §8.3) — sessions only ─────────────────────────
  /**
   * A browser's bookmark file (BookmarkImportSchema): `single` puts the pages into one group;
   * `tree` (UI v2 N2) makes the file's folders nested groups under `parentId`, a folder that exists
   * at the same place being reused. `dryRun`: the preview — the groups it would create or use, the
   * folders too deep or over the limit, how many pages — nothing written.
   */
  const planImport = async (ownerId: string, req: z.infer<typeof BookmarkImportSchema>, groupLimit: number | null) => {
    const known = new Set((await store.list(ownerId)).map((i) => itemUrlKey(i.url)));
    const seen = new Set<string>();
    const fresh = req.items.filter((i) => {
      const k = itemUrlKey(i.url);
      if (seen.has(k) || (req.skipDuplicates && known.has(k))) return false;
      seen.add(k);
      return true;
    });
    const categories = (await repo.snapshot(ownerId)).config.categories;
    const taken = new Set(categories.map((k) => k.id));
    const tree = req.folderMode === 'tree' ? planBookmarkTree(categories, req.items.map((i) => i.path ?? []), req.parentId ?? null, () => {
      const id = newGroupId(taken);
      taken.add(id);
      return id;
    }, groupLimit) : null;
    return { fresh, tree };
  };
  app.post('/api/v2/import', bodyLimit({ maxSize: 8 * 1024 * 1024 }), async (c) => {
    try {
      if (c.get('viaDevice')) throw new ApiError(403, 'SCOPE_REQUIRED', '导入只能在网页中进行');
      const req = await body(c, BookmarkImportSchema);
      const ownerId = owner(c);
      if (req.dryRun) {
        const preview = await db.tx(async () => {
          const { fresh, tree } = await planImport(ownerId, req, groupLimitFor(c));
          return { imported: fresh.length, skipped: req.items.length - fresh.length, folders: tree ? { create: tree.created, matched: tree.matched, overDepth: tree.overDepth, overLimit: tree.overLimit, limit: tree.limit } : null, basis: (await repo.version(ownerId)).revision };
        });
        return c.json({ dryRun: true, importId: null, ...preview });
      }
      return await write(c, req.opId, ['import', req], async () => {
        const single = await folderOf(ownerId, req.folderId);
        const { fresh, tree } = await planImport(ownerId, req, groupLimitFor(c));
        await admitItems(c, fresh.length);
        if (tree?.created.length) await repo.writeCategories(ownerId, tree.categories);
        const groups = new Set((await folders(ownerId)).map((f) => f.id));
        const importId = `imp-${req.opId.slice(-16)}`;
        let position = (await store.maxPosition(ownerId)) + 1;
        for (const i of fresh) {
          const folderId = tree ? bookmarkGroup(tree, i.path) : i.folderId && groups.has(i.folderId) ? i.folderId : single;
          await store.insert(ownerId, { kind: i.kind ?? 'page', source: 'import', title: i.title, url: i.url, folderId, tags: i.tags, note: i.note, iconRef: i.iconRef, position: position++, importId });
        }
        const created = tree?.created.map((g) => ({ id: g.id, label: g.label })) ?? [];
        // What 撤销本次导入 may take back besides the pages: the groups this import created (when empty).
        return { status: 201, body: { importId, imported: fresh.length, skipped: req.items.length - fresh.length, ...(tree ? { folders: { create: tree.created, matched: tree.matched, overDepth: tree.overDepth, overLimit: tree.overLimit, limit: tree.limit } } : {}), ...(created.length ? { undo: { folders: created, pins: [] } } : {}), ownerRevision: 0 } };
      });
    } catch (e) {
      return fail(c, e);
    }
  });

  /**
   * 产品 JSON 恢复 (NEX-06) — a Nexus collection backup, as opposed to a browser's bookmark file
   * (`/api/v2/import`, which puts pages into one chosen folder). Folders are matched (same id, else
   * same name) or created, item ids kept where free, kinds, catalog links, home-page settings,
   * uploaded icons and the pin order restored; addresses already here are skipped, updated or kept
   * as both, as the person chose in the preview.
   *  - `dryRun`: the preview — nothing is written, and the answer carries `basis` (the revision);
   *  - the real one sends that `basis` back: the account changed since the preview → PLAN_STALE.
   * One transaction: all of it, or nothing (icons stored on the way are removed again).
   */
  const RestoreSchema = z.object({
    opId: OpIdSchema,
    file: z.unknown(),
    duplicates: z.enum(['skip', 'update', 'keep-both']).default('skip'),
    dryRun: z.boolean().default(false),
    basis: z.number().int().min(0).optional(),
  });
  const backupOf = (raw: unknown): CollectionFile => {
    const v = (raw as { version?: unknown } | null)?.version;
    if ((raw as { format?: unknown } | null)?.format !== COLLECTION_FORMAT) throw new ApiError(422, 'VALIDATION', '不是 Nexus「我的收藏」导出的文件');
    if (typeof v === 'number' && v > COLLECTION_VERSION) throw new ApiError(422, 'UNSUPPORTED_VERSION', `这个文件来自更新版本的 Nexus（格式第 ${v} 版），请先升级再恢复`, { version: v, supported: COLLECTION_VERSION });
    const r = CollectionFileSchema.safeParse(raw);
    if (!r.success) {
      const i = r.error.issues[0];
      throw new ApiError(422, 'VALIDATION', i ? `文件格式不正确（${i.path.join('.') || '文件'}：${i.message}）` : '文件格式不正确');
    }
    return r.data;
  };
  const basisOf = async (c: C) => ({ admin: c.get('user').isAdmin, categories: (await repo.snapshot(owner(c))).config.categories, groupLimit: groupLimitFor(c), ...(await store.restoreBasis(owner(c))) });
  app.post('/api/v2/import/collection', bodyLimit({ maxSize: 40 * 1024 * 1024 }), async (c) => {
    const stored: string[] = [];
    try {
      if (c.get('viaDevice')) throw new ApiError(403, 'SCOPE_REQUIRED', '恢复只能在网页中进行');
      const req = await body(c, RestoreSchema);
      const file = backupOf(req.file);
      const ownerId = owner(c);
      if (req.dryRun) {
        const preview = await db.tx(async () => {
          const plan = planRestore(file, await basisOf(c), req.duplicates);
          return { summary: summary(plan), basis: (await repo.version(ownerId)).revision };
        });
        return c.json({ dryRun: true, importId: null, ...preview });
      }
      return await write(c, req.opId, ['restore-collection', req], async () => {
        const revision = (await repo.version(ownerId)).revision;
        if (req.basis !== undefined && req.basis !== revision) throw new ApiError(409, 'PLAN_STALE', '「我的收藏」在预览之后有了变化，请重新预览后再恢复', { basis: revision });
        const basis = await basisOf(c);
        const plan = planRestore(file, basis, req.duplicates);
        await admitItems(c, plan.create.length);
        const importId = `imp-${req.opId.slice(-16)}`;
        if (plan.createdFolders.length) await repo.writeCategories(ownerId, plan.categories);
        let position = (await store.maxPosition(ownerId)) + 1;
        for (const it of plan.create) {
          let app = it.app;
          if (app && it.icon) {
            const ref = await icons!.add(ownerId, Buffer.from(it.icon.data), 'image/png');
            stored.push(ref);
            app = { ...app, icon: { ...app.icon, source: 'upload', ref } };
          }
          await store.insert(ownerId, { id: it.id, kind: it.kind, source: 'import', catalogId: it.catalogId, title: it.title, url: it.url, folderId: it.folderId, tags: it.tags, note: it.note, iconRef: it.iconRef, extra: app ? extraOf(app) : '', position: position++, servicePosition: it.servicePosition, importId, ...(it.createdAt ? { createdAt: it.createdAt } : {}) });
        }
        for (const u of plan.update) await store.update(ownerId, u.id, { title: u.title, folderId: u.folderId, tags: u.tags, note: u.note, kind: u.kind, catalogId: u.catalogId, ...(u.extra !== null ? { extra: u.extra } : {}) });
        const addedPins = plan.pins.filter((id) => !basis.pins.includes(id));
        if (addedPins.length) await store.writePins(ownerId, plan.pins);
        // What 撤销本次导入 may take back besides the items: the folders and pins this restore added.
        return { status: 201, body: { importId, summary: summary(plan), undo: { folders: plan.createdFolders.map((k) => ({ id: k.id, label: k.label })), pins: addedPins }, ownerRevision: 0 } };
      });
    } catch (e) {
      // Nothing was committed: icons stored on the way must not outlive it.
      if (stored.length) await icons?.discardFiles(stored);
      return fail(c, e);
    }
  });

  /**
   * 撤销本次导入 (批次撤销保护): only what that import added and nobody changed since — its items
   * still at their first version go to 回收站 (edited ones stay, reported); for a restore also the
   * pins it added (still pinned) and the folders it created (now empty, name unchanged).
   */
  app.post('/api/v2/import/:importId/undo', bodyLimit({ maxSize: 4096 }), async (c) => {
    try {
      if (c.get('viaDevice')) throw new ApiError(403, 'SCOPE_REQUIRED', '只能在网页中撤销导入');
      const req = await body(c, z.object({ opId: OpIdSchema }));
      const importId = c.req.param('importId');
      return await write(c, req.opId, ['undo-import', importId], async () => {
        const ownerId = owner(c);
        const pinnedBefore = await store.pinnedIds(ownerId);
        const rows = await db.all<{ id: string; version: number }>('select id, version from items where owner_id = ? and import_id = ? and deleted_at is null', [ownerId, importId]);
        let removed = 0;
        let kept = 0;
        for (const r of rows) {
          // Edited after the import: the person made it theirs — left alone and reported.
          if (Number(r.version) > 1) kept++;
          else {
            await store.tombstone(ownerId, r.id);
            removed++;
          }
        }
        const record = await importRecord(ownerId, importId);
        let unpinned = 0;
        let removedFolders = 0;
        let keptFolders = 0;
        if (record) {
          // Pins the restore added go — whether with their items above, or here for items that stay.
          const pins = await store.pinnedIds(ownerId);
          const take = new Set(record.pins);
          if (pins.some((id) => take.has(id))) await store.writePins(ownerId, pins.filter((id) => !take.has(id)));
          const now = new Set(await store.pinnedIds(ownerId));
          unpinned = record.pins.filter((id) => pinnedBefore.includes(id) && !now.has(id)).length;
          const config = (await repo.snapshot(ownerId)).config;
          const inUse = new Set((await store.liveRows(ownerId)).map((r) => r.folder_id));
          const drop = new Set(record.folders.filter((f) => !inUse.has(f.id) && config.categories.some((k) => k.id === f.id && k.label === f.label)).map((f) => f.id));
          keptFolders = record.folders.filter((f) => config.categories.some((k) => k.id === f.id)).length - drop.size;
          if (drop.size) await repo.writeCategories(ownerId, config.categories.filter((k) => !drop.has(k.id)));
          removedFolders = drop.size;
        }
        return { status: 200, body: { importId, removed, kept, unpinned, removedFolders, keptFolders, ownerRevision: 0 } };
      });
    } catch (e) {
      return fail(c, e);
    }
  });
  /** What a restore said it added (kept with its stored answer, as long as answers are: 30 days). */
  const importRecord = async (ownerId: string, importId: string): Promise<{ folders: { id: string; label: string }[]; pins: string[] } | null> => {
    const rows = await db.all<{ result: string }>('select result from item_ops where owner_id = ? and result like ?', [ownerId, `%"importId":"${importId.replace(/[%_]/g, '')}%`]);
    for (const r of rows) {
      const body = JSON.parse(r.result) as { importId?: string; undo?: { folders: { id: string; label: string }[]; pins: string[] } };
      if (body.importId === importId && body.undo) return body.undo;
    }
    return null;
  };

  /**
   * 导出 (format nexus-collection, version 2): everything a restore needs to rebuild the collection —
   * folders, pin order, items with their kind, catalog link and home-page settings (`app`), and the
   * uploaded icons those settings use (`icons`, PNG data URLs), so the file restores on its own.
   */
  app.get('/api/v2/export', async (c) => {
    try {
      if (c.get('viaDevice')) throw new ApiError(403, 'SCOPE_REQUIRED', '导出只能在网页中进行');
      const ownerId = owner(c);
      const pins = await store.pinnedIds(ownerId);
      const pinned = new Set(pins);
      const rows = await store.liveRows(ownerId);
      const iconData: Record<string, string> = {};
      const items = [];
      for (const r of rows) {
        const extra = (() => {
          try {
            return r.extra ? (JSON.parse(r.extra) as Record<string, unknown>) : null;
          } catch {
            return null;
          }
        })();
        const icon = extra?.icon as { source?: string; ref?: string } | undefined;
        if (icon?.source === 'upload' && icon.ref && !(icon.ref in iconData) && icons) {
          const path = await icons.filePath(ownerId, icon.ref);
          const bytes = path ? await readFile(path).catch(() => null) : null;
          if (bytes) iconData[icon.ref] = `data:image/png;base64,${bytes.toString('base64')}`;
        }
        items.push({ id: r.id, kind: r.kind, title: r.title, url: r.url, folderId: r.folder_id, tags: JSON.parse(r.tags || '[]') as string[], note: r.note, catalogId: r.catalog_id, pinned: pinned.has(r.id), createdAt: new Date(Number(r.created_at)).toISOString(), position: Number(r.position), ...(r.service_position === null || r.service_position === undefined ? {} : { servicePosition: Number(r.service_position) }), ...(r.icon_ref ? { iconRef: r.icon_ref } : {}), ...(extra && Object.keys(extra).length ? { app: extra } : {}) });
      }
      const date = new Date(now()).toISOString().slice(0, 10);
      c.header('Content-Disposition', `attachment; filename="nexus-collection-${date}.json"`);
      return c.json({ format: COLLECTION_FORMAT, version: COLLECTION_VERSION, exportedAt: new Date(now()).toISOString(), folders: await folders(ownerId), pins, items, icons: iconData });
    } catch (e) {
      return fail(c, e);
    }
  });

  return { limits: ITEM_LIMITS };
}
