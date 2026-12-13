// @vitest-environment jsdom
import './cleanup.js';
import { beforeEach, describe, expect, it } from 'vitest';
import { clearDraft, listDraftIds, loadDraft, saveDraft } from '../../web/src/drafts.js';

beforeEach(() => {
  localStorage.clear();
});

describe('草稿箱', () => {
  it('保存→按 ID 读取往返一致', () => {
    saveDraft(7, { title: '题', body: '文', baseVersion: 3, savedAt: 123 });
    expect(loadDraft(7)).toEqual({ title: '题', body: '文', baseVersion: 3, savedAt: 123 });
  });

  it('不同 ID 互不干扰；清除只影响目标', () => {
    saveDraft(1, { title: 'a', body: 'a', baseVersion: 1, savedAt: 1 });
    saveDraft(2, { title: 'b', body: 'b', baseVersion: 1, savedAt: 2 });
    clearDraft(1);
    expect(loadDraft(1)).toBeNull();
    expect(loadDraft(2)?.title).toBe('b');
    expect(listDraftIds()).toEqual([2]);
  });

  it('损坏的草稿数据 → null（不抛错）', () => {
    localStorage.setItem('pkms.draft.5', '{broken json');
    expect(loadDraft(5)).toBeNull();
    localStorage.setItem('pkms.draft.6', JSON.stringify({ title: 42 }));
    expect(loadDraft(6)).toBeNull();
  });

  it('listDraftIds 忽略非数字后缀的键', () => {
    saveDraft(3, { title: 'x', body: 'y', baseVersion: 1, savedAt: 1 });
    localStorage.setItem('pkms.draft.new', '{}');
    localStorage.setItem('other.key', '{}');
    expect(listDraftIds()).toEqual([3]);
  });
});
