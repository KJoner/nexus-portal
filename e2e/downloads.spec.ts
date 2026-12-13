import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from './fixtures';

/**
 * v0.5 下载中心 and 收藏到 Nexus on the built app (desktop Chrome / Edge, iPhone WebKit): the page
 * opens signed out (also for an account whose sign-in ended), versions come from the server, the
 * packages download; signed in, a 快捷指令 授权码 is made and works the way the shortcut calls it —
 * token only, no cookie, no client header — and stops working once revoked. Synthetic data only.
 */
test.use({ serviceWorkers: 'block' });

const VERSION = JSON.parse(readFileSync(join(import.meta.dirname, '../apps/chrome-extension/package.json'), 'utf8')).version as string;

test('signed out: the page, the versions and the packages; signing in only for a 授权码', async ({ browser, isMobile, baseURL }) => {
  const context = await browser.newContext({ ...(isMobile ? {} : { viewport: { width: 1440, height: 900 } }) });
  try {
    // An account whose session is gone (the same as signing out): the home page asks to sign in…
    await context.addInitScript(() => localStorage.setItem('nexus.workspace.v1', JSON.stringify({ kind: 'account', id: 'legacy-admin' })));
    const page = await context.newPage();
    await page.goto('/');
    await expect(page.getByLabel('访问密码')).toBeVisible();
    // …下载中心 does not.
    await page.goto('/downloads');
    await expect(page.getByRole('heading', { name: '下载中心', level: 1 })).toBeVisible();
    await expect(page.getByText(`版本 ${VERSION}`)).toBeVisible();
    const chrome = page.getByRole('link', { name: /下载 Chrome 版/ });
    await expect(chrome).toHaveAttribute('href', `/downloads/nexus-portal-chrome-v${VERSION}.zip`);
    const zip = await context.request.get(`${baseURL}/downloads/nexus-portal-edge-v${VERSION}.zip`);
    expect(zip.status()).toBe(200);
    expect(zip.headers()['content-disposition']).toContain(`nexus-portal-edge-v${VERSION}.zip`);
    expect((await zip.body()).toString()).toBe('PK e2e edge package');
    const shortcut = page.getByRole('region', { name: /收藏到 Nexus · iOS 快捷指令/ });
    await expect(shortcut.getByRole('link', { name: /添加「收藏到 Nexus」快捷指令/ })).toHaveAttribute('href', 'https://www.icloud.com/shortcuts/0e2e0e2e0e2e0e2e0e2e0e2e0e2e0e2e');
    // This deployment signs in with its access password, on the home page.
    await expect(shortcut.getByRole('link', { name: '到首页登录' })).toBeVisible();
    // An iPhone sees the 快捷指令 first, a computer the extension.
    const first = await page.locator('main > section').first().getAttribute('id');
    expect(first).toBe(isMobile ? 'shortcut' : 'extension');
    await expect(page.getByText(/Firefox|Safari 扩展/)).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test('signed in: 下载中心 from the home page, a 授权码 into 工作; the shortcut saves, finds the duplicate, and stops once revoked', async ({ home: page, isMobile, playwright, baseURL }) => {
  if (isMobile) {
    // The phone's home page: a long press on the wallpaper, 下载中心.
    await page.goto('/downloads');
  } else {
    await page.getByRole('navigation', { name: '主导航' }).getByRole('link', { name: '下载中心' }).click();
  }
  const shortcut = page.getByRole('region', { name: /收藏到 Nexus · iOS 快捷指令/ });
  await shortcut.getByRole('combobox', { name: '收藏保存到' }).selectOption({ label: '工作' });
  await shortcut.getByRole('button', { name: '生成授权码' }).click();
  // The generated one, not the tutorial's samples (nxd_… / nxd_) shown with an iCloud link.
  const token = (await shortcut.locator('code').filter({ hasText: /^nxd_[A-Za-z0-9_-]{43}$/ }).textContent())!;
  expect(token).toMatch(/^nxd_[A-Za-z0-9_-]{43}$/);
  await expect(shortcut.getByText(/授权码只显示这一次/)).toBeVisible();

  // The shortcut: no cookie, no client header — its token and what the share sheet gave.
  const phone = await playwright.request.newContext({ baseURL });
  try {
    const url = `https://share-${Date.now()}.example.test/article`;
    const save = await phone.post('/api/v2/quick-save', { headers: { authorization: `Bearer ${token}` }, data: { url, title: '分享来的文章' } });
    expect(save.status()).toBe(201);
    expect((await save.json()).message).toBe('已收藏「分享来的文章」到「工作」');
    const again = await phone.post('/api/v2/quick-save', { headers: { authorization: `Bearer ${token}` }, data: { url: [url], title: url } });
    expect(again.status()).toBe(200);
    expect((await again.json()).message).toBe('已经收藏过了：「分享来的文章」在「工作」');
    // In the account, in 工作, once — the web app reads it like any other favorite.
    const found = (await (await page.request.get(`/api/v2/items?q=${encodeURIComponent('分享来的文章')}`)).json()).items as { url: string; folderId: string }[];
    expect(found.filter((i) => i.url === url).map((i) => i.folderId)).toEqual(['work']);
    await page.goto('/settings/favorites?view=group:work');
    await expect(page.getByRole('listbox').getByText('分享来的文章').first()).toBeVisible();
    // v0.5.1: only the address (no title field at all) — saved under the host name and answered at
    // once; the page's title is read afterwards. This host does not resolve, so it keeps the host name.
    const bare = `https://bare-${Date.now()}.example.test/page`;
    const started = Date.now();
    const quick = await phone.post('/api/v2/quick-save', { headers: { authorization: `Bearer ${token}` }, data: { url: bare } });
    expect(Date.now() - started).toBeLessThan(3000);
    expect(quick.status()).toBe(201);
    const host = new URL(bare).hostname;
    expect(await quick.json()).toMatchObject({ title: host, titlePending: true, message: `已收藏「${host}」到「工作」，网页标题稍后自动补上` });
    await expect
      .poll(async () => ((await (await page.request.get(`/api/v2/items?q=${encodeURIComponent(host)}`)).json()).items as { url: string; title: string }[]).filter((i) => i.url === bare).map((i) => i.title))
      .toEqual([host]);
    // A token that only adds: reading is refused.
    expect((await phone.get('/api/v2/snapshot', { headers: { authorization: `Bearer ${token}` } })).status()).toBe(403);

    // 设置 › 账号与同步: listed as a 快捷指令, used just now; revoked there, the shortcut says so.
    await page.goto('/settings/account');
    const group = page.locator('section').filter({ has: page.getByRole('heading', { name: 'iOS 快捷指令' }) });
    await expect(group.getByText(/只能添加收藏 · 保存到「工作」 · 授权于 .+ · 最近使用/)).toBeVisible();
    await group.getByRole('button', { name: '撤销' }).click();
    await expect(page.getByRole('dialog')).toContainText('已经保存的收藏不受影响');
    await page.getByRole('dialog').getByRole('button', { name: '撤销访问' }).click();
    // A revocation by hand removes the authorization from the list (as for an extension).
    await expect(group.getByText('还没有授权快捷指令')).toBeVisible();
    const after = await phone.post('/api/v2/quick-save', { headers: { authorization: `Bearer ${token}` }, data: { url: `${url}?2` } });
    expect(after.status()).toBe(401);
    expect((await after.json()).message).toContain('重新生成授权码');
  } finally {
    await phone.dispose();
  }
});

test('signed out, the shortcut alone: no token, a sentence that says what to do', async ({ playwright, baseURL }) => {
  const phone = await playwright.request.newContext({ baseURL });
  try {
    const r = await phone.post('/api/v2/quick-save', { data: { url: 'https://x.example.test/' } });
    expect(r.status()).toBe(401);
    expect((await r.json()).message).toContain('下载中心');
  } finally {
    await phone.dispose();
  }
});

test('the extension link sits in the desktop navigation; the 下载中心 page is reached from settings search too', async ({ home: page, isMobile }) => {
  test.skip(isMobile, 'no top navigation on a phone');
  await expect(page.getByRole('navigation', { name: '主导航' }).getByRole('link', { name: '下载中心' })).toHaveAttribute('href', '/downloads');
  await page.goto('/settings');
  await page.getByLabel('搜索设置').first().fill('快捷指令');
  await expect(page.getByText('iOS 快捷指令').first()).toBeVisible();
});
