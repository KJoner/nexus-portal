import { describe, expect, it } from 'vitest';
import { FavoriteRefused } from './favorites';
import { emptyLocalState, homeView, LocalApiError, localItems, localSnapshot, pinnedIds, readLocalState, type LocalState } from './local-engine';
import { movePinsOrder, placeServices, serviceOrder, type ServiceOrdered } from './manual-order';

/**
 * v0.5 首页快捷方式与服务的手动顺序：规则本身，以及浏览器本地收藏（网页与扩展共用）里的实现。
 * 四种次序互不改写：同级分组、分组内收藏、首页快捷方式（pins）、服务（servicePosition）。
 */
const refusal = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e as FavoriteRefused | LocalApiError;
  }
  throw new Error('not refused');
};

describe('movePinsOrder', () => {
  const pins = ['a', 'b', 'c', 'd'];
  it('puts a block after the anchor (null: first, absent: last), in the order given', () => {
    expect(movePinsOrder(pins, ['d'], null)).toEqual(['d', 'a', 'b', 'c']);
    expect(movePinsOrder(pins, ['a'], undefined)).toEqual(['b', 'c', 'd', 'a']);
    expect(movePinsOrder(pins, ['a', 'c'], 'd')).toEqual(['b', 'd', 'a', 'c']);
    expect(movePinsOrder(pins, ['c', 'a'], 'b')).toEqual(['b', 'c', 'a', 'd']);
  });
  it('refuses what is no longer pinned, an anchor no longer pinned, or itself as anchor — with the order now', () => {
    for (const [ids, after] of [
      [['x'], null],
      [['a'], 'x'],
      [['a'], 'a'],
    ] as const) {
      const e = refusal(() => movePinsOrder(pins, ids, after)) as FavoriteRefused;
      expect([e.status, e.code, e.details]).toEqual([409, 'ORDER_CONFLICT', { order: pins }]);
    }
  });
});

describe('serviceOrder / placeServices', () => {
  const cats = [{ id: 'work' }, { id: 'life' }];
  const svc = (id: string, folderId: string, position: number, servicePosition: number | null = null): ServiceOrdered => ({ id, folderId, position, servicePosition });

  it('never ordered: groups in tree order, then their own order; ordered ones first', () => {
    const list = [svc('l1', 'life', 1), svc('w2', 'work', 2), svc('w1', 'work', 1), svc('x', 'gone', 0)];
    expect(serviceOrder(list, cats).map((s) => s.id)).toEqual(['w1', 'w2', 'l1', 'x']);
    expect(serviceOrder([...list, svc('o', 'life', 9, 5)], cats).map((s) => s.id)).toEqual(['o', 'w1', 'w2', 'l1', 'x']);
  });

  it('the first order numbers every service in the order shown; later moves write only the moved', () => {
    const list = [svc('w1', 'work', 1), svc('w2', 'work', 2), svc('l1', 'life', 1)];
    expect([...placeServices(list, cats, ['l1'], null)]).toEqual([
      ['l1', 1],
      ['w1', 2],
      ['w2', 3],
    ]);
    const ordered = [svc('w1', 'work', 1, 2), svc('w2', 'work', 2, 3), svc('l1', 'life', 1, 1)];
    expect([...placeServices(ordered, cats, ['w2'], 'l1')]).toEqual([['w2', 1.5]]);
    // A new (never ordered) service shows last. Moving it is placed between its neighbours; moving
    // another while it stays unordered numbers the list again (so it gets its place too).
    const withNew = [...ordered, svc('n', 'work', 3)];
    expect(serviceOrder(withNew, cats).map((s) => s.id)).toEqual(['l1', 'w1', 'w2', 'n']);
    expect([...placeServices(withNew, cats, ['n'], 'l1')]).toEqual([['n', 1.5]]);
    expect([...placeServices(withNew, cats, ['w2'], null)]).toEqual([
      ['w2', 1],
      ['l1', 2],
      ['w1', 3],
      ['n', 4],
    ]);
  });

  it('when the gap is used up the whole list is renumbered; a missing or moving anchor is ORDER_CONFLICT', () => {
    const tight = [svc('a', 'work', 1, 1), svc('b', 'work', 2, 1 + 1e-7), svc('c', 'work', 3, 2)];
    // a, c, b → 1, 2, 3: c already has 2, so only b is written.
    expect([...placeServices(tight, cats, ['c'], 'a')]).toEqual([['b', 3]]);
    expect((refusal(() => placeServices(tight, cats, ['a'], 'zz')) as FavoriteRefused).code).toBe('ORDER_CONFLICT');
    expect((refusal(() => placeServices(tight, cats, ['a'], 'a')) as FavoriteRefused).code).toBe('ORDER_CONFLICT');
  });
});

describe('本地收藏：首页快捷方式与服务排序（INV：三种次序互不改写）', () => {
  let t = Date.UTC(2026, 11, 13);
  const now = () => (t += 1000);
  let n = 0;
  const op = (p = 'op') => `${p}-order-${++n}`;
  const items = (s: LocalState) => localItems.snapshot(s).items;
  const inGroup = (s: LocalState, folderId: string) =>
    items(s)
      .filter((i) => i.folderId === folderId)
      .sort((a, b) => a.position - b.position)
      .map((i) => i.title);
  const add = (s: LocalState, title: string, folderId: string, service = false) =>
    localItems.createFavorites(s, { opId: op('f'), items: [{ kind: 'app', title, url: `https://o.example.org/${title}`, folderId, ...(service ? { app: { kind: 'service' as const } } : {}) }] }, now()).results[0]!.item;

  it('首页快捷方式：跨分组移动只改 pins，分组与固定状态不变；首页按新顺序显示', () => {
    const s = emptyLocalState('local:pins', now(), { starter: false });
    const [w1, w2, l1] = [add(s, 'W1', 'work'), add(s, 'W2', 'work'), add(s, 'L1', 'life')];
    for (const i of [w1, w2, l1]) localItems.pin(s, i.id, op('p'), undefined, now());
    const groups = { work: inGroup(s, 'work'), life: inGroup(s, 'life') };
    const answer = localItems.movePins(s, { opId: op('mp'), ids: [l1.id, w1.id], afterId: null }, now());
    expect(answer.pins).toEqual([l1.id, w1.id, w2.id]);
    expect(pinnedIds(s)).toEqual([l1.id, w1.id, w2.id]);
    expect(localSnapshot(s).config.pins).toEqual([l1.id, w1.id, w2.id]);
    expect({ work: inGroup(s, 'work'), life: inGroup(s, 'life') }).toEqual(groups);
    expect(items(s).map((i) => [i.title, i.folderId, i.pinned])).toEqual(
      expect.arrayContaining([
        ['W1', 'work', true],
        ['W2', 'work', true],
        ['L1', 'life', true],
      ]),
    );
    localItems.unpin(s, w2.id, op('u'), now());
    expect((refusal(() => localItems.movePins(s, { opId: op('mp'), ids: [w1.id], afterId: w2.id }, now())) as LocalApiError).code).toBe('ORDER_CONFLICT');
  });

  it('服务：自己的顺序，跨重新读取保留；首页服务区（config.apps）带上位置；分组内顺序与 pins 不动', () => {
    let s = emptyLocalState('local:svc', now(), { starter: false });
    const [s1, s2, s3] = [add(s, 'S1', 'work', true), add(s, 'S2', 'work', true), add(s, 'S3', 'life', true)];
    localItems.pin(s, s1.id, op('p'), undefined, now());
    const groups = { work: inGroup(s, 'work'), life: inGroup(s, 'life') };
    const pins = pinnedIds(s);
    localItems.moveServices(s, { opId: op('ms'), ids: [s3.id], afterId: null, baseVersions: { [s3.id]: s3.version } }, now());
    s = readLocalState(JSON.parse(JSON.stringify(s)))!;
    expect(serviceOrder(items(s).filter((i) => i.app?.kind === 'service'), s.doc.categories).map((i) => i.title)).toEqual(['S3', 'S1', 'S2']);
    expect(Object.fromEntries(homeView(s).apps.map((a) => [a.name, a.servicePosition]))).toEqual({ S3: 1, S1: 2, S2: 3 });
    expect({ work: inGroup(s, 'work'), life: inGroup(s, 'life') }).toEqual(groups);
    expect(pinnedIds(s)).toEqual(pins);
    // Moved elsewhere since it was shown: FIELD_CONFLICT, nothing written.
    const e = refusal(() => localItems.moveServices(s, { opId: op('ms'), ids: [s3.id], afterId: s2.id, baseVersions: { [s3.id]: s3.version } }, now())) as LocalApiError;
    expect([e.code, e.details?.conflictFields]).toEqual(['FIELD_CONFLICT', ['servicePosition']]);
    // A group move does not touch the services' order.
    localItems.moveItems(s, { opId: op('mv'), ids: [s2.id], folderId: 'work', afterId: null }, now());
    expect(serviceOrder(items(s).filter((i) => i.app?.kind === 'service'), s.doc.categories).map((i) => i.title)).toEqual(['S3', 'S1', 'S2']);
    expect(inGroup(s, 'work')).toEqual(['S2', 'S1']);
  });
});
