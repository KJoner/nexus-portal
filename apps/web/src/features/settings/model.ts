import { pinnedSites, UNFILED, type Config, type Op, type SettingsSection } from '@nexus/shared';
import { Bookmark, DatabaseBackup, EyeOff, Palette, Search, UserRound, type LucideIcon } from 'lucide-react';
import { toast } from '../../components/toast-store';
import { dispatch } from '../../data/config-store';
import { desktopFirstRow } from '../home/desktop/geometry';
import type { WallpaperEntry } from '../home/Wallpaper';

export type PageId = 'appearance' | 'display' | 'home' | 'favorites' | 'search' | 'account' | 'data' | 'privacy';
export type GroupId = 'look' | 'search' | 'favorites' | 'account' | 'data' | 'privacy';

/**
 * 设置的六组（UI v2 · v12.0.3，spec 01 §3）：首页与外观 / 搜索 / 我的收藏 / 账号与同步 / 数据与备份 /
 * 隐私与展示。「我的收藏」取代原来的「网站与服务」：首页的「我的收藏」打开的就是这一页（同一个组件、
 * 同一份数据、同一个编辑器）。「首页与外观」一组三页用页内分页切换；每页的地址不变，旧链接照常打开。
 */
export const GROUPS: { id: GroupId; label: string; icon: LucideIcon; pages: PageId[]; manage?: true }[] = [
  { id: 'look', label: '首页与外观', icon: Palette, pages: ['appearance', 'display', 'home'] },
  { id: 'search', label: '搜索', icon: Search, pages: ['search'] },
  { id: 'favorites', label: '我的收藏', icon: Bookmark, pages: ['favorites'] },
  // v0.5: who is signed in and where data goes is one task; backups another (01-UX-PLAN §7).
  { id: 'account', label: '账号与同步', icon: UserRound, pages: ['account'] },
  { id: 'data', label: '数据与备份', icon: DatabaseBackup, pages: ['data'] },
  { id: 'privacy', label: '隐私与展示', icon: EyeOff, pages: ['privacy'] },
];

/** Every page: its title, its name inside its group (a tab, and the phone's title bar), and its group. */
export const PAGES: { id: PageId; label: string; group: GroupId }[] = [
  { id: 'appearance', label: '壁纸与主题', group: 'look' },
  { id: 'display', label: '首页显示', group: 'look' },
  { id: 'home', label: '快捷方式', group: 'look' },
  { id: 'search', label: '搜索', group: 'search' },
  { id: 'account', label: '账号与同步', group: 'account' },
  { id: 'data', label: '数据与备份', group: 'data' },
  { id: 'privacy', label: '隐私与展示', group: 'privacy' },
  { id: 'favorites', label: '我的收藏', group: 'favorites' },
];

export const pageOf = (id: PageId) => PAGES.find((p) => p.id === id)!;
export const groupOf = (id: PageId) => GROUPS.find((g) => g.pages.includes(id))!;
/** Where a page is, as a person reads it: 「首页与外观 › 快捷方式」, or just 「搜索」. */
export const whereIs = (id: PageId) => {
  const g = groupOf(id);
  return g.pages.length > 1 ? `${g.label} › ${pageOf(id).label}` : g.label;
};

export const isPage = (p: string | undefined): p is PageId => PAGES.some((x) => x.id === p);

/** Settings search (R2 · 设置搜索): label + keywords → page. */
export const INDEX: { page: PageId; label: string; kw: string }[] = [
  // 旧的页面名（v0.5 之前的菜单）仍能搜到新位置（A08）
  ['appearance', '壁纸与主题', '外观与个性化 外观 个性化 首页与外观'],
  ['display', '首页显示', '首页显示与布局 显示与布局 布局 首页与外观'],
  ['home', '快捷方式', '首页与快捷方式 首页 快捷方式 首页与外观'],
  ['appearance', '壁纸', '更换 上传 焦点 背景 图片 图库 每日 unsplash 网址'],
  ['appearance', '自动切换壁纸', '轮换 每天 每小时 每次打开 收藏 不喜欢 锁定'],
  ['display', '首页显示预设', '极简 日常 自定义'],
  ['display', '顶部导航与设置按钮', '导航 标志 logo 状态 设置 隐藏 悬停'],
  ['display', '时钟、搜索框与快捷方式', '隐藏 名称 标签'],
  ['display', '布局微调', '宽度 位置 时钟大小'],
  ['appearance', '背景遮罩与亮度', '遮罩 亮度 模糊'],
  ['appearance', '主题', '深色 浅色 跟随系统'],
  ['appearance', '时间与日期', '24 小时 12 秒 日期 时钟'],
  ['appearance', '图标尺寸', '小 中 大'],
  ['appearance', '动画强度', '减少动态效果 动画 动效'],
  ['home', '首页快捷方式', '固定 排序 移除 dock'],
  ['home', '布局偏好', 'dock 数量 手机行数 标签 名称'],
  ['home', '已隐藏的应用', '恢复 隐藏'],
  // UI v2: 旧名称（收藏库、网站与服务、应用目录、分类）仍能搜到「我的收藏」（spec copy.json legacyAliases）
  ['favorites', '我的收藏', '收藏库 网站与服务 网站 收藏 书签 应用 服务'],
  ['favorites', '添加收藏', '添加网站 新增 新增应用 名称 网址 图标 添加'],
  ['favorites', '应用商店', '应用目录 目录 常用网站 推荐'],
  ['favorites', '管理分组', '分类管理 分类 分组 子分组 重命名 未分组 未分类'],
  ['favorites', '服务选项与服务状态', '健康检查 监测 状态 内网 外网 局域网 lan 内外网地址 自托管'],
  ['favorites', '导入书签', '导入 导出 书签 html 回收站'],
  ['search', '默认搜索引擎', 'google bing duckduckgo'],
  ['search', '自定义引擎', '%s 前缀'],
  ['search', '搜索历史', '历史 清除 最近'],
  ['search', 'Linkwarden 收藏搜索', '书签 收藏'],
  ['account', '账号同步', '设备 同步 离线 冲突 数据、同步与安全'],
  ['account', '本地收藏与登录同步', '本地 仅保存在此浏览器 登录 同步 合并 切换 账号空间'],
  ['account', '账号与登录', '账户 账号 退出 登录 退出全部设备 统一账号 账号中心 绑定 认领 密码'],
  ['account', '账号与邀请', '管理员 用户 邀请码 注册 停用'],
  ['account', '浏览器扩展', 'chrome edge 扩展 新标签页 设备 授权 连接 撤销 下载中心 下载 安装'],
  ['account', 'iOS 快捷指令', 'iphone ipad ios 快捷指令 收藏到 nexus 分享 授权码 撤销 下载中心 下载 安装'],
  ['data', '收藏备份', '导出 导入 备份 恢复 书签 json nexus-collection'],
  ['data', '外观与首页配置', 'json 配置 导入 导出 nexus-config'],
  ['data', '本地存储', '本地收藏 删除 存储空间 清除'],
  ['data', '重置设置', '恢复默认 重置'],
  ['privacy', '投屏隐私', '访客模式 访客 投屏 借给 隐私与展示 隐私'],
  ['privacy', '记录最近使用', '最近使用 最近 隐私'],
  ['privacy', '网站图标从哪里加载', '图标 缓存 服务端缓存图标 第三方 隐私'],
].map(([page, label, kw]) => ({ page: page as PageId, label: label!, kw: kw! }));

export function searchIndex(q: string) {
  const s = q.trim().toLowerCase();
  return s ? INDEX.filter((x) => (x.label + ' ' + x.kw).toLowerCase().includes(s)) : [];
}

const MOTION = { full: '完整', reduced: '减弱', off: '关闭' } as const;
const ROTATION = { off: '固定壁纸', open: '每次打开换一张', hourly: '每小时换一张', daily: '每天换一张', interval: '定时切换', potd: '每日一图' } as const;
const PRESET = { daily: '日常模式', minimal: '极简模式', custom: '自定义显示' } as const;

export function summaries(c: Config, wp: WallpaperEntry, sync: string, data = '导出、导入与重置'): Record<PageId, string> {
  const pr = c.settings.privacy;
  const engine = c.engines.find((e) => e.id === c.settings.search.defaultEngine);
  const pins = pinnedSites(c).length;
  // This window's first row: it fills the row, so it follows the panel width and the icon size.
  const first = desktopFirstRow(c.settings, window.innerWidth);
  const groups = c.categories.filter((k) => k.id !== UNFILED).length;
  return {
    appearance: `${c.settings.look.rotation.mode === 'potd' ? '' : `${wp.name} · `}${ROTATION[c.settings.look.rotation.mode]} · 动画${MOTION[c.settings.look.motion]}`,
    display: `${PRESET[c.settings.ui.preset]} · 搜索面板 ${c.settings.ui.desktop.searchWidth}px`,
    home: `首页 ${pins} 个快捷方式（桌面首排 ${Math.min(pins, first)} 个）· 手机 ${c.settings.home.mobileRows} 行`,
    favorites: `${groups} 个分组 · ${pins} 个固定到首页`,
    search: `默认 ${engine?.name ?? '—'} · ${c.engines.length} 个引擎 · 历史${c.settings.search.history ? '开启' : '关闭'}`,
    account: sync,
    data,
    privacy: `投屏隐私${pr.guest ? '已开启' : '关闭'} · ${pr.recordRecent ? '记录最近使用' : '不记录最近使用'}`,
  };
}

/** A group's line on the overview: its pages' summaries, the most telling part of each. */
export function groupSummary(g: GroupId, sum: Record<PageId, string>): string {
  if (g === 'look') return `${sum.appearance} · ${sum.home}`;
  return sum[g];
}

export interface Attention {
  key: string;
  title: string;
  sub: string;
  action: string;
  dot: string;
  appId: string;
}

/** Only things that can be fixed from settings (R2 · 概览 · 需要注意). */
export function attention(c: Config): Attention[] {
  const out: Attention[] = [];
  for (const a of c.apps.filter((x) => x.kind === 'service' && !x.hidden)) {
    if (!a.health.enabled) out.push({ key: `${a.id}:health`, title: `${a.name} 没有开启健康检查`, sub: '首页会显示为「未监测」，无法提示故障', action: '去开启', dot: 'rgb(var(--nx-ink-rgb)/0.5)', appId: a.id });
    if (!a.lanUrl) out.push({ key: `${a.id}:lan`, title: `${a.name} 没有内网地址`, sub: '在家中访问时会绕道外网；填写后可选择默认打开内网', action: '编辑', dot: '#e3a35b', appId: a.id });
  }
  return out;
}

/**
 * Writes immediately (R2 · 即时保存). Structural changes pass a message and get an undo toast;
 * plain toggles stay silent and rely on the top bar's save status.
 */
export function apply(ops: Op | Op[], msg?: string, undoable = true): boolean {
  const r = dispatch(ops);
  if (!r.ok) {
    // A limit reached is a warning (the form stays open with its draft), not a failure.
    toast({ msg: r.error.message, tone: r.error.quota ? 'warn' : 'error' });
    return false;
  }
  if (msg && r.changed) toast(undoable ? { msg, tone: 'undo', undo: r.undo } : { msg, tone: 'ok' });
  return true;
}

export const patch = <S extends SettingsSection>(section: S, value: Partial<Config['settings'][S]>, msg?: string) => apply({ type: 'settings.patch', section, patch: value as Record<string, unknown> }, msg);
