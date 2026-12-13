import type { DeviceInfo, DownloadsResponse } from '@nexus/shared';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useToastStore } from '../../components/toast-store';
import { useIdentity } from '../../data/identity';
import type { AccountFolder } from '../../data/transport';
import { DevicesSection } from '../settings/pages/DevicesSection';
import DownloadsPage, { isAppleMobile } from './DownloadsPage';

/**
 * v0.5 下载中心 and the 快捷指令 authorizations in 设置: the page is readable signed out, versions
 * come from the server, the token is shown once; the device list keeps 快捷指令 apart from extensions.
 */
const FOLDERS: AccountFolder[] = [
  { id: 'work', label: '工作', locked: false, parentId: null },
  { id: 'docs', label: '文档', locked: false, parentId: 'work' },
  { id: 'hosted', label: '自托管服务', locked: true, parentId: null },
  { id: 'none', label: '未分组', locked: true, parentId: null },
];
const INFO: DownloadsResponse = {
  extension: {
    version: '0.2.0',
    releaseUrl: 'https://github.com/KJoner/nexus-portal/releases/tag/ext-v0.2.0',
    files: [
      { browser: 'chrome', name: 'nexus-portal-chrome-v0.2.0.zip', size: 5841292, sha256: 'a'.repeat(64), url: '/downloads/nexus-portal-chrome-v0.2.0.zip' },
      { browser: 'edge', name: 'nexus-portal-edge-v0.2.0.zip', size: 5840923, sha256: 'b'.repeat(64), url: '/downloads/nexus-portal-edge-v0.2.0.zip' },
    ],
  },
  releasesUrl: 'https://github.com/KJoner/nexus-portal/releases?q=ext-v&expanded=true',
  shortcut: { version: '1.0', installUrl: null },
};

function open(element: ReactNode, path = '/downloads') {
  const router = createMemoryRouter([{ path: '*', element }], { initialEntries: [path] });
  render(<RouterProvider router={router} />);
  return userEvent.setup();
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
let signedIn = false;
let info: DownloadsResponse = INFO;
const calls: { path: string; method: string; body: unknown }[] = [];

beforeEach(() => {
  signedIn = false;
  info = INFO;
  calls.length = 0;
  useToastStore.setState({ current: null });
  useIdentity.setState({ status: 'unknown', me: null, options: null, optionsFailed: false });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string, init: RequestInit = {}) => {
      calls.push({ path, method: init.method ?? 'GET', body: init.body ? JSON.parse(init.body as string) : undefined });
      if (path === '/api/v2/downloads') return json(200, info);
      if (path === '/api/v2/auth/options') return json(200, { oidc: true, legacyPassword: false, registration: 'closed', accountUrl: null });
      if (path === '/api/v2/me') return signedIn ? json(200, { role: 'user', session: 'oidc', account: { id: 'u1', email: '', displayName: '测试用户' } }) : json(401, { error: { code: 'unauthorized', message: '未登录' } });
      if (path === '/api/v2/folders') return json(200, { folders: FOLDERS, account: { id: 'u1', label: '测试用户' } });
      if (path === '/api/devices/shortcut') return json(201, { token: `nxd_${'x'.repeat(43)}`, device: { id: 'd9', name: '收藏到 Nexus · iPhone', kind: 'shortcut', scopes: ['items:add'], folderId: (init.body && JSON.parse(init.body as string).folderId) ?? null, createdAt: new Date().toISOString(), lastUsedAt: null } });
      return json(404, { error: { code: 'not_found', message: '未找到' } });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('下载中心', () => {
  it('signed out: versions, sizes and download links from the server; signing in only to make a 授权码', async () => {
    open(<DownloadsPage />);
    expect(await screen.findByText('版本 0.2.0')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /下载 Chrome 版（5\.6 MB）/ })).toHaveAttribute('href', '/downloads/nexus-portal-chrome-v0.2.0.zip');
    expect(screen.getByRole('link', { name: /下载 Edge 版/ })).toHaveAttribute('href', '/downloads/nexus-portal-edge-v0.2.0.zip');
    const shortcut = screen.getByRole('region', { name: /收藏到 Nexus · iOS 快捷指令/ });
    expect(within(shortcut).getByText('快捷指令 1.0 · 使用系统自带的「快捷指令」App')).toBeInTheDocument();
    expect(await within(shortcut).findByRole('button', { name: '登录 Nexus' })).toBeInTheDocument();
    // No iCloud link configured: the manual recipe is open, with this server's address in it.
    expect(within(shortcut).getByText(`${location.origin}/api/v2/quick-save`)).toBeInTheDocument();
    expect(calls.some((c) => c.path === '/api/devices/shortcut')).toBe(false);
    // Nothing that does not exist is offered.
    expect(screen.queryByText(/Firefox|Safari 扩展|App Store/)).toBeNull();
  });

  it('signed in: pick the group (not 自托管服务), make the 授权码 — shown once, with copy buttons', async () => {
    signedIn = true;
    const user = open(<DownloadsPage />);
    const shortcut = await screen.findByRole('region', { name: /收藏到 Nexus · iOS 快捷指令/ });
    const select = await within(shortcut).findByRole('combobox', { name: '收藏保存到' });
    await waitFor(() => expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual(['工作', '工作 / 文档', '未分组']));
    await user.selectOptions(select, 'docs');
    await user.click(within(shortcut).getByRole('button', { name: '生成授权码' }));
    expect(await within(shortcut).findByText(`nxd_${'x'.repeat(43)}`)).toBeInTheDocument();
    expect(within(shortcut).getByText(location.origin)).toBeInTheDocument();
    expect(within(shortcut).getByText(/授权码只显示这一次/)).toBeInTheDocument();
    expect(within(shortcut).getByRole('button', { name: '复制授权码' })).toBeInTheDocument();
    expect(calls.find((c) => c.path === '/api/devices/shortcut')).toMatchObject({ method: 'POST', body: { folderId: 'docs' } });
  });

  it('with an iCloud link: one button to add it; without packages: GitHub instead', async () => {
    info = { ...INFO, extension: null, shortcut: { version: '1.0', installUrl: 'https://www.icloud.com/shortcuts/0123456789abcdef0123456789abcdef' } };
    open(<DownloadsPage />);
    expect(await screen.findByRole('link', { name: /添加「收藏到 Nexus」快捷指令/ })).toHaveAttribute('href', 'https://www.icloud.com/shortcuts/0123456789abcdef0123456789abcdef');
    // The two import questions, answered with this server and the authorization; the shortcut's
    // own sample answers are named so nobody keeps them; in the share sheet it is 「收藏至 Nexus」.
    const shortcut = screen.getByRole('region', { name: /收藏到 Nexus · iOS 快捷指令/ });
    expect(within(shortcut).getByText(/添加时会问两个问题/)).toBeInTheDocument();
    expect(within(shortcut).getAllByText(location.origin).length).toBeGreaterThan(0);
    expect(within(shortcut).getByText('https://home.example.com')).toBeInTheDocument();
    expect(within(shortcut).getByText(/在列表里选「收藏至 Nexus」/)).toBeInTheDocument();
    expect(within(shortcut).getByText(/只发送网址，网页标题由 Nexus 自动获取/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /到 GitHub 下载/ })).toHaveAttribute('href', INFO.releasesUrl);
    expect(screen.getByText('最新版本见 GitHub')).toBeInTheDocument();
  });

  it('knows an iPhone and an iPad that asks for the desktop site', () => {
    expect(isAppleMobile('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', 5)).toBe(true);
    expect(isAppleMobile('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 5)).toBe(true);
    expect(isAppleMobile('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 0)).toBe(false);
    expect(isAppleMobile('Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 0)).toBe(false);
  });
});

describe('设置 › iOS 快捷指令', () => {
  const now = new Date().toISOString();
  const devices: DeviceInfo[] = [
    { id: 'd1', name: 'Chrome 扩展', scopes: ['config:read', 'items:read'], createdAt: now, lastUsedAt: now, kind: 'extension' } as DeviceInfo,
    { id: 'd2', name: '收藏到 Nexus · iPhone', scopes: ['items:add'], createdAt: now, lastUsedAt: null, kind: 'shortcut', folderId: 'docs' } as DeviceInfo,
  ];
  const api = () => ({
    list: vi.fn(async () => devices),
    revoke: vi.fn(async () => devices.slice(0, 1)),
    pairing: vi.fn(),
    decide: vi.fn(),
    setFolder: vi.fn(async (_id: string, folderId: string | null) => devices.map((d) => (d.id === 'd2' ? { ...d, folderId } : d))),
    folders: vi.fn(async () => FOLDERS),
  });

  it('listed apart from the extensions, with where it saves; the group can change; revoking says what happens', async () => {
    const a = api();
    const user = open(<DevicesSection api={a as never} />, '/settings/account');
    const group = (await screen.findByRole('heading', { name: 'iOS 快捷指令' })).closest('section')!;
    const ext = screen.getByRole('heading', { name: '浏览器扩展' }).closest('section')!;
    expect(within(ext).getByText('Chrome 扩展')).toBeInTheDocument();
    expect(within(ext).queryByText('收藏到 Nexus · iPhone')).toBeNull();
    expect(within(group).getByText('收藏到 Nexus · iPhone')).toBeInTheDocument();
    expect(await within(group).findByText(/只能添加收藏 · 保存到「工作 \/ 文档」 · 授权于 .+ · 尚未使用/)).toBeInTheDocument();
    await user.selectOptions(within(group).getByRole('combobox', { name: '「收藏到 Nexus · iPhone」保存到的分组' }), 'none');
    await waitFor(() => expect(a.setFolder).toHaveBeenCalledWith('d2', null));
    await user.click(within(group).getByRole('button', { name: '撤销' }));
    const dialog = await screen.findByRole('dialog', { name: '撤销「收藏到 Nexus · iPhone」？' });
    expect(dialog).toHaveTextContent('已经保存的收藏不受影响');
  });

  it('none yet: where to get one', async () => {
    const a = { ...api(), list: vi.fn(async () => devices.slice(0, 1)) };
    open(<DevicesSection api={a as never} />, '/settings/account');
    expect(await screen.findByRole('link', { name: '去下载中心' })).toHaveAttribute('href', '/downloads');
    expect(a.folders).not.toHaveBeenCalled();
  });
});
