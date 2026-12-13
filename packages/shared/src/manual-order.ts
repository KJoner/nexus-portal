import { z } from 'zod';
import { FavoriteRefused, placeInGroup, type Placed } from './favorites';
import { OpIdSchema } from './items';
import { MAX_PINS } from './schema';

/**
 * v0.5 首页快捷方式与服务的手动顺序。四种手动次序互不改写：
 *  - 同级分组（categories 数组）、分组内收藏（`position`）——UI v2 已有；
 *  - 首页快捷方式（`pins`）——这里补上「按锚点移动一块」，供 我的收藏 › 首页快捷方式 拖动；
 *  - 服务（`servicePosition`）——新增，只在「服务」视图里比较，和所在分组、首页固定都无关。
 * 服务器、浏览器本地收藏和扩展的本地收藏都用这里的同一套规则。
 */

const ItemIdRef = z.string().min(1).max(64);

/**
 * 首页快捷方式排序：`ids`（屏幕上的先后）放到 `afterId` 之后（null：最前；缺省：最后）。
 * 只改顺序，不固定、不取消固定，也不碰收藏所在的分组。
 */
export const MovePinsSchema = z.object({
  opId: OpIdSchema,
  ids: z.array(ItemIdRef).min(1).max(MAX_PINS),
  afterId: ItemIdRef.nullable().optional(),
});
export type MovePinsRequest = z.input<typeof MovePinsSchema>;

/**
 * 服务排序：`ids` 放到服务列表里 `afterId` 之后。`baseVersions`：客户端看到的版本；
 * 别处在那之后排过这条服务，就是 FIELD_CONFLICT（字段 servicePosition）。
 */
export const MoveServicesSchema = z.object({
  opId: OpIdSchema,
  ids: z.array(ItemIdRef).min(1).max(200),
  afterId: ItemIdRef.nullable().optional(),
  baseVersions: z.record(z.string(), z.number().int().min(1)).optional(),
});
export type MoveServicesRequest = z.input<typeof MoveServicesSchema>;

export interface MovePinsAnswer {
  pins: string[];
  ownerRevision: number;
}

/** 新的首页顺序。要移动的必须都还在首页、锚点也必须还在首页，否则 ORDER_CONFLICT（附现在的顺序）。 */
export function movePinsOrder(pins: readonly string[], ids: readonly string[], afterId: string | null | undefined): string[] {
  const moving = [...new Set(ids)];
  const conflict = (message: string) => new FavoriteRefused(409, 'ORDER_CONFLICT', message, { order: [...pins] });
  if (moving.some((id) => !pins.includes(id))) throw conflict('有的快捷方式已经不在首页上了，请刷新后再排序');
  const set = new Set(moving);
  const rest = pins.filter((id) => !set.has(id));
  let at: number;
  if (afterId === undefined) at = rest.length;
  else if (afterId === null) at = 0;
  else {
    if (set.has(afterId)) throw conflict('不能把快捷方式放在它自己后面');
    const i = rest.indexOf(afterId);
    if (i < 0) throw conflict('要放在它后面的那个快捷方式已不在首页上，请刷新后再排序');
    at = i + 1;
  }
  return [...rest.slice(0, at), ...moving, ...rest.slice(at)];
}

/** 服务排序要看的字段（服务器行与本地行含义相同）。 */
export interface ServiceOrdered {
  id: string;
  folderId: string;
  position: number;
  servicePosition?: number | null;
}

/**
 * 「服务」的手动顺序：排过的按 servicePosition；从没排过的（新加的服务、升级前的数据）排在后面，
 * 按以前的推导顺序——分组在树里的先后，再按分组内的顺序。网页、首页服务区和服务器都用它。
 */
export function serviceOrder<T extends ServiceOrdered>(list: readonly T[], categories: readonly { id: string }[]): T[] {
  const rank = new Map<string, number>();
  categories.forEach((c, k) => rank.set(c.id, k));
  const sp = (t: T) => (typeof t.servicePosition === 'number' && Number.isFinite(t.servicePosition) ? t.servicePosition : null);
  const id = (a: T, b: T) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return [...list].sort((a, b) => {
    const pa = sp(a);
    const pb = sp(b);
    if (pa !== null && pb !== null) return pa - pb || id(a, b);
    if (pa !== null) return -1;
    if (pb !== null) return 1;
    return (rank.get(a.folderId) ?? 1e6) - (rank.get(b.folderId) ?? 1e6) || a.position - b.position || id(a, b);
  });
}

/**
 * 服务排序要写的新位置：`services` 是现在全部的服务（任意顺序），`ids` 按屏幕先后放到 `afterId` 后。
 * 都排过、锚点两侧还有空隙时只写移动的那几条；否则（有从没排过的，或空隙用完）整列重新编号 1、2、3……，
 * 只写值真的变了的。锚点不在服务里，或就是被移动的那条：ORDER_CONFLICT（附现在的顺序）。
 */
export function placeServices<T extends ServiceOrdered>(services: readonly T[], categories: readonly { id: string }[], ids: readonly string[], afterId: string | null | undefined): Map<string, number> {
  const order = serviceOrder(services, categories);
  const moving = [...new Set(ids)];
  const set = new Set(moving);
  const rest = order.filter((s) => !set.has(s.id));
  const conflict = (message: string) => new FavoriteRefused(409, 'ORDER_CONFLICT', message, { order: order.map((s) => s.id) });
  if (afterId !== undefined && afterId !== null && !rest.some((s) => s.id === afterId)) throw conflict(set.has(afterId) ? '不能把服务放在它自己后面' : '要放在它后面的那个服务已经不是服务了，请刷新后再排序');
  const writes = new Map<string, number>();
  if (rest.every((s) => typeof s.servicePosition === 'number')) {
    const placed = placeInGroup(
      rest.map((s): Placed => ({ id: s.id, position: s.servicePosition as number })),
      moving.length,
      afterId,
    );
    if (!placed.renumber) {
      moving.forEach((id, i) => writes.set(id, placed.positions[i]!));
      return writes;
    }
  }
  const at = afterId === undefined ? rest.length : afterId === null ? 0 : rest.findIndex((s) => s.id === afterId) + 1;
  const next = [...rest.slice(0, at).map((s) => s.id), ...moving, ...rest.slice(at).map((s) => s.id)];
  const now = new Map(services.map((s) => [s.id, s.servicePosition ?? null]));
  next.forEach((id, i) => {
    if (now.get(id) !== i + 1) writes.set(id, i + 1);
  });
  return writes;
}
