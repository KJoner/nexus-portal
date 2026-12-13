import { describe, expect, it } from 'vitest';
import { planBookmarkTree } from './bookmarks';
import { planRestore, restoreSummary, type CollectionFile, type RestoreBasis } from './collection';
import { newUserConfig } from './defaults';
import { groupCount, groupLimitOf, GROUP_LIMITS, treeProblems, UNFILED } from './groups';
import { groupQuotaError } from './ops';
import { ConfigSchema, CONFIG_LIMITS, type Category } from './schema';

/**
 * v0.6 分组上限按账号：规划器（书签导入、备份恢复）按账号上限新建分组，多出的文件夹并入最近的上级分组；
 * 「未分组」不计数；账号上限不能超过 500 的上限；配置文档最多 500 个分组加「未分组」。
 */
const unfiled: Category = { id: UNFILED, label: '未分组', locked: true };
const groups = (n: number): Category[] => [unfiled, ...Array.from({ length: n }, (_, i) => ({ id: `g${i}`, label: `组${i}`, locked: false, parentId: null }))];
const ids = () => {
  let i = 0;
  return () => `new${i++}`;
};
const chrome = (count: number) => Array.from({ length: count }, (_, i) => ['书签栏', `文件夹 ${i}`]);

describe('v0.6 分组上限', () => {
  it('计数不含「未分组」；账号上限不超过 500；没有账号上限 = 500', () => {
    expect(GROUP_LIMITS.total).toBe(500);
    expect(CONFIG_LIMITS.categories).toBe(GROUP_LIMITS.total + 1);
    expect(groupCount(groups(3))).toBe(3);
    expect(groupLimitOf(100)).toBe(100);
    expect(groupLimitOf(9999)).toBe(500);
    expect(groupLimitOf(null)).toBe(500);
    expect(groupLimitOf(undefined)).toBe(500);
    expect(treeProblems(groups(500))).toEqual([]);
    expect(treeProblems(groups(501))).toContain('分组超过 500 个');
    expect(groupQuotaError(100, 100)).toMatchObject({ code: 'quota_exceeded', message: '最多 100 个分组；先删除不用的分组', quota: { kind: 'categories', limit: 100, used: 100 } });
  });

  it('配置文档：500 个分组加「未分组」可以保存，再多一个不行', () => {
    const c = newUserConfig();
    expect(ConfigSchema.safeParse({ ...c, categories: groups(500) }).success).toBe(true);
    expect(ConfigSchema.safeParse({ ...c, categories: groups(501) }).success).toBe(false);
  });

  it('书签导入：60 个文件夹在上限 100 下全部建成；上限 50 下多出的计入 overLimit，书签进书签栏', () => {
    const wide = planBookmarkTree(groups(9), chrome(60), null, ids(), 100);
    expect(wide).toMatchObject({ overLimit: 0, limit: 100 });
    expect(wide.created).toHaveLength(61);

    const tight = planBookmarkTree(groups(9), chrome(60), null, ids(), 50);
    expect(tight.limit).toBe(50);
    expect(tight.created).toHaveLength(41);
    expect(tight.overLimit).toBe(20);
    expect(groupCount(tight.categories)).toBe(50);
    const bar = tight.groupOf.get('书签栏')!;
    // A folder that was not created maps to its nearest planned ancestor (书签栏), never to nothing.
    expect([...tight.groupOf.entries()].filter(([k, v]) => k.startsWith('书签栏') && v === bar)).toHaveLength(21);
  });

  it('书签导入：不给账号上限（本机收藏、管理员）按 500 算；已经超过上限的账号不新建，也不报错', () => {
    expect(planBookmarkTree(groups(0), chrome(120), null, ids())).toMatchObject({ overLimit: 0, limit: 500 });
    const over = planBookmarkTree(groups(60), chrome(5), null, ids(), 50);
    expect(over.created).toHaveLength(0);
    expect(over.overLimit).toBe(6);
    expect(over.groupOf.get('书签栏')).toBe(UNFILED);
  });

  it('备份恢复：按 basis.groupLimit 新建分组，摘要里带上限', () => {
    const file: CollectionFile = { format: 'nexus-collection', version: 3, folders: Array.from({ length: 30 }, (_, i) => ({ id: `f${i}`, label: `备份${i}`, parentId: null })), pins: [], items: [] } as unknown as CollectionFile;
    const basis = (groupLimit?: number): RestoreBasis => ({ admin: false, categories: groups(5), live: [], takenIds: new Set(), pins: [], pinnableIds: new Set(), groupLimit });
    const limited = planRestore(file, basis(20), 'skip');
    expect(limited.createdFolders).toHaveLength(15);
    expect(limited.foldersOverLimit).toBe(15);
    expect(restoreSummary(limited).folders).toMatchObject({ overLimit: 15, limit: 20 });
    const open = planRestore(file, basis(), 'skip');
    expect(open.createdFolders).toHaveLength(30);
    expect(restoreSummary(open).folders).toMatchObject({ overLimit: 0, limit: 500 });
  });
});
