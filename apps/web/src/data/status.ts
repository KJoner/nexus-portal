import { LEVEL_LABEL, serviceOrder, summarize, type AppEntry, type ServiceStatus, type StatusLevel, type StatusSummary } from '@nexus/shared';
import { useMemo } from 'react';
import { useConfigStore } from './config-store';
import { useStatusStore } from './status-store';

export interface ServiceView {
  app: AppEntry;
  level: StatusLevel;
  levelLabel: string;
  message: string;
  checkedAt: string | null;
}

/**
 * Results pushed by the Nexus health checker. Until a check has actually run, a service is
 * 未监测 (check off) or 未知 (check on, no result yet) — never reported as healthy.
 */
function viewOf(app: AppEntry, online: boolean, live: Record<string, ServiceStatus>): ServiceView {
  const s = live[app.id];
  if (!app.health.enabled) return { app, level: 'off', levelLabel: LEVEL_LABEL.off, message: '未开启健康检查', checkedAt: null };
  // R1.5: 「Nexus 本身离线」 is 未知 — no alarm, because nothing could be confirmed.
  if (!online) return { app, level: 'unknown', levelLabel: LEVEL_LABEL.unknown, message: '无法连接 Nexus 服务端', checkedAt: s?.checkedAt ?? null };
  if (!s) return { app, level: 'unknown', levelLabel: LEVEL_LABEL.unknown, message: '等待首次检查', checkedAt: null };
  return { app, level: s.level, levelLabel: LEVEL_LABEL[s.level], message: s.message, checkedAt: s.checkedAt };
}

/**
 * v0.5: the 「服务」 list in its own manual order (我的收藏 › 服务): ordered ones by servicePosition,
 * the never-ordered after them by group, then their order in the group — serviceOrder itself, the
 * rule of 我的收藏, so the drawer, 快速打开 and the status popover show what was dragged there.
 * (`config.apps` comes in the favorites' order, so its index stands for the position.)
 */
export function inServiceOrder<T extends Pick<AppEntry, 'id' | 'categoryId' | 'servicePosition'>>(list: readonly T[], categories: readonly { id: string }[]): T[] {
  return serviceOrder(
    list.map((a, k) => ({ a, id: a.id, folderId: a.categoryId, position: k, servicePosition: a.servicePosition ?? null })),
    categories,
  ).map((r) => r.a);
}

/** `services` excludes hidden ones; `all` keeps them for the drawer's 已隐藏 view. */
export function useServices(): { services: ServiceView[]; all: ServiceView[]; summary: StatusSummary } {
  const apps = useConfigStore((s) => s.snapshot.config.apps);
  const categories = useConfigStore((s) => s.snapshot.config.categories);
  const online = useConfigStore((s) => s.online);
  const fallback = useConfigStore((s) => s.fallback);
  const pending = useConfigStore((s) => s.pending.length);
  const live = useStatusStore((s) => s.byId);
  return useMemo(() => {
    const all = inServiceOrder(apps.filter((a) => a.kind === 'service'), categories).map((a) => viewOf(a, online, live));
    const services = all.filter((s) => !s.app.hidden);
    const summary: StatusSummary = online
      ? summarize(services.map((s) => ({ name: s.app.name, level: s.level })))
      : { level: 'unknown', text: 'Nexus 服务端离线', more: fallback ? '显示默认配置' : pending ? `${pending} 项更改待同步` : '' };
    return { services, all, summary };
  }, [apps, categories, online, fallback, pending, live]);
}
