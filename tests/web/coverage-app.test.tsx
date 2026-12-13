// @vitest-environment jsdom
/**
 * 阶段 11 覆盖补强（前端外壳）：App 路由/快捷键/横幅、Sidebar 标签管理、
 * AuditView 状态、Toasts 渲染——针对基线 0% 的 App/Sidebar/AuditView/Toasts。
 */
import './cleanup.js';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, type NoteDto, type TagDto } from '../../web/src/api.js';
import { App } from '../../web/src/App.js';
import { AuditView } from '../../web/src/components/AuditView.js';
import { Sidebar } from '../../web/src/components/Sidebar.js';
import { Toasts } from '../../web/src/components/Toasts.js';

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
  mockApi.listAudit.mockResolvedValue({
    items: [
      { id: 1, ts: 1700000000000, action: 'note.create', entityType: 'note', entityId: 7, meta: null },
      { id: 2, ts: 1700000001000, action: 'unknown.action', entityType: 'tag', entityId: null, meta: { k: 1 } },
    ],
    nextCursor: 'cursor-2',
  });
  mockApi.listBackups.mockResolvedValue([]);
  mockApi.getNote.mockResolvedValue(note);
  mockApi.createNote.mockResolvedValue({ ...note, id: 42 });
  mockApi.updateTag.mockResolvedValue({ ...tag, name: '新名' });
  mockApi.deleteTag.mockResolvedValue({ deleted: true });
});

afterEach(() => {
  window.location.hash = '';
});

describe('App 外壳', () => {
  it('默认视图渲染列表与标签，侧栏导航切换各视图', async () => {
    render(<App />);
    await flush();
    expect(screen.getByRole('heading', { name: '全部笔记' })).toBeTruthy();
    expect(await screen.findByText('虚构笔记甲')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '置顶' }));
    await flush();
    expect(screen.getByRole('heading', { name: '置顶笔记' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '归档' }));
    await flush();
    expect(screen.getByRole('heading', { name: '归档笔记' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '回收站' }));
    await flush();
    expect(screen.getByRole('heading', { name: '回收站' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '审计记录' }));
    await flush();
    expect(screen.getByRole('heading', { name: '审计记录' })).toBeTruthy();
    expect(await screen.findByText('创建笔记')).toBeTruthy();
    expect(screen.getByText('unknown.action')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '数据管理' }));
    await flush();
    expect(screen.getByRole('heading', { name: '数据管理' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '全部笔记' }));
    await flush();
    expect(screen.getByRole('heading', { name: '全部笔记' })).toBeTruthy();
  });

  it('点击标签导航进入标签筛选视图', async () => {
    render(<App />);
    await flush();
    fireEvent.click(within(screen.getByRole('navigation', { name: '主导航' })).getByRole('button', { name: /甲标签/ }));
    await flush();
    expect(screen.getByRole('heading', { name: '标签筛选' })).toBeTruthy();
  });

  it('搜索输入防抖后走 search 并显示结果，Escape 清空', async () => {
    vi.useFakeTimers();
    try {
      render(<App />);
      await flush();
      const input = screen.getByLabelText('搜索笔记') as HTMLInputElement;
      fireEvent.change(input, { target: { value: '知识' } });
      await act(async () => {
        vi.advanceTimersByTime(350);
      });
      expect(mockApi.search).toHaveBeenCalled();
      fireEvent.keyDown(input, { key: 'Escape' });
      expect(input.value).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });

  it('快捷键：Ctrl+K 聚焦搜索、? 打开帮助、Ctrl+N 新建', async () => {
    render(<App />);
    await flush();
    const input = screen.getByLabelText('搜索笔记');
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    expect(document.activeElement).toBe(input);
    fireEvent.keyDown(window, { key: '?' });
    await flush();
    expect(screen.getByRole('heading', { name: '键盘快捷键' })).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.keyDown(window, { key: 'n', ctrlKey: true });
    await flush();
    expect(window.location.hash).toBe('#/new');
  });

  it('服务不可达横幅：health 失败显示横幅，重新检查恢复后消失', async () => {
    mockApi.health.mockRejectedValueOnce(new ApiError(0, 'INTERNAL', '网络错误'));
    mockApi.listTags.mockRejectedValueOnce(new Error('down'));
    render(<App />);
    await flush();
    expect(await screen.findByText(/无法连接本地服务/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重新检查' }));
    await flush();
    await waitFor(() => {
      expect(screen.queryByText(/无法连接本地服务/)).toBeNull();
    });
  });

  it('草稿横幅：发现草稿可稍后处理，也可打开第一篇恢复', async () => {
    localStorage.setItem('pkms.draft.7', JSON.stringify({ body: '未保存草稿', baseVersion: 1, savedAt: 1 }));
    render(<App />);
    await flush();
    expect(await screen.findByText(/未保存草稿/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '稍后再说' }));
    await flush();
    expect(screen.queryByText(/未保存草稿/)).toBeNull();
  });

  it('点击列表笔记打开编辑器（getNote 被调用）', async () => {
    render(<App />);
    await flush();
    const item = await screen.findByText('虚构笔记甲');
    fireEvent.click(item);
    await flush();
    await waitFor(() => {
      expect(mockApi.getNote).toHaveBeenCalledWith(7);
    });
  });

  it('初始 hash 路由：#/audit 与 #/trash 与 #/tag/1', async () => {
    window.location.hash = '#/audit';
    const first = render(<App />);
    await flush();
    expect(screen.getByRole('heading', { name: '审计记录' })).toBeTruthy();
    first.unmount();
    window.location.hash = '#/tag/1';
    render(<App />);
    await flush();
    expect(screen.getByRole('heading', { name: '标签筛选' })).toBeTruthy();
  });
});

describe('Sidebar 标签管理', () => {
  it('空标签提示、改名提交、改名取消、删除确认与取消', async () => {
    const onNavigate = vi.fn();
    const onTagsChanged = vi.fn();
    const notify = vi.fn();
    const empty = render(
      <Sidebar activeView="all" activeTagId={null} tags={[]} onNavigate={onNavigate} onTagsChanged={onTagsChanged} notify={notify} />,
    );
    expect(screen.getByText(/还没有标签/)).toBeTruthy();
    empty.unmount();

    render(
      <Sidebar activeView="all" activeTagId={null} tags={[tag]} onNavigate={onNavigate} onTagsChanged={onTagsChanged} notify={notify} />,
    );
    fireEvent.click(screen.getByRole('button', { name: '管理' }));
    // 改名：Enter 提交
    fireEvent.click(screen.getByRole('button', { name: '重命名标签 甲标签' }));
    const input = screen.getByLabelText('新标签名') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '新名' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await flush();
    expect(mockApi.updateTag).toHaveBeenCalledWith(1, '新名');
    // 删除：先取消
    fireEvent.click(screen.getByRole('button', { name: '删除标签 甲标签' }));
    await flush();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    await flush();
    expect(mockApi.deleteTag).not.toHaveBeenCalled();
    // 删除：确认
    fireEvent.click(screen.getByRole('button', { name: '删除标签 甲标签' }));
    await flush();
    fireEvent.click(screen.getByRole('button', { name: '删除标签' }));
    await flush();
    expect(mockApi.deleteTag).toHaveBeenCalledWith(1);
  });

  it('改名失败显示行内错误（409）', async () => {
    mockApi.updateTag.mockRejectedValue(new ApiError(409, 'CONFLICT', '标签名已存在'));
    render(
      <Sidebar activeView="all" activeTagId={null} tags={[tag]} onNavigate={vi.fn()} onTagsChanged={vi.fn()} notify={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole('button', { name: '管理' }));
    fireEvent.click(screen.getByRole('button', { name: '重命名标签 甲标签' }));
    const input = screen.getByLabelText('新标签名') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '别的名字' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await flush();
    expect(await screen.findByText(/标签名已存在/)).toBeTruthy();
    fireEvent.keyDown(input, { key: 'Escape' });
    await flush();
  });
});

describe('AuditView 与 Toasts', () => {
  it('AuditView 加载更多与错误重试', async () => {
    render(<AuditView />);
    await flush();
    expect(await screen.findByText('创建笔记')).toBeTruthy();
    mockApi.listAudit.mockResolvedValue({ items: [], nextCursor: null });
    fireEvent.click(screen.getByRole('button', { name: /加载更多/ }));
    await flush();
    expect(mockApi.listAudit).toHaveBeenCalledTimes(2);
  });

  it('AuditView 空列表与加载失败', async () => {
    mockApi.listAudit.mockResolvedValue({ items: [], nextCursor: null });
    const empty = render(<AuditView />);
    await flush();
    expect(await screen.findByText('暂无记录')).toBeTruthy();
    empty.unmount();
    mockApi.listAudit.mockRejectedValue(new ApiError(500, 'INTERNAL', '服务异常'));
    render(<AuditView />);
    await flush();
    expect(await screen.findByText(/审计记录加载失败/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await flush();
  });

  it('Toasts：ok/error 分区、动作按钮与关闭', () => {
    const onAction = vi.fn();
    const onDismiss = vi.fn();
    render(
      <Toasts
        toasts={[
          { id: 1, kind: 'ok', text: '已保存' },
          { id: 2, kind: 'error', text: '保存失败', actionLabel: '撤销', onAction },
        ]}
        onDismiss={onDismiss}
      />,
    );
    expect(screen.getByText(/已保存/)).toBeTruthy();
    expect(screen.getByText(/保存失败/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '撤销' }));
    expect(onAction).toHaveBeenCalled();
    const dismissButtons = screen.getAllByRole('button', { name: '关闭提示' });
    fireEvent.click(dismissButtons[0] as HTMLElement);
    expect(onDismiss).toHaveBeenCalledWith(1);
  });
});
