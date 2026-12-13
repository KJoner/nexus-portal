import { serviceOrder, type AppEntry } from '@nexus/shared';
import { describe, expect, it } from 'vitest';
import { inServiceOrder } from './status';

/**
 * v0.5 拖拽排序: the home page (drawer, 快速打开, status popover) lists services in the order of
 * 我的收藏 › 服务 — the dragged ones first by servicePosition, the others by group then position.
 */
describe('inServiceOrder', () => {
  const categories = [{ id: 'hosted' }, { id: 'dev' }, { id: 'none' }];
  // As the server sends config.apps: by position (all groups mixed), then id.
  const items = [
    { id: 'c', folderId: 'dev', position: 1, servicePosition: null },
    { id: 'a', folderId: 'hosted', position: 2, servicePosition: null },
    { id: 'd', folderId: 'none', position: 3, servicePosition: 5 },
    { id: 'b', folderId: 'hosted', position: 4, servicePosition: null },
    { id: 'e', folderId: 'dev', position: 5, servicePosition: 2 },
  ];
  const apps = items.map((i) => ({ id: i.id, categoryId: i.folderId, ...(i.servicePosition === null ? {} : { servicePosition: i.servicePosition }) })) as Pick<AppEntry, 'id' | 'categoryId' | 'servicePosition'>[];

  it('is the order 我的收藏 › 服务 shows', () => {
    expect(inServiceOrder(apps, categories).map((a) => a.id)).toEqual(serviceOrder(items, categories).map((i) => i.id));
    expect(inServiceOrder(apps, categories).map((a) => a.id)).toEqual(['e', 'd', 'a', 'b', 'c']);
  });

  it('without any drag: by group, then the order inside it (not the mixed position order)', () => {
    const plain = apps.map(({ id, categoryId }) => ({ id, categoryId }));
    expect(inServiceOrder(plain, categories).map((a) => a.id)).toEqual(['a', 'b', 'c', 'e', 'd']);
  });
});
