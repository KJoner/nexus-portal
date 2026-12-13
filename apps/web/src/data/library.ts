import { survivingAncestor, type BookmarkImportRequest, type Category, type CreateFavoritesAnswer, type CreateFavoritesRequest, type FavoritePatch, type Item, type ItemInput, type ItemPatch, type ItemWriteResult, type MoveItemsAnswer, type SaveFavoriteAnswer, type SnapshotResponse } from '@nexus/shared';
import { create } from 'zustand';
import { toast } from '../components/toast-store';
import { storage } from '../lib/storage';
import { currentTransport, onAccountChange, workspaceOwner } from './config-store';
import { HttpError, NetworkError, type RestoreDuplicates } from './transport';

/**
 * 收藏库 data (需求 §8.4, 契约 §6): a full snapshot once, then only changes after its cursor
 * (pulled whenever the account's revision moves). Writes go out with an opId; when the server
 * cannot be reached they wait in a queue kept per account on this device and are sent — with the
 * same opId, so never twice — when it can. Nothing of one account is ever sent as another.
 *
 * NEX-04: a queued change the server refuses because another device got there first (the item was
 * deleted, the same field changed, what it deletes was edited) is not dropped: it waits in this
 * account's conflict list until the person decides (apply mine / keep as a new item / discard).
 */
export type Folder = SnapshotResponse['folders'][number];

export interface QueuedOp {
  opId: string;
  /**
   * UI v2: `favorites` = 添加收藏 (one or many, all fields), `save` = 保存 of the unified editor
   * (all fields + pin, field-level CAS), `move` = 移动 / 排序 within or into a group.
   * v0.5: `pinOrder` = 首页快捷方式排序, `serviceOrder` = 服务排序 (each its own order only).
   */
  kind: 'create' | 'patch' | 'remove' | 'restore' | 'pin' | 'unpin' | 'favorites' | 'save' | 'move' | 'pinOrder' | 'serviceOrder';
  id?: string;
  body?: unknown;
  /** The item as this device last saw it (title for the conflict list, content for 另存一条). */
  seen?: Pick<Item, 'title' | 'url' | 'folderId' | 'tags' | 'note'>;
}

/** A queued change the server refused for good; kept until the person decides. */
export interface LibraryConflict {
  op: QueuedOp;
  code: string;
  message: string;
  details: Record<string, unknown> | null;
  at: number;
}

interface LibraryState {
  status: 'idle' | 'loading' | 'ready' | 'error';
  error: string;
  /** The account these items belong to. */
  owner: string | null;
  items: Record<string, Item>;
  pins: string[];
  folders: Folder[];
  cursor: string | null;
  queued: number;
  conflicts: LibraryConflict[];
  /** UI v2 (N3): 1 when this space was created with the eight starter sites (the snapshot's word); undefined until loaded. */
  starterVersion?: number;
  /** 回收站 read from the server (or the local store) since this space was loaded: not yet, under way, done, failed. */
  trash?: 'idle' | 'loading' | 'ready' | 'error';
}

const initial = (): LibraryState => ({ status: 'idle', error: '', owner: null, items: {}, pins: [], folders: [], cursor: null, queued: 0, conflicts: [], trash: 'idle' });
export const useLibrary = create<LibraryState>(() => initial());

const queueKey = (owner: string) => `nexus.library.queue.v1:${owner}`;
const conflictsKey = (owner: string) => `nexus.library.conflicts.v1:${owner}`;
const opId = (kind: string) => `${kind}-${(crypto.randomUUID?.() ?? `${Date.now()}${Math.random()}`).replace(/-/g, '').slice(0, 20)}`;
/** Whose collection this is: the verified account, or (v0.5) this browser's local collection. */
const ownerNow = () => workspaceOwner();
/** What the server says is final for this change and the person has to decide about. */
const KEPT = new Set(['ITEM_DELETED', 'FIELD_CONFLICT', 'REVISION_CONFLICT', 'DUPLICATE', 'QUOTA_EXCEEDED']);

function readQueue(owner: string | null): QueuedOp[] {
  return owner ? (storage.get<QueuedOp[]>(queueKey(owner)) ?? []) : [];
}
function writeQueue(owner: string, q: QueuedOp[]) {
  if (q.length) storage.set(queueKey(owner), q);
  else storage.remove(queueKey(owner));
  if (useLibrary.getState().owner === owner) useLibrary.setState({ queued: q.length });
}
function readConflicts(owner: string | null): LibraryConflict[] {
  return owner ? (storage.get<LibraryConflict[]>(conflictsKey(owner)) ?? []) : [];
}
function writeConflicts(owner: string, list: LibraryConflict[]) {
  if (list.length) storage.set(conflictsKey(owner), list.slice(-50));
  else storage.remove(conflictsKey(owner));
  if (useLibrary.getState().owner === owner) useLibrary.setState({ conflicts: list.slice(-50) });
}

/**
 * UI v2 (status pill): changes of 我的收藏 still waiting on this device for the collection on
 * screen — read from storage, so a page that has not loaded the collection (the home page) still
 * never claims 已同步 while something is queued from an earlier visit.
 */
export function storedQueueLength(): number {
  return readQueue(ownerNow()).length;
}

/** Another account signed in here: nothing of the previous one stays in memory. */
onAccountChange(() => useLibrary.setState(initial()));

function put(items: Item[]) {
  if (!items.length) return;
  const next = { ...useLibrary.getState().items };
  for (const i of items) {
    const old = next[i.id];
    // A change applied twice (snapshot page + changes, or a replay) never moves an item back.
    if (!old || old.version <= i.version) next[i.id] = i;
  }
  useLibrary.setState({ items: next });
}

export async function loadLibrary(): Promise<void> {
  const owner = ownerNow();
  if (!owner) return;
  const t = currentTransport();
  useLibrary.setState({ status: useLibrary.getState().owner === owner && useLibrary.getState().status === 'ready' ? 'ready' : 'loading', error: '', owner, queued: readQueue(owner).length, conflicts: readConflicts(owner) });
  try {
    let page = await t.items.snapshot();
    const items: Item[] = [...page.items];
    const first = page;
    while (page.nextPage) {
      page = await t.items.snapshot(page.nextPage);
      items.push(...page.items);
    }
    if (ownerNow() !== owner) return;
    // Live favorites only: 回收站 is read again after this (loadTrash).
    useLibrary.setState({ items: Object.fromEntries(items.map((i) => [i.id, i])), pins: first.pins, folders: first.folders, cursor: first.cursor, status: 'ready', starterVersion: first.starterVersion ?? 0, trash: 'idle' });
    // Pages and changes share the snapshot's watermark: what changed while paging comes next.
    await pullLibrary();
    await flushLibrary();
  } catch (e) {
    if (ownerNow() !== owner) return;
    useLibrary.setState({ status: 'error', error: e instanceof NetworkError ? '无法连接 Nexus 服务端' : e instanceof Error ? e.message : '加载失败' });
  }
}

/**
 * 回收站 (UI v2 N2, B09): the snapshot holds live favorites only, so what was deleted before this
 * page was opened is read on its own — otherwise a favorite moved to 回收站 yesterday (one by one,
 * or with 连同内容删除) could not be found there to restore. Older transports without it: the
 * trash shows what this page has seen.
 */
let trashLoading: Promise<void> | null = null;
export function loadTrash(): Promise<void> {
  trashLoading ??= (async () => {
    const owner = useLibrary.getState().owner;
    const t = currentTransport().items;
    if (!owner || owner !== ownerNow()) return;
    if (!t.trash) return void useLibrary.setState({ trash: 'ready' });
    useLibrary.setState({ trash: 'loading' });
    try {
      const list = await t.trash();
      if (useLibrary.getState().owner !== owner) return;
      put(list);
      useLibrary.setState({ trash: 'ready' });
    } catch {
      // Not now (offline, a passing error): 回收站 says so and offers to ask again; what this page knows stays.
      if (useLibrary.getState().owner === owner) useLibrary.setState({ trash: 'error' });
    }
  })().finally(() => {
    trashLoading = null;
  });
  return trashLoading;
}

/**
 * Groups deleted from this page: their favorites in 回收站 are filed under the nearest group that
 * is left — what the server and the local engine do with the tombstones (quietly, no new version,
 * so no change comes back for them). A restore then says, and shows, where they really go.
 */
export function refileTrashed(before: readonly Category[], after: readonly Category[]) {
  const kept = new Set(after.map((c) => c.id));
  const gone = new Set(before.filter((c) => !kept.has(c.id)).map((c) => c.id));
  if (!gone.size) return;
  const items = useLibrary.getState().items;
  let next: Record<string, Item> | null = null;
  for (const i of Object.values(items)) {
    if (i.deletedAt === null || !gone.has(i.folderId)) continue;
    next ??= { ...items };
    next[i.id] = { ...i, folderId: survivingAncestor(before, i.folderId, kept) };
  }
  if (next) useLibrary.setState({ items: next });
}

let pulling: Promise<void> | null = null;
export function pullLibrary(): Promise<void> {
  pulling ??= (async () => {
    const owner = useLibrary.getState().owner;
    let cursor = useLibrary.getState().cursor;
    if (!owner || !cursor || owner !== ownerNow()) return;
    try {
      for (;;) {
        const r = await currentTransport().items.changes(cursor);
        if (useLibrary.getState().owner !== owner) return;
        put(r.changes.flatMap((c) => (c.item ? [c.item] : [])));
        useLibrary.setState({ cursor: r.nextCursor, ...(r.pins ? { pins: r.pins } : {}), ...(r.folders ? { folders: r.folders } : {}) });
        cursor = r.nextCursor;
        if (!r.hasMore) break;
      }
    } catch (e) {
      // Too old (history pruned) or no longer valid: rebuild from a snapshot.
      if (e instanceof HttpError && (e.code === 'CURSOR_EXPIRED' || e.code === 'INVALID_CURSOR')) await loadLibrary();
    }
  })().finally(() => {
    pulling = null;
  });
  return pulling;
}

/** What a write answered: the item (applied here), or why it could not be done. */
export type WriteOutcome = { ok: true; item?: Item; queued?: boolean; pin?: ItemWriteResult['pin']; answer?: CreateFavoritesAnswer | MoveItemsAnswer | SaveFavoriteAnswer } | { ok: false; code: string; message: string; details?: Record<string, unknown> | null };

type Answer = ItemWriteResult | { pins: string[] } | CreateFavoritesAnswer | MoveItemsAnswer;

/** What to tell the person when a requested pin was refused (NEX-07); null when it was pinned. */
export function pinNotice(pin: ItemWriteResult['pin'] | undefined): string | null {
  if (!pin || pin.pinned) return null;
  return pin.code === 'PINS_FULL' ? `首页已固定满 ${pin.limit ?? 36} 个，这条没有固定（取消固定一个后可再固定）` : '这条不能固定到首页';
}

async function send(op: QueuedOp): Promise<Answer> {
  const t = currentTransport().items;
  const base = (op.body as { baseVersion?: number } | undefined)?.baseVersion;
  switch (op.kind) {
    case 'create':
      return t.create({ opId: op.opId, ...(op.body as object) } as Parameters<typeof t.create>[0]);
    case 'patch':
      return t.patch(op.id!, { opId: op.opId, ...(op.body as { baseVersion: number; patch: ItemPatch }) });
    case 'remove':
      return t.remove(op.id!, op.opId, base);
    case 'restore':
      return t.restore(op.id!, op.opId, base);
    case 'pin':
      return t.pin(op.id!, op.opId, (op.body as { position?: number } | undefined)?.position);
    case 'unpin':
      return t.unpin(op.id!, op.opId);
    case 'favorites':
      return t.createFavorites({ opId: op.opId, ...(op.body as Omit<CreateFavoritesRequest, 'opId'>) });
    case 'save':
      return t.saveFavorite(op.id!, { opId: op.opId, ...(op.body as { baseVersion: number; patch: FavoritePatch }) });
    case 'move':
      return t.moveItems({ opId: op.opId, ...(op.body as { ids: string[]; folderId: string; afterId?: string | null; baseVersions?: Record<string, number> }) });
    case 'pinOrder':
      return t.movePins({ opId: op.opId, ...(op.body as { ids: string[]; afterId?: string | null }) });
    case 'serviceOrder':
      return t.moveServices({ opId: op.opId, ...(op.body as { ids: string[]; afterId?: string | null; baseVersions?: Record<string, number> }) });
  }
}

function applyAnswer(res: Answer) {
  if ('results' in res) {
    // 添加收藏: every favorite as it is now, and the pins they got.
    const items = res.results.map((r) => r.item);
    put(items);
    const pins = useLibrary.getState().pins;
    const added = items.filter((i) => i.pinned && !pins.includes(i.id)).map((i) => i.id);
    if (added.length) useLibrary.setState({ pins: [...pins, ...added] });
  } else if ('items' in res) put(res.items);
  else if ('pins' in res) useLibrary.setState({ pins: res.pins });
  else {
    put([res.item]);
    const pins = useLibrary.getState().pins;
    if (res.item.pinned && !pins.includes(res.item.id)) useLibrary.setState({ pins: [...pins, res.item.id] });
    if (!res.item.pinned && pins.includes(res.item.id)) useLibrary.setState({ pins: pins.filter((x) => x !== res.item.id) });
  }
}

const retryable = (e: unknown) => e instanceof NetworkError || (e instanceof HttpError && e.retryable && e.status !== 401);

async function run(op: QueuedOp): Promise<WriteOutcome> {
  const owner = useLibrary.getState().owner;
  if (!owner) return { ok: false, code: 'NOT_READY', message: '我的收藏还没有加载' };
  // Changes still waiting go first: a new one never overtakes them (a delete before the queued edit).
  if (readQueue(owner).length) {
    writeQueue(owner, [...readQueue(owner), op]);
    void flushLibrary();
    return { ok: true, queued: true };
  }
  try {
    const res = await send(op);
    if (useLibrary.getState().owner === owner) applyAnswer(res);
    const pin = 'item' in res && 'pin' in res ? (res as ItemWriteResult).pin : undefined;
    return { ok: true, item: 'item' in res ? res.item : undefined, ...(pin ? { pin } : {}), ...('results' in res || 'items' in res || op.kind === 'save' ? { answer: res as CreateFavoritesAnswer | MoveItemsAnswer | SaveFavoriteAnswer } : {}) };
  } catch (e) {
    if (retryable(e)) {
      // Kept on this device with the same opId: sent later, applied once.
      writeQueue(owner, [...readQueue(owner), op]);
      if (e instanceof HttpError && e.retryAfter) setTimeout(() => void flushLibrary(), e.retryAfter * 1000);
      return { ok: true, queued: true };
    }
    if (e instanceof HttpError) {
      // Conflicts carry the current item: show it, so nothing is overwritten blindly.
      const current = (e.details?.item ?? null) as Item | null;
      if (current) put([current]);
      return { ok: false, code: e.code, message: e.message, details: e.details };
    }
    throw e;
  }
}

/** Sends what waited while offline, in order; stops at the first one that still cannot go. */
let flushing: Promise<void> | null = null;
export function flushLibrary(): Promise<void> {
  flushing ??= (async () => {
    const owner = useLibrary.getState().owner;
    if (!owner || owner !== ownerNow()) return;
    let q = readQueue(owner);
    while (q.length) {
      const op = q[0]!;
      try {
        applyAnswer(await send(op));
      } catch (e) {
        if (retryable(e)) return;
        if (!(e instanceof HttpError)) throw e;
        const current = (e.details?.item ?? null) as Item | null;
        if (current) put([current]);
        if (KEPT.has(e.code)) {
          // Another device got there first: kept for the person to decide, never dropped (NEX-04).
          writeConflicts(owner, [...readConflicts(owner), { op, code: e.code, message: e.message, details: e.details, at: Date.now() }]);
          toast({ msg: `一项离线时的更改没有完成：${e.message}。已保留在本机，请在我的收藏中处理`, tone: 'warn' });
        } else toast({ msg: `一项离线时的更改未能保存：${e.message}`, tone: 'warn' });
      }
      // Re-read: changes made while this one was on its way were appended meanwhile.
      writeQueue(owner, readQueue(owner).filter((x) => x.opId !== op.opId));
      q = readQueue(owner);
    }
  })().finally(() => {
    flushing = null;
  });
  return flushing;
}
if (typeof window !== 'undefined') window.addEventListener('online', () => void flushLibrary());

export type LibraryChoice = 'mine' | 'copy' | 'discard';

/** What can be done about a kept conflict (the page shows these buttons). */
export function conflictChoices(c: LibraryConflict): LibraryChoice[] {
  if ((c.op.kind === 'patch' || c.op.kind === 'save') && (c.code === 'ITEM_DELETED' || c.code === 'FIELD_CONFLICT')) return ['mine', 'copy', 'discard'];
  if ((c.op.kind === 'create' || c.op.kind === 'favorites') && c.code === 'DUPLICATE') return ['mine', 'copy', 'discard'];
  return ['mine', 'discard'];
}

/**
 * NEX-04: the person's decision about a kept conflict, sent as new requests (new opIds):
 *  - mine     a patch of a deleted item restores it (explicitly) and then applies the change; a
 *             field conflict applies my fields over the current version; a delete / restore goes
 *             ahead against what is there now; a duplicate updates the existing item;
 *  - copy     my version as a new item;
 *  - discard  keep what is there now.
 */
export async function resolveConflict(index: number, choice: LibraryChoice): Promise<WriteOutcome> {
  const owner = useLibrary.getState().owner;
  const c = useLibrary.getState().conflicts[index];
  if (!owner || !c) return { ok: false, code: 'NOT_READY', message: '我的收藏还没有加载' };
  const done = () => writeConflicts(owner, readConflicts(owner).filter((x) => x.at !== c.at || x.op.opId !== c.op.opId));
  if (choice === 'discard') {
    done();
    return { ok: true };
  }
  const current = (c.details?.item ?? null) as Item | null;
  const version = current?.version;
  let r: WriteOutcome;
  if (choice === 'copy' && c.op.kind === 'favorites') {
    r = await run({ ...c.op, opId: opId('fav'), body: { ...(c.op.body as object), duplicatePolicy: 'create' } });
  } else if (choice === 'copy') {
    const body = c.op.body as { patch?: ItemPatch; item?: ItemInput } | undefined;
    const from = c.op.kind === 'create' ? body?.item : current ? { title: current.title, url: current.url, folderId: current.folderId, tags: current.tags, note: current.note, ...body?.patch } : c.op.seen ? { ...c.op.seen, ...body?.patch } : null;
    if (!from) return { ok: false, code: 'NOT_AVAILABLE', message: '没有可另存的内容' };
    r = await run({ opId: opId('create'), kind: 'create', body: { source: 'manual', item: { kind: 'page', title: from.title, url: from.url, folderId: from.folderId, tags: from.tags, note: from.note }, pinToHome: false, duplicatePolicy: 'create' } });
  } else if ((c.op.kind === 'patch' || c.op.kind === 'save') && c.code === 'ITEM_DELETED' && current && version !== undefined) {
    const back = await run({ opId: opId('restore'), kind: 'restore', id: c.op.id, body: { baseVersion: version } });
    // The edit goes after the restore (queued behind it when offline); a restore adds one version.
    if (!back.ok) r = back;
    else r = await run({ ...c.op, opId: opId('patch'), body: { ...(c.op.body as object), baseVersion: back.item?.version ?? version + 1 } });
  } else if (c.op.kind === 'create' || c.op.kind === 'favorites') {
    r = await run({ ...c.op, opId: opId(c.op.kind), body: { ...(c.op.body as object), duplicatePolicy: c.code === 'DUPLICATE' ? 'update' : (c.op.body as { duplicatePolicy?: string })?.duplicatePolicy } });
  } else if (c.op.kind === 'move' || c.op.kind === 'serviceOrder' || c.op.kind === 'pinOrder') {
    // Mine: move them now, from where they are now (the order seen then no longer applies).
    const { baseVersions: _b, ...body } = c.op.body as { baseVersions?: Record<string, number> };
    r = await run({ ...c.op, opId: opId(c.op.kind), body });
  } else {
    // A newer base: what is there now (the server sent it along with the refusal).
    r = await run({ ...c.op, opId: opId(c.op.kind), body: { ...(c.op.body as object), ...(version !== undefined ? { baseVersion: version } : {}) } });
  }
  if (r.ok) done();
  return r;
}

// ── operations used by the page ─────────────────────────────────────────
const seenOf = (i: Item): QueuedOp['seen'] => ({ title: i.title, url: i.url, folderId: i.folderId, tags: i.tags, note: i.note });
export const libraryApi = {
  create: (item: ItemInput, opts: { pinToHome?: boolean; duplicatePolicy?: 'prompt' | 'update' | 'create' } = {}) => run({ opId: opId('create'), kind: 'create', body: { source: 'manual', item, pinToHome: !!opts.pinToHome, duplicatePolicy: opts.duplicatePolicy ?? 'prompt' } }),
  patch: (item: Item, patch: ItemPatch) => {
    // Shown at once; the server's answer (or its conflict) replaces it.
    put([{ ...item, ...patch, version: item.version }]);
    return run({ opId: opId('patch'), kind: 'patch', id: item.id, body: { baseVersion: item.version, patch }, seen: seenOf(item) });
  },
  /** With the version shown here (NEX-04): what was changed elsewhere since is not deleted blindly. */
  remove: (item: Item) => run({ opId: opId('remove'), kind: 'remove', id: item.id, body: { baseVersion: item.version }, seen: seenOf(item) }),
  /** Explicit, from the version shown in 回收站: a deletion undone (and redone) since is not overturned. */
  restore: (item: Item) => run({ opId: opId('restore'), kind: 'restore', id: item.id, body: { baseVersion: item.version }, seen: seenOf(item) }),
  pin: (item: Item, position?: number) => run({ opId: opId('pin'), kind: 'pin', id: item.id, body: { position } }),
  unpin: (item: Item) => run({ opId: opId('unpin'), kind: 'unpin', id: item.id }),
  async importItems(items: ItemInput[], folderId: string | undefined) {
    return currentTransport().items.importItems({ opId: opId('import'), folderId, items, skipDuplicates: true });
  },
  async undoImport(importId: string) {
    return currentTransport().items.undoImport(importId, opId('undo'));
  },
  /**
   * NEX-06: a Nexus backup is restored (folders, kinds, catalog links, icons, pin order), not
   * imported as pages. The preview and the restore use the same server-side plan; the restore
   * sends the preview's basis back, so a collection that changed meanwhile asks for a new preview.
   */
  previewRestore: (file: unknown, duplicates: RestoreDuplicates) => currentTransport().items.restoreCollection({ opId: opId('preview'), file, duplicates, dryRun: true }),
  restoreBackup: (file: unknown, duplicates: RestoreDuplicates, basis: number | undefined) => currentTransport().items.restoreCollection({ opId: opId('restore'), file, duplicates, dryRun: false, basis }),

  // ── UI v2 (v12.0.3 N1/N2/N3): 我的收藏 ───────────────────────────────────
  /**
   * 添加收藏 — one or many favorites with all their fields, in one transaction. Offline it waits in
   * this account's queue (same opId: saved once). `answer.results` / `answer.pin` say what happened.
   */
  addFavorites: (req: Omit<CreateFavoritesRequest, 'opId'>) => run({ opId: opId('fav'), kind: 'favorites', body: req }),
  /**
   * 保存 of the unified editor: every field and the pin at once, against the version shown (a field
   * changed elsewhere since is FIELD_CONFLICT and nothing is saved; the form keeps what was typed).
   */
  saveFavorite: (item: Item, patch: FavoritePatch) => {
    const { pin: _pin, app, ...fields } = patch;
    put([{ ...item, ...fields, ...(app ? { app: { ...(item.app ?? {}), ...app } } : {}), version: item.version }]);
    return run({ opId: opId('save'), kind: 'save', id: item.id, body: { baseVersion: item.version, patch }, seen: seenOf(item) });
  },
  /**
   * 移动 / 排序: these favorites, in this order, into `folderId` right after `afterId` (null: first;
   * undefined: last). Moved elsewhere since they were shown: FIELD_CONFLICT, nothing moved.
   */
  moveItems: (items: Item[], folderId: string, afterId?: string | null) =>
    run({ opId: opId('move'), kind: 'move', body: { ids: items.map((i) => i.id), folderId, ...(afterId !== undefined ? { afterId } : {}), baseVersions: Object.fromEntries(items.map((i) => [i.id, i.version])) } }),
  /** v0.5 首页快捷方式排序: these pinned favorites right after `afterId` (null: first; absent: last). Order only. */
  movePins: (items: Item[], afterId?: string | null) => run({ opId: opId('pinOrder'), kind: 'pinOrder', body: { ids: items.map((i) => i.id), ...(afterId !== undefined ? { afterId } : {}) } }),
  /** v0.5 服务排序: these services right after `afterId` in the 「服务」 list. Their groups and the pins stay as they are. */
  moveServices: (items: Item[], afterId?: string | null) =>
    run({ opId: opId('serviceOrder'), kind: 'serviceOrder', body: { ids: items.map((i) => i.id), ...(afterId !== undefined ? { afterId } : {}), baseVersions: Object.fromEntries(items.map((i) => [i.id, i.version])) } }),
  /** 书签导入的预览（tree: the groups it would create or use; nothing written). */
  previewBookmarks: (req: Omit<BookmarkImportRequest, 'opId' | 'dryRun'>) => currentTransport().items.previewImport({ opId: opId('preview'), ...req }),
  /** 书签导入 (tree by default for the new page: the file's folders become nested groups). */
  importBookmarks: (req: Omit<BookmarkImportRequest, 'opId' | 'dryRun'>) => currentTransport().items.importItems({ opId: opId('import'), ...req }),
};
