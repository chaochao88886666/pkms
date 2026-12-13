// @vitest-environment jsdom
/**
 * 阶段 14 长尾分支补强（NoteList）：针对阶段 13 覆盖率报告中 NoteList.tsx
 * 未覆盖的行为分支——请求竞态序号守卫（列表支路、失败支路、finally 支路）、
 * 非 ApiError 的通用错误文案、出错重试期间已有条目不闪骨架、键盘导航边界、
 * 搜索状态行各臂、置顶/归档空态文案、归档徽标与空 snippet。
 * 全部为行为断言，不测实现细节。
 */
import './cleanup.js';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, type NoteDto } from '../../web/src/api.js';
import { NoteList } from '../../web/src/components/NoteList.js';

const note = (id: number, title: string, extra: Partial<NoteDto> = {}): NoteDto => ({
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
  ...extra,
});

const mockApi = vi.hoisted(() => ({
  listNotes: vi.fn(),
  search: vi.fn(),
}));

vi.mock('../../web/src/api.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../web/src/api.js')>();
  return { ...original, api: mockApi };
});

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const baseProps = {
  refreshKey: 0,
  selectedId: null,
  onSelect: vi.fn(),
  onNewNote: vi.fn(),
  onClearFilter: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('NoteList 竞态守卫（阶段 14）', () => {
  it('旧列表请求晚到：结果被丢弃，只显示新请求数据', async () => {
    const first = deferred<{ items: NoteDto[]; nextCursor: string | null }>();
    const second = deferred<{ items: NoteDto[]; nextCursor: string | null }>();
    mockApi.listNotes.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { rerender } = render(<NoteList {...baseProps} view={{ kind: 'all' }} />);
    // 刷新触发第二个请求；第二个先返回
    rerender(<NoteList {...baseProps} refreshKey={1} view={{ kind: 'all' }} />);
    second.resolve({ items: [note(2, '新数据')], nextCursor: null });
    expect(await screen.findByText('新数据')).toBeTruthy();
    // 旧请求随后才返回，不得覆盖
    first.resolve({ items: [note(1, '旧数据')], nextCursor: null });
    await waitFor(() => expect(screen.queryByText('旧数据')).toBeNull());
    expect(screen.getByText('新数据')).toBeTruthy();
    expect(screen.getByText(/共 1 条/)).toBeTruthy();
  });

  it('旧请求晚到失败：不弹出错误卡，新数据保留', async () => {
    const first = deferred<{ items: NoteDto[]; nextCursor: string | null }>();
    const second = deferred<{ items: NoteDto[]; nextCursor: string | null }>();
    mockApi.listNotes.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { rerender } = render(<NoteList {...baseProps} view={{ kind: 'all' }} />);
    rerender(<NoteList {...baseProps} refreshKey={1} view={{ kind: 'all' }} />);
    second.resolve({ items: [note(2, '刷新后')], nextCursor: null });
    expect(await screen.findByText('刷新后')).toBeTruthy();
    first.reject(new ApiError(500, 'INTERNAL', '旧请求失败'));
    await waitFor(() => expect(screen.queryByText(/列表加载失败/)).toBeNull());
    expect(screen.getByText('刷新后')).toBeTruthy();
  });

  it('非 ApiError 失败 → 通用文案（不带错误码）', async () => {
    mockApi.listNotes.mockRejectedValue(new Error('网络层炸了'));
    render(<NoteList {...baseProps} view={{ kind: 'all' }} />);
    expect(await screen.findByText(/列表加载失败：加载失败，请重试/)).toBeTruthy();
    expect(screen.queryByText(/错误码/)).toBeNull();
  });

  it('加载更多失败后点重试：重试期间不闪骨架、旧条目保留', async () => {
    const pending = deferred<{ items: NoteDto[]; nextCursor: string | null }>();
    mockApi.listNotes
      .mockResolvedValueOnce({ items: [note(1, '已有条目')], nextCursor: 'c1' })
      .mockRejectedValueOnce(new ApiError(500, 'INTERNAL', '翻页失败'))
      .mockReturnValueOnce(pending.promise);
    render(<NoteList {...baseProps} view={{ kind: 'all' }} />);
    expect(await screen.findByText('已有条目')).toBeTruthy();
    fireEvent.click(screen.getByText('加载更多'));
    expect(await screen.findByText(/列表加载失败/)).toBeTruthy();
    // 条目仍在时点「重试」：loading 为真但列表不清空、不显示骨架
    fireEvent.click(screen.getByText('重试'));
    expect(screen.queryByLabelText('正在加载笔记列表')).toBeNull();
    expect(screen.getByText('已有条目')).toBeTruthy();
    pending.resolve({ items: [note(3, '刷新结果')], nextCursor: null });
    expect(await screen.findByText('刷新结果')).toBeTruthy();
  });
});

describe('NoteList 键盘导航边界（阶段 14）', () => {
  it('首/末条目处继续按方向键：焦点不越界；非条目元素上按键不干预', async () => {
    mockApi.listNotes.mockResolvedValue({
      items: [note(1, '第一条'), note(2, '第二条')],
      nextCursor: 'cursor-x',
    });
    render(<NoteList {...baseProps} view={{ kind: 'all' }} />);
    const first = (await screen.findByText('第一条')).closest('button') as HTMLElement;
    const second = screen.getByText('第二条').closest('button') as HTMLElement;
    first.focus();
    fireEvent.keyDown(first, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(second);
    // 末条继续向下：无下一项，焦点停留
    fireEvent.keyDown(second, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(second);
    fireEvent.keyDown(second, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(first);
    // 首条继续向上：焦点停留
    fireEvent.keyDown(first, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(first);
    // 焦点在「加载更多」按钮（非条目）时按方向键：不干预
    const more = screen.getByText('加载更多');
    more.focus();
    fireEvent.keyDown(more, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(more);
    // 非方向键：不干预
    first.focus();
    fireEvent.keyDown(first, { key: 'x' });
    expect(document.activeElement).toBe(first);
  });
});

describe('NoteList 状态行与空态（阶段 14）', () => {
  it('搜索有更多结果：状态行提示「还有更多」；短词模式提示仅匹配标题', async () => {
    mockApi.search.mockResolvedValue({
      items: [{ ...note(1, '命中'), snippet: '片段' }],
      nextCursor: 'c1',
      mode: 'title',
    });
    render(<NoteList {...baseProps} view={{ kind: 'search', query: '短词' }} />);
    expect(await screen.findByText('命中')).toBeTruthy();
    expect(screen.getByText(/找到 1 条结果（还有更多）/)).toBeTruthy();
    expect(screen.getByText(/短词仅匹配标题/)).toBeTruthy();
  });

  it('搜索失败：状态行为空、错误卡出现', async () => {
    mockApi.search.mockRejectedValue(new ApiError(500, 'INTERNAL', '服务异常'));
    render(<NoteList {...baseProps} view={{ kind: 'search', query: '甲' }} />);
    expect(await screen.findByText(/列表加载失败/)).toBeTruthy();
    const status = document.querySelector('[role="status"]');
    expect(status?.textContent).toBe('');
  });

  it('置顶视图为空 → 「没有置顶笔记」；归档视图为空 → 「没有归档笔记」', async () => {
    mockApi.listNotes.mockResolvedValue({ items: [], nextCursor: null });
    const onClearFilter = vi.fn();
    const pinned = render(
      <NoteList {...baseProps} view={{ kind: 'pinned' }} onClearFilter={onClearFilter} />,
    );
    expect(await screen.findByText('没有置顶笔记')).toBeTruthy();
    fireEvent.click(screen.getByText('清除筛选'));
    expect(onClearFilter).toHaveBeenCalled();
    pinned.unmount();
    render(<NoteList {...baseProps} view={{ kind: 'archived' }} />);
    expect(await screen.findByText('没有归档笔记')).toBeTruthy();
  });

  it('归档条目显示「归档」徽标；空 snippet 的搜索命中不渲染片段', async () => {
    mockApi.listNotes.mockResolvedValue({
      items: [note(5, '已归档笔记', { archived: true })],
      nextCursor: null,
    });
    const first = render(<NoteList {...baseProps} view={{ kind: 'archived' }} />);
    expect(await screen.findByText('已归档笔记')).toBeTruthy();
    expect(screen.getByText('归档')).toBeTruthy();
    first.unmount();
    mockApi.search.mockResolvedValue({
      items: [{ ...note(6, '无片段命中'), snippet: '' }],
      nextCursor: null,
      mode: 'fts',
    });
    render(<NoteList {...baseProps} view={{ kind: 'search', query: '片段' }} />);
    expect(await screen.findByText('无片段命中')).toBeTruthy();
    expect(document.querySelector('.snippet')).toBeNull();
  });
});
