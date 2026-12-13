// @vitest-environment jsdom
/**
 * 阶段 14 长尾分支补强（App 外壳）：针对阶段 13 覆盖率报告中 App.tsx
 * 未覆盖的行为分支——hash 路由解析边界（#/tag 缺 id、非数字 id/笔记 id）、
 * 置顶/归档/标签视图下的搜索、meta+K 聚焦、viewSeg 在非全部视图与
 * 标签无 id 时的打开笔记路径。全部为行为断言。
 */
import './cleanup.js';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type NoteDto, type TagDto } from '../../web/src/api.js';
import { App } from '../../web/src/App.js';

const tag: TagDto = { id: 1, name: '甲标签', color: null, createdAt: 100, updatedAt: 200, noteCount: 2 };
const note: NoteDto = {
  id: 7,
  title: '虚构笔记甲',
  body: '正文甲',
  pinned: false,
  archived: false,
  version: 1,
  createdAt: 1000,
  updatedAt: 2000,
  deletedAt: null,
  tags: [tag],
};

const mockApi = vi.hoisted(() => ({
  health: vi.fn(),
  listNotes: vi.fn(),
  getNote: vi.fn(),
  createNote: vi.fn(),
  updateNote: vi.fn(),
  deleteNote: vi.fn(),
  setNoteTags: vi.fn(),
  listTrash: vi.fn(),
  restoreNote: vi.fn(),
  purgeNote: vi.fn(),
  listTags: vi.fn(),
  createTag: vi.fn(),
  updateTag: vi.fn(),
  deleteTag: vi.fn(),
  search: vi.fn(),
  listAudit: vi.fn(),
  exportData: vi.fn(),
  importPreview: vi.fn(),
  importApply: vi.fn(),
  createBackup: vi.fn(),
  listBackups: vi.fn(),
  restorePreview: vi.fn(),
  restoreApply: vi.fn(),
  prunePreview: vi.fn(),
  pruneApply: vi.fn(),
}));

vi.mock('../../web/src/api.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../web/src/api.js')>();
  return { ...original, api: mockApi };
});

async function flush(): Promise<void> {
  await act(async () => {});
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  window.location.hash = '';
  mockApi.health.mockResolvedValue({ status: 'ok' });
  mockApi.listTags.mockResolvedValue([tag]);
  mockApi.listNotes.mockResolvedValue({ items: [note], nextCursor: null });
  mockApi.listTrash.mockResolvedValue({ items: [], nextCursor: null });
  mockApi.search.mockResolvedValue({ items: [{ ...note, snippet: '正文甲' }], nextCursor: null, mode: 'fts' });
  mockApi.listAudit.mockResolvedValue({ items: [], nextCursor: null });
  mockApi.listBackups.mockResolvedValue([]);
  mockApi.getNote.mockResolvedValue(note);
});

afterEach(() => {
  window.location.hash = '';
});

describe('App hash 路由解析边界（阶段 14）', () => {
  it('#/tag 缺 id：进入标签筛选，列表以 tagId 0 查询（未知标签名为空）', async () => {
    window.location.hash = '#/tag';
    render(<App />);
    await flush();
    expect(screen.getByRole('heading', { name: '标签筛选' })).toBeTruthy();
    await waitFor(() =>
      expect(mockApi.listNotes).toHaveBeenCalledWith(expect.objectContaining({ tagId: 0 })),
    );
  });

  it('#/tag/abc 非数字 id：按无标签处理，不崩溃', async () => {
    window.location.hash = '#/tag/abc';
    render(<App />);
    await flush();
    expect(screen.getByRole('heading', { name: '标签筛选' })).toBeTruthy();
    await waitFor(() =>
      expect(mockApi.listNotes).toHaveBeenCalledWith(expect.objectContaining({ tagId: 0 })),
    );
  });

  it('#/notes/abc 非数字笔记 id：编辑器不打开', async () => {
    window.location.hash = '#/notes/abc';
    render(<App />);
    await flush();
    expect(screen.getByRole('heading', { name: '全部笔记' })).toBeTruthy();
    expect(mockApi.getNote).not.toHaveBeenCalled();
  });

  it('标签无 id 视图中点击笔记：经 viewSeg 的 tag/ 路径导航（URL 形态记录）', async () => {
    window.location.hash = '#/tag';
    render(<App />);
    await flush();
    fireEvent.click(await screen.findByText('虚构笔记甲'));
    await flush();
    expect(window.location.hash).toBe('#/tag//7');
  });

  it('标签视图中点击笔记：编辑器打开（阶段 14 缺陷回归，见 docs/11）', async () => {
    window.location.hash = '#/tag/1';
    render(<App />);
    await flush();
    fireEvent.click(await screen.findByText('虚构笔记甲'));
    await flush();
    expect(window.location.hash).toBe('#/tag/1/7');
    await waitFor(() => expect(mockApi.getNote).toHaveBeenCalledWith(7));
  });
});

describe('App 视图与搜索组合（阶段 14）', () => {
  it('置顶视图中打开笔记：hash 保持 pinned 段', async () => {
    window.location.hash = '#/pinned';
    render(<App />);
    await flush();
    fireEvent.click(await screen.findByText('虚构笔记甲'));
    await flush();
    expect(window.location.hash).toBe('#/pinned/7');
    await waitFor(() => expect(mockApi.getNote).toHaveBeenCalledWith(7));
  });

  it('置顶视图下搜索：标题切为搜索态且走 search 接口', async () => {
    window.location.hash = '#/pinned';
    render(<App />);
    await flush();
    fireEvent.change(screen.getByLabelText('搜索笔记'), { target: { value: '知识' } });
    await waitFor(() => expect(mockApi.search).toHaveBeenCalled());
    expect(await screen.findByRole('heading', { name: '搜索：知识' })).toBeTruthy();
  });

  it('归档视图下搜索：同样进入搜索态', async () => {
    window.location.hash = '#/archived';
    render(<App />);
    await flush();
    fireEvent.change(screen.getByLabelText('搜索笔记'), { target: { value: '归档词' } });
    await waitFor(() => expect(mockApi.search).toHaveBeenCalled());
    expect(await screen.findByRole('heading', { name: '搜索：归档词' })).toBeTruthy();
  });

  it('标签视图下搜索：标签存在时进入搜索态', async () => {
    window.location.hash = '#/tag/1';
    render(<App />);
    await flush();
    fireEvent.change(screen.getByLabelText('搜索笔记'), { target: { value: '标签内' } });
    await waitFor(() => expect(mockApi.search).toHaveBeenCalled());
    expect(await screen.findByRole('heading', { name: '搜索：标签内' })).toBeTruthy();
  });

  it('meta+K（Mac）同样聚焦搜索框', async () => {
    render(<App />);
    await flush();
    const input = screen.getByLabelText('搜索笔记');
    fireEvent.keyDown(window, { key: 'k', metaKey: true });
    expect(document.activeElement).toBe(input);
  });
});
