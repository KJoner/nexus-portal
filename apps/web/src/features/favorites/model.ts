import { descendantIds, groupPath, heightOf, hostOf, LOCKED_CATEGORY, matchApp, parentProblem, serviceOrder, siblingNameTaken, UNFILED, type AppEntry, type Category, type Item, type PinyinFn } from '@nexus/shared';

/**
 * 我的收藏的视图 (UI v2 · spec 02 N2, 03 §4–§5): which favorites a view shows, how many, in which
 * order. Only reads: every change goes through libraryApi / the group ops. The system views are not
 * groups (nothing can be moved into 「全部收藏」 or made a child of 「服务」).
 */
export type View = { kind: 'all' } | { kind: 'pinned' } | { kind: 'services' } | { kind: 'unfiled' } | { kind: 'trash' } | { kind: 'group'; id: string };
export type SortMode = 'manual' | 'name' | 'added' | 'updated';

export const SORT_LABEL: Record<SortMode, string> = { manual: '手动顺序', name: '按名称', added: '最近添加', updated: '最近修改' };

export const viewKey = (v: View) => (v.kind === 'group' ? `group:${v.id}` : v.kind);
export function parseView(s: string | null): View {
  if (!s) return { kind: 'all' };
  if (s.startsWith('group:')) return { kind: 'group', id: s.slice(6) };
  return (['all', 'pinned', 'services', 'unfiled', 'trash'] as const).includes(s as never) ? ({ kind: s } as View) : { kind: 'all' };
}

const clip = (s: string, n: number) => [...s].slice(0, n).join('').trim();
export const isService = (i: Item) => i.app?.kind === 'service';

/** A favorite as the home page and the icon renderer see it (its stored extra, or a plain site). */
export function asApp(i: Item): AppEntry {
  const a = i.app ?? {};
  return {
    id: i.id,
    kind: a.kind ?? 'site',
    name: clip(i.title, 32) || clip(hostOf(i.url), 32) || '收藏',
    description: a.description ?? '',
    url: i.url,
    lanUrl: a.lanUrl ?? '',
    prefer: a.prefer ?? 'ext',
    categoryId: i.folderId || UNFILED,
    hidden: a.hidden ?? false,
    showInServices: a.showInServices ?? true,
    aliases: a.aliases ?? [],
    icon: a.icon ?? { source: 'auto', ref: '', letter: '', tone: 0 },
    // As the home page and 快速打开 open it (AppSchema's default): a saved page opens in place too.
    openIn: a.openIn ?? 'same',
    health: a.health ?? { enabled: false, target: '/', intervalSec: 60 },
    ...(i.catalogId ? { catalogId: i.catalogId } : {}),
  };
}

/** 「工作 / 开发」, or 未分组. */
export function pathLabel(categories: readonly Category[], folderId: string): string {
  if (!folderId || folderId === UNFILED) return '未分组';
  const p = groupPath(categories, folderId);
  return p.length ? p.join(' / ') : '未分组';
}

export function groupExists(categories: readonly Category[], id: string) {
  return id !== UNFILED && id !== LOCKED_CATEGORY.hosted ? categories.some((c) => c.id === id) : categories.some((c) => c.id === id);
}

/** Direct and total (with every subgroup) counts of live favorites per group. */
export function groupCounts(categories: readonly Category[], live: readonly Item[]) {
  const direct = new Map<string, number>();
  for (const i of live) direct.set(i.folderId || UNFILED, (direct.get(i.folderId || UNFILED) ?? 0) + 1);
  const total = new Map<string, number>();
  for (const c of categories) {
    const below = descendantIds(categories, c.id);
    total.set(c.id, (direct.get(c.id) ?? 0) + below.reduce((n, id) => n + (direct.get(id) ?? 0), 0));
  }
  return { direct, total };
}

export function inView(i: Item, v: View, ctx: { pins: ReadonlySet<string>; categories: readonly Category[]; withSub: boolean }): boolean {
  switch (v.kind) {
    case 'trash':
      return i.deletedAt !== null;
    case 'all':
      return i.deletedAt === null;
    case 'pinned':
      return i.deletedAt === null && ctx.pins.has(i.id);
    case 'services':
      return i.deletedAt === null && isService(i);
    case 'unfiled':
      return i.deletedAt === null && (!i.folderId || i.folderId === UNFILED || !ctx.categories.some((c) => c.id === i.folderId));
    case 'group':
      if (i.deletedAt !== null) return false;
      if (i.folderId === v.id) return true;
      return ctx.withSub && descendantIds(ctx.categories, v.id).includes(i.folderId);
  }
}

/** Search over name (and its pinyin), address, aliases and tags; the whole collection by default. */
export function matches(i: Item, q: string, pinyin: PinyinFn | null): boolean {
  const s = q.trim();
  if (!s) return true;
  const app = asApp(i);
  if (matchApp({ ...app, name: clip(i.title, 64) || app.name, aliases: [...app.aliases, ...i.tags].slice(0, 40) }, s, pinyin)) return true;
  const low = s.toLowerCase();
  return i.title.toLowerCase().includes(low) || i.url.toLowerCase().includes(low) || i.tags.some((t) => t.toLowerCase().includes(low));
}

/** The manual order inside one group (position, then id) — the order 上移 / 下移 and drag change. */
export const byPosition = (a: Item, b: Item) => a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * The order a view shows. 名称 / 最近添加 / 最近修改 are views only — never written. Manual order:
 * 首页快捷方式 the pins, 服务 the services' own order (v0.5, serviceOrder), and views made of several
 * groups group by group (in tree order), then the group's own order.
 */
export function sortItems(list: Item[], mode: SortMode, ctx: { pins: readonly string[]; categories: readonly Category[]; view: View }): Item[] {
  const out = [...list];
  if (mode === 'name') return out.sort((a, b) => a.title.localeCompare(b.title, 'zh-Hans-CN'));
  if (mode === 'added') return out.sort((a, b) => b.createdAt - a.createdAt);
  if (mode === 'updated') return out.sort((a, b) => b.updatedAt - a.updatedAt);
  if (ctx.view.kind === 'pinned') {
    const at = new Map(ctx.pins.map((id, k) => [id, k]));
    return out.sort((a, b) => (at.get(a.id) ?? 1e9) - (at.get(b.id) ?? 1e9));
  }
  if (ctx.view.kind === 'services') return serviceOrder(out, ctx.categories);
  const rank = new Map<string, number>();
  ctx.categories.forEach((c, k) => rank.set(c.id, k));
  return out.sort((a, b) => (rank.get(a.folderId) ?? 1e6) - (rank.get(b.folderId) ?? 1e6) || byPosition(a, b));
}

/**
 * Manual ordering is possible where the view has an order of its own (spec 03 §5): one group (or
 * 未分组), and — v0.5 — 首页快捷方式 (the pins) and 服务 (the services' order). 全部收藏 and a group
 * shown with its subgroups mix several orders: nothing to reorder there.
 */
export const canReorder = (v: View, mode: SortMode, query: string, withSub: boolean) => mode === 'manual' && !query.trim() && (v.kind === 'unfiled' || v.kind === 'pinned' || v.kind === 'services' || (v.kind === 'group' && !withSub));

/** Which order a reorder in this view writes (v0.5: the three never write each other). */
export type OrderOf = { kind: 'group'; folderId: string } | { kind: 'pins' } | { kind: 'services' };
export function orderOf(v: View): OrderOf | null {
  if (v.kind === 'group') return { kind: 'group', folderId: v.id };
  if (v.kind === 'unfiled') return { kind: 'group', folderId: UNFILED };
  if (v.kind === 'pinned') return { kind: 'pins' };
  if (v.kind === 'services') return { kind: 'services' };
  return null;
}

/**
 * The favorite a dragged block lands right after (null: first) — the `afterId` of moveItems, the
 * same anchor 上移 / 下移 use. `ids` is the order on screen, `moving` what is dragged (the row, or
 * every selected row when the row is one of them), `from` / `to` the dragged row's index and the
 * index of the row it was dropped on. Downwards it goes after that row, upwards before it; rows
 * that move along are never their own anchor.
 */
export function dropAnchor(ids: readonly string[], moving: ReadonlySet<string>, from: number, to: number): string | null {
  for (let k = from < to ? to : to - 1; k >= 0; k--) if (!moving.has(ids[k]!)) return ids[k]!;
  return null;
}

/**
 * 分组树拖动 (spec 02 N4): where on a row the pointer is. The top and bottom quarters place the
 * dragged group before / after that row (same level); the middle makes it a subgroup of the row.
 */
export type TreeZone = 'before' | 'inside' | 'after';
export function treeZone(y: number, top: number, height: number, canHoldChildren = true): TreeZone {
  const r = (y - top) / Math.max(1, height);
  if (!canHoldChildren) return r < 0.5 ? 'before' : 'after';
  return r < 0.28 ? 'before' : r > 0.72 ? 'after' : 'inside';
}

/**
 * The `group.move` a drop on the tree asks for (null: dropped on itself). Inside a row: its last
 * subgroup. Below an open row that has subgroups: its first subgroup (that is where the line is
 * drawn). Before / after a row: that position among the row's siblings.
 */
export function treeDropMove(categories: readonly Category[], groupId: string, targetId: string, zone: TreeZone, targetOpen: boolean): { parentId: string | null; index?: number } | null {
  if (groupId === targetId) return null;
  const target = categories.find((c) => c.id === targetId);
  if (!target) return null;
  const hasKids = categories.some((c) => c.id !== UNFILED && (c.parentId ?? null) === targetId);
  if (zone === 'inside') return { parentId: targetId };
  if (zone === 'after' && hasKids && targetOpen) return { parentId: targetId, index: 0 };
  const parentId = target.parentId ?? null;
  const siblings = categories.filter((c) => c.id !== UNFILED && (c.parentId ?? null) === parentId && c.id !== groupId);
  const at = siblings.findIndex((c) => c.id === targetId);
  return { parentId, index: zone === 'before' ? at : at + 1 };
}

/**
 * Why that move is refused — the same rules, in the same words, as the shared group.move (which
 * still decides: the drop is sent and its refusal is what the person reads). Shown while hovering.
 */
export function treeDropProblem(categories: readonly Category[], groupId: string, parentId: string | null): string | null {
  const g = categories.find((c) => c.id === groupId);
  if (!g) return '分组不存在';
  if (g.locked) return `「${g.label}」不能移动`;
  return parentProblem(categories, g.id, parentId, heightOf(categories, g.id)) ?? (siblingNameTaken(categories, parentId, g.label, g.id) ? `目标位置已经有「${g.label}」了` : null);
}
