import { describe, expect, it } from 'vitest';
import { fallbackTitle, firstUrl, readQuickSave } from './quick-save';

/** v0.5 收藏到 Nexus: what the share sheet gives, read the forgiving way. */
describe('readQuickSave', () => {
  it('Safari: the page and its title', () => {
    expect(readQuickSave({ url: 'https://example.org/a?b=1#c', title: '标题' })).toEqual({ url: 'https://example.org/a?b=1#c', title: '标题' });
  });
  it('Chrome / Edge: only the address — a title that is the address or its host is no title', () => {
    expect(readQuickSave({ input: 'https://example.org/a', title: 'https://example.org/a' })).toEqual({ url: 'https://example.org/a', title: null });
    expect(readQuickSave({ input: 'https://www.example.org/', title: 'example.org' })).toEqual({ url: 'https://www.example.org/', title: null });
    expect(readQuickSave({ input: 'https://www.example.org/a/b', title: 'example.org/a/b' })).toEqual({ url: 'https://www.example.org/a/b', title: null });
    expect(readQuickSave({ url: ['https://example.org/1', 'https://example.org/2'] })).toEqual({ url: 'https://example.org/1', title: null });
  });
  it('an app shares a sentence: the address without the punctuation after it, the words around it as the title', () => {
    expect(readQuickSave({ text: '推荐一篇：如何写测试 https://blog.example.org/p/1。' })).toEqual({ url: 'https://blog.example.org/p/1', title: '推荐一篇：如何写测试' });
    expect(readQuickSave({ input: 'Read this (https://en.wikipedia.org/wiki/Foo_(bar)).' })?.url).toBe('https://en.wikipedia.org/wiki/Foo_(bar)');
    expect(readQuickSave({ input: '链接https://example.org/x，看看' })?.url).toBe('https://example.org/x');
  });
  it('nothing to save: no http(s) address, or only an unsafe one', () => {
    expect(readQuickSave({ input: '没有链接' })).toBeNull();
    expect(readQuickSave({ url: 'javascript:alert(1)' })).toBeNull();
    expect(readQuickSave({ url: 'ftp://example.org/file' })).toBeNull();
    expect(readQuickSave({ url: 'https://user:pass@example.org/' })).toBeNull();
    expect(readQuickSave({ url: 42, title: {} })).toBeNull();
    expect(firstUrl('')).toBeNull();
  });
  it('a long title is cut to 200 characters; the fallback is the host without www', () => {
    expect([...readQuickSave({ url: 'https://example.org/', title: '字'.repeat(300) })!.title!]).toHaveLength(200);
    expect(fallbackTitle('https://www.example.org/x')).toBe('example.org');
  });
});
