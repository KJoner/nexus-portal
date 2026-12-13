import type { APIRequestContext, Locator, Page } from '@playwright/test';
import { expect, freshTag, ops, signIn, test } from './fixtures';

/**
 * v0.5 拖拽排序 on the built app: 设置 › 我的收藏 › 首页快捷方式 and › 服务 sort by drag (list and
 * grid) and from the ⋯ menu on a phone. Each order is its own: dragging a pin moves no service and
 * no favorite inside its group, never changes a group or a pin. Read back from the server, after a
 * reload, from a second browser, and on the home page. Synthetic data only (example.test).
 */
test.use({ serviceWorkers: 'block' });

type App = { id: string; name: string; kind: string; categoryId: string; servicePosition?: number };
type It = { id: string; folderId: string; position: number; servicePosition?: number };
type Cfg = { pins: string[]; apps: App[]; categories: { id: string }[] };
const config = async (api: APIRequestContext) => (await (await api.get('/api/config')).json()).config as Cfg;
const items = async (api: APIRequestContext) => (await (await api.get('/api/v2/snapshot')).json()).items as It[];
/** What must not move when another order is dragged: every favorite's group and position, the pins. */
const fixed = async (api: APIRequestContext, without: 'pins' | 'services') => {
  const c = await config(api);
  const all = (await items(api)).map((i) => ({ id: i.id, folderId: i.folderId, position: i.position, ...(without === 'pins' ? { servicePosition: i.servicePosition ?? null } : {}) })).sort((a, b) => (a.id < b.id ? -1 : 1));
  return { all, ...(without === 'services' ? { pins: c.pins } : {}), groups: Object.fromEntries(c.apps.map((a) => [a.id, a.categoryId])) };
};
/** The services in the order every display shows (servicePosition first, then group and position — serviceOrder). */
const serviceIds = async (api: APIRequestContext) => {
  const [c, list] = [await config(api), await items(api)];
  const rank = new Map(c.categories.map((k, i) => [k.id, i]));
  const svc = new Set(c.apps.filter((a) => a.kind === 'service').map((a) => a.id));
  const sp = (i: It) => (typeof i.servicePosition === 'number' ? i.servicePosition : null);
  return list
    .filter((i) => svc.has(i.id))
    .sort((a, b) => {
      const [pa, pb] = [sp(a), sp(b)];
      if (pa !== null && pb !== null) return pa - pb || (a.id < b.id ? -1 : 1);
      if (pa !== null) return -1;
      if (pb !== null) return 1;
      return (rank.get(a.folderId) ?? 1e6) - (rank.get(b.folderId) ?? 1e6) || a.position - b.position || (a.id < b.id ? -1 : 1);
    })
    .map((i) => i.id);
};

async function pick(page: Page, from: Locator) {
  await from.scrollIntoViewIfNeeded();
  const a = (await from.boundingBox())!;
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(a.x + a.width / 2 + 6, a.y + a.height / 2 + 8, { steps: 4 });
}
async function over(page: Page, to: Locator, at: 'top' | 'middle' = 'middle') {
  const b = (await to.boundingBox())!;
  await page.mouse.move(b.x + Math.min(48, b.width / 2), at === 'top' ? b.y + 4 : b.y + b.height / 2, { steps: 14 });
}
const grip = (scope: Locator, title: string) => scope.getByRole('button', { name: `拖动以排序「${title}」（也可用空格键拿起后按方向键）` });
const titles = async (list: Locator) => (await list.getByRole('button', { name: /^拖动以排序「/ }).evaluateAll((els) => els.map((e) => e.getAttribute('data-dnd-name'))));

test('首页快捷方式: drag in the list and in the grid; the home page, a reload and another browser show it; nothing else moves', async ({ home: page, browser, isMobile }) => {
  test.skip(isMobile, 'a phone sorts with the ⋯ menu (next test)');
  const api = page.request;
  const before = await config(api);
  const name = (id: string) => before.apps.find((a) => a.id === id)!.name;
  const [p0, p1, p2] = before.pins as [string, string, string];
  const still = await fixed(api, 'pins');

  await page.goto('/settings/favorites?view=pinned');
  const list = page.getByRole('listbox', { name: /首页快捷方式（\d+ 条）/ });
  await expect(list).toBeVisible();
  await expect(page.getByText(/拖动把手调整首页快捷方式的顺序（不改变分组）/)).toBeVisible();
  expect(await titles(list)).toEqual(before.pins.map(name));

  // List: the third pin onto the top half of the first → first.
  await pick(page, grip(list, name(p2)));
  await over(page, list.getByRole('option').first(), 'top');
  await page.mouse.up();
  await expect.poll(async () => (await config(api)).pins.slice(0, 3)).toEqual([p2, p0, p1]);
  expect(await fixed(api, 'pins')).toEqual(still);

  // Grid: the same order, sorted by drag the same way.
  await page.getByRole('radio', { name: '网格' }).click();
  const grid = page.getByRole('list', { name: /首页快捷方式，\d+ 项/ });
  await expect(grid.locator('[data-card]').first()).toHaveAttribute('data-card', p2);
  await pick(page, grip(grid, name(p1)));
  await over(page, grid.locator(`[data-card="${p2}"]`));
  await page.mouse.up();
  await expect.poll(async () => (await config(api)).pins.slice(0, 3)).toEqual([p1, p2, p0]);
  expect(await fixed(api, 'pins')).toEqual(still);

  // A reload, the home page and another browser: the same order.
  await page.reload();
  await page.getByRole('radio', { name: '列表' }).click();
  expect((await titles(page.getByRole('listbox', { name: /首页快捷方式/ }))).slice(0, 3)).toEqual([p1, p2, p0].map(name));
  await page.goto('/');
  await expect(page.locator('[data-dock]').first()).toHaveAttribute('data-dock', p1);
  await expect(page.locator('[data-dock]').nth(1)).toHaveAttribute('data-dock', p2);
  const other = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  try {
    await signIn(other);
    const b = await other.newPage();
    await b.goto('/');
    await expect(b.locator('[data-dock]').first()).toHaveAttribute('data-dock', p1);
    await b.goto('/settings/favorites?view=pinned');
    await expect.poll(async () => (await titles(b.getByRole('listbox', { name: /首页快捷方式/ }))).slice(0, 3)).toEqual([p1, p2, p0].map(name));
  } finally {
    await other.close();
  }
});

test('服务: drag in the list and in the grid; 快速打开 on the home page follows; pins and groups stay', async ({ home: page, isMobile }) => {
  test.skip(isMobile, 'a phone sorts with the ⋯ menu (next test)');
  const api = page.request;
  const tag = freshTag();
  // Three services of our own in two groups (the seed's three stay where they are).
  const made = [
    { id: `sa${tag}`, name: `服务甲${tag.slice(-4)}`, categoryId: 'hosted' },
    { id: `sb${tag}`, name: `服务乙${tag.slice(-4)}`, categoryId: 'dev' },
    { id: `sc${tag}`, name: `服务丙${tag.slice(-4)}`, categoryId: 'hosted' },
  ];
  await ops(api, made.map((m) => ({ type: 'app.upsert', base: null, app: { ...m, kind: 'service', url: `https://${m.id}.example.test/`, icon: { source: 'letter', letter: m.name.slice(0, 1) } } })));
  const start = await serviceIds(api);
  const still = await fixed(api, 'services');
  const name = Object.fromEntries((await config(api)).apps.map((a) => [a.id, a.name]));

  await page.goto('/settings/favorites?view=services');
  const list = page.getByRole('listbox', { name: /服务（\d+ 条）/ });
  await expect(list).toBeVisible();
  expect(await titles(list)).toEqual(start.map((id) => name[id]));

  // List: 丙 to the very top.
  await pick(page, grip(list, made[2]!.name));
  await over(page, list.getByRole('option').first(), 'top');
  await page.mouse.up();
  const once = [made[2]!.id, ...start.filter((id) => id !== made[2]!.id)];
  await expect.poll(() => serviceIds(api)).toEqual(once);
  expect(await fixed(api, 'services')).toEqual(still);

  // Grid: 乙 onto 丙's card.
  await page.getByRole('radio', { name: '网格' }).click();
  const grid = page.getByRole('list', { name: /服务，\d+ 项/ });
  await pick(page, grip(grid, made[1]!.name));
  await over(page, grid.locator(`[data-card="${made[2]!.id}"]`));
  await page.mouse.up();
  await expect.poll(async () => (await serviceIds(api)).slice(0, 2)).toEqual([made[1]!.id, made[2]!.id]);
  expect(await fixed(api, 'services')).toEqual(still);
  const final = await serviceIds(api);

  // After a reload the list says the same; on the home page 快速打开 lists the services that way.
  await page.reload();
  await page.getByRole('radio', { name: '列表' }).click();
  expect(await titles(page.getByRole('listbox', { name: /服务（/ }))).toEqual(final.map((id) => name[id]));
  await page.goto('/');
  await page.getByRole('button', { name: '快速打开' }).click();
  const drawer = page.getByRole('dialog', { name: '快速打开' });
  const section = drawer.locator('section').filter({ has: page.getByRole('heading', { name: '服务', exact: true }) });
  await expect(section.getByRole('link').first()).toContainText(name[final[0]!]!);
  const shown = await section.getByRole('link').evaluateAll((els) => els.map((e) => e.querySelector('.font-medium')?.textContent ?? ''));
  expect(shown.filter((n) => made.some((m) => m.name === n))).toEqual(final.filter((id) => made.some((m) => m.id === id)).map((id) => name[id]));
});

test('phone: 首页快捷方式 and 服务 from the ⋯ menu — each in its own order, nothing else moves', async ({ home: page, isMobile }) => {
  test.skip(!isMobile, 'the desktop drags (tests above)');
  const api = page.request;
  const before = await config(api);
  const name = (id: string) => before.apps.find((a) => a.id === id)!.name;
  const [p0, p1] = before.pins as [string, string];
  const pinsStill = await fixed(api, 'pins');

  await page.goto('/settings/favorites?view=pinned');
  // The phone's ⋯ opens a sheet named after the favorite, its actions as buttons.
  await page.getByRole('button', { name: `「${name(p1)}」的操作` }).click();
  const sheet = page.getByRole('dialog', { name: name(p1) });
  await expect(sheet.getByRole('button', { name: '在首页上移' })).toBeVisible();
  await sheet.getByRole('button', { name: '移到首页最前' }).click();
  await expect.poll(async () => (await config(api)).pins.slice(0, 2)).toEqual([p1, p0]);
  expect(await fixed(api, 'pins')).toEqual(pinsStill);

  const services = await serviceIds(api);
  const svcStill = await fixed(api, 'services');
  const last = services[services.length - 1]!;
  await page.goto('/settings/favorites?view=services');
  await page.getByRole('button', { name: `「${name(last)}」的操作` }).click();
  const svcSheet = page.getByRole('dialog', { name: name(last) });
  await expect(svcSheet.getByRole('button', { name: '在服务上移' })).toBeVisible();
  // Not the group's words: in this view a step moves the service among the services.
  await expect(svcSheet.getByRole('button', { name: '在分组里上移' })).toHaveCount(0);
  await svcSheet.getByRole('button', { name: '移到服务最前' }).click();
  await expect.poll(async () => (await serviceIds(api))[0]).toBe(last);
  expect(await fixed(api, 'services')).toEqual(svcStill);

  // The phone's home page: the pins in their new order.
  await page.goto('/');
  await expect.poll(async () => (await config(api)).pins[0]).toBe(p1);
});
