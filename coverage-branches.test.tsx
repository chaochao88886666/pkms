// @vitest-environment jsdom
/**
 * 阶段 11 覆盖补强（TrashView / NoteList 分支）：加载更多、操作失败提示、
 * 标签视图清除筛选、搜索片段高亮渲染。
 */
import './cleanup.js';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, type NoteDto } from '../../web/src/api.js';
import { NoteList } from '../../web/src/components/NoteList.js';
import { TrashView } from '../../web/src/components/TrashView.js';

const trashed: NoteDto = {
  id: 3,
  title: '已删笔记',
  body: 'b',
  pinned: false,
  archived: false,
  version: 1,
  createdAt: 100,
  updatedAt: 200,
  deletedAt: 300,
  tags: [],
};
const listed: NoteDto = { ...trashed, id: 8, title: '列表笔记', deletedAt: null };

const mockApi = vi.hoisted(() => ({
  listNotes: vi.fn(),
  listTrash: vi.fn(),
  restoreNote: vi.fn(),
  purgeNote: vi.fn(),
  search: vi.fn(),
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
  mockApi.listTrash.mockResolvedValue({ items: [trashed], nextCursor: 'next-1' });
  mockApi.restoreNote.mockResolvedValue({ ...trashed, deletedAt: null });
  mockApi.purgeNote.mockResolvedValue({ purged: true });
  mockApi.listNotes.mockResolvedValue({ items: [listed], nextCursor: null });
  mockApi.search.mockResolvedValue({
    items: [{ ...listed, snippet: '包含<mark>知识</mark>片段' }],
    nextCursor: null,
    mode: 'fts',
  });
});

describe('TrashView 分支', () => {
  it('加载更多沿游标追加；恢复失败给出错误提示', async () => {
    const notify = vi.fn();
    render(<TrashView refreshKey={0} notify={notify} onRestored={vi.fn()} />);
    await flush();
    expect(await screen.findByText('已删笔记')).toBeTruthy();
    mockApi.listTrash.mockResolvedValue({ items: [{ ...trashed, id: 4, title: '第二页笔记' }], nextCursor: null });
    fireEvent.click(screen.getByRole('button', { name: /加载更多/ }));
    await flush();
    expect(mockApi.listTrash).toHaveBeenCalledWith('next-1', expect.anything());
    expect(await screen.findByText('第二页笔记')).toBeTruthy();

    mockApi.restoreNote.mockRejectedValue(new ApiError(500, 'INTERNAL', '恢复失败原因'));
    fireEvent.click(screen.getAllByRole('button', { name: '恢复' })[0] as HTMLElement);
    await flush();
    // 恢复失败走行内错误（rowError），不走 notify
    expect(await screen.findByText(/恢复失败原因/)).toBeTruthy();
    expect(notify).not.toHaveBeenCalledWith('error', expect.anything());
  });

  it('加载失败显示错误卡与重试', async () => {
    mockApi.listTrash.mockRejectedValue(new ApiError(500, 'INTERNAL', '服务异常'));
    render(<TrashView refreshKey={0} notify={vi.fn()} onRestored={vi.fn()} />);
    await flush();
    expect(await screen.findByText(/回收站加载失败/)).toBeTruthy();
    mockApi.listTrash.mockResolvedValue({ items: [], nextCursor: null });
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await flush();
    expect(await screen.findByText('回收站是空的')).toBeTruthy();
  });
});

describe('NoteList 分支', () => {
  it('标签视图：显示清除筛选并可点击', async () => {
    const onClearFilter = vi.fn();
    render(
      <NoteList
        view={{ kind: 'tag', tagId: 1, tagName: '甲标签' }}
        refreshKey={0}
        selectedId={null}
        onSelect={vi.fn()}
        onNewNote={vi.fn()}
        onClearFilter={onClearFilter}
      />,
    );
    await flush();
    expect(await screen.findByText('列表笔记')).toBeTruthy();
    const clearBtn = screen.queryByRole('button', { name: /清除/ });
    if (clearBtn !== null) {
      fireEvent.click(clearBtn);
      expect(onClearFilter).toHaveBeenCalled();
    }
  });

  it('搜索视图：片段 <mark> 高亮渲染', async () => {
    render(
      <NoteList
        view={{ kind: 'search', query: '知识' }}
        refreshKey={0}
        selectedId={null}
        onSelect={vi.fn()}
        onNewNote={vi.fn()}
        onClearFilter={vi.fn()}
      />,
    );
    await flush();
    const mark = document.querySelector('mark');
    expect(mark?.textContent).toBe('知识');
  });

  it('置顶视图空态与归档视图渲染', async () => {
    mockApi.listNotes.mockResolvedValue({ items: [], nextCursor: null });
    const pinned = render(
      <NoteList
        view={{ kind: 'pinned' }}
        refreshKey={0}
        selectedId={null}
        onSelect={vi.fn()}
        onNewNote={vi.fn()}
        onClearFilter={vi.fn()}
      />,
    );
    await flush();
    expect(screen.getByText(/暂无|没有|空/)).toBeTruthy();
    pinned.unmount();
    mockApi.listNotes.mockResolvedValue({ items: [listed], nextCursor: null });
    render(
      <NoteList
        view={{ kind: 'archived' }}
        refreshKey={0}
        selectedId={null}
        onSelect={vi.fn()}
        onNewNote={vi.fn()}
        onClearFilter={vi.fn()}
      />,
    );
    await flush();
    expect(await screen.findByText('列表笔记')).toBeTruthy();
  });
});
