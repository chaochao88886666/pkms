// @vitest-environment jsdom
import './cleanup.js';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, type NoteDto } from '../../web/src/api.js';
import { NoteList } from '../../web/src/components/NoteList.js';
import { TrashView } from '../../web/src/components/TrashView.js';

const note = (id: number, title: string): NoteDto => ({
  id,
  title,
  body: '正文',
  pinned: false,
  archived: false,
  version: 1,
  createdAt: 1,
  updatedAt: 2,
  deletedAt: null,
  tags: [],
});

const mockApi = vi.hoisted(() => ({
  listNotes: vi.fn(),
  search: vi.fn(),
  listTrash: vi.fn(),
  restoreNote: vi.fn(),
  purgeNote: vi.fn(),
}));

vi.mock('../../web/src/api.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../web/src/api.js')>();
  return { ...original, api: mockApi };
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe('笔记列表状态', () => {
  it('空列表 → 空态与新建入口', async () => {
    mockApi.listNotes.mockResolvedValue({ items: [], nextCursor: null });
    render(
      <NoteList view={{ kind: 'all' }} refreshKey={0} selectedId={null} onSelect={vi.fn()} onNewNote={vi.fn()} onClearFilter={vi.fn()} />,
    );
    expect(await screen.findByText('还没有笔记')).toBeTruthy();
    expect(screen.getByText('新建笔记')).toBeTruthy();
  });

  it('错误 → 错误卡带错误码，重试后恢复', async () => {
    mockApi.listNotes
      .mockRejectedValueOnce(new ApiError(500, 'INTERNAL', '服务异常'))
      .mockResolvedValue({ items: [note(1, '恢复后的笔记')], nextCursor: null });
    render(
      <NoteList view={{ kind: 'all' }} refreshKey={0} selectedId={null} onSelect={vi.fn()} onNewNote={vi.fn()} onClearFilter={vi.fn()} />,
    );
    expect(await screen.findByText(/列表加载失败/)).toBeTruthy();
    expect(screen.getByText(/错误码 INTERNAL/)).toBeTruthy();
    fireEvent.click(screen.getByText('重试'));
    expect(await screen.findByText('恢复后的笔记')).toBeTruthy();
  });

  it('搜索：查询变化重置游标；加载更多沿用游标追加', async () => {
    mockApi.search
      .mockResolvedValueOnce({ items: [{ ...note(1, '命中一'), snippet: '含<mark>甲</mark>片段' }], nextCursor: 'cur1', mode: 'fts' })
      .mockResolvedValueOnce({ items: [{ ...note(2, '命中二'), snippet: '' }], nextCursor: null, mode: 'fts' })
      .mockResolvedValue({ items: [], nextCursor: null, mode: 'fts' });
    const { rerender } = render(
      <NoteList view={{ kind: 'search', query: '甲' }} refreshKey={0} selectedId={null} onSelect={vi.fn()} onNewNote={vi.fn()} onClearFilter={vi.fn()} />,
    );
    expect(await screen.findByText('命中一')).toBeTruthy();
    expect(mockApi.search).toHaveBeenCalledWith('甲', null, 20);
    expect(document.querySelector('mark')?.textContent).toBe('甲');
    fireEvent.click(screen.getByText('加载更多'));
    expect(await screen.findByText('命中二')).toBeTruthy();
    expect(mockApi.search).toHaveBeenCalledWith('甲', 'cur1', 20);
    // 查询变化 → 游标重置
    rerender(
      <NoteList view={{ kind: 'search', query: '乙' }} refreshKey={0} selectedId={null} onSelect={vi.fn()} onNewNote={vi.fn()} onClearFilter={vi.fn()} />,
    );
    await waitFor(() => expect(mockApi.search).toHaveBeenCalledWith('乙', null, 20));
  });

  it('搜索无结果 → 无结果文案保留查询词', async () => {
    mockApi.search.mockResolvedValue({ items: [], nextCursor: null, mode: 'fts' });
    render(
      <NoteList view={{ kind: 'search', query: '不存在词' }} refreshKey={0} selectedId={null} onSelect={vi.fn()} onNewNote={vi.fn()} onClearFilter={vi.fn()} />,
    );
    expect(await screen.findByText(/没有找到包含「不存在词」的笔记/)).toBeTruthy();
  });
});

describe('回收站', () => {
  const trashed: NoteDto = { ...note(9, '待删笔记'), deletedAt: 3000 };

  beforeEach(() => {
    mockApi.listTrash.mockResolvedValue({ items: [trashed], nextCursor: null });
    mockApi.restoreNote.mockResolvedValue({ ...trashed, deletedAt: null });
    mockApi.purgeNote.mockResolvedValue({ purged: true });
  });

  it('恢复：调用恢复接口并从列表移除', async () => {
    render(<TrashView refreshKey={0} notify={vi.fn()} onRestored={vi.fn()} />);
    expect(await screen.findByText('待删笔记')).toBeTruthy();
    fireEvent.click(screen.getByText('恢复'));
    await waitFor(() => expect(screen.queryByText('待删笔记')).toBeNull());
    expect(mockApi.restoreNote).toHaveBeenCalledWith(9);
  });

  it('彻底删除：先预览确认；取消零副作用，确认才调用接口', async () => {
    render(<TrashView refreshKey={0} notify={vi.fn()} onRestored={vi.fn()} />);
    expect(await screen.findByText('待删笔记')).toBeTruthy();
    const dlg = (): HTMLDialogElement => document.querySelector('dialog') as HTMLDialogElement;
    const rowPurgeBtn = (): HTMLElement =>
      document.querySelector('.btn-danger-outline') as HTMLElement;
    fireEvent.click(rowPurgeBtn());
    // 预览对话框打开，含不可恢复说明；此时尚未调用接口
    expect(dlg().open).toBe(true);
    expect(screen.getByText(/永久删除，不可恢复/)).toBeTruthy();
    expect(mockApi.purgeNote).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('取消'));
    await waitFor(() => expect(dlg().open).toBe(false));
    expect(mockApi.purgeNote).not.toHaveBeenCalled();
    expect(screen.getByText('待删笔记')).toBeTruthy();
    // 再次打开并确认（对话框内的确认按钮带 btn-danger 类）
    fireEvent.click(rowPurgeBtn());
    expect(dlg().open).toBe(true);
    fireEvent.click(document.querySelector('dialog .btn-danger') as HTMLElement);
    await waitFor(() => expect(mockApi.purgeNote).toHaveBeenCalledWith(9));
    await waitFor(() => expect(screen.queryByText('待删笔记')).toBeNull());
  });

  it('回收站为空 → 空态文案', async () => {
    mockApi.listTrash.mockResolvedValue({ items: [], nextCursor: null });
    render(<TrashView refreshKey={0} notify={vi.fn()} onRestored={vi.fn()} />);
    expect(await screen.findByText('回收站是空的')).toBeTruthy();
  });
});
