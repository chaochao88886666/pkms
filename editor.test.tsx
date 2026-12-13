// @vitest-environment jsdom
import './cleanup.js';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, type NoteDto } from '../../web/src/api.js';
import { Editor } from '../../web/src/components/Editor.js';

const serverNote: NoteDto = {
  id: 7,
  title: '旧标题',
  body: '旧正文',
  pinned: false,
  archived: false,
  version: 3,
  createdAt: 1000,
  updatedAt: 2000,
  deletedAt: null,
  tags: [],
};

const mockApi = vi.hoisted(() => ({
  getNote: vi.fn(),
  createNote: vi.fn(),
  updateNote: vi.fn(),
  deleteNote: vi.fn(),
  restoreNote: vi.fn(),
  setNoteTags: vi.fn(),
  createTag: vi.fn(),
  listTags: vi.fn(),
}));

vi.mock('../../web/src/api.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../web/src/api.js')>();
  return { ...original, api: mockApi };
});

function renderEditor(noteId: number | null): void {
  render(
    <Editor
      noteId={noteId}
      allTags={[]}
      onTagsChanged={vi.fn()}
      onSaved={vi.fn()}
      onCreated={vi.fn()}
      onDeleted={vi.fn()}
      notify={vi.fn()}
    />,
  );
}

async function flush(): Promise<void> {
  await act(async () => {});
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  vi.clearAllMocks();
  mockApi.getNote.mockResolvedValue({ ...serverNote });
  mockApi.updateNote.mockImplementation(async (id: number, patch: { version: number; title?: string; body?: string }) => ({
    ...serverNote,
    id,
    version: patch.version + 1,
    title: patch.title ?? serverNote.title,
    body: patch.body ?? serverNote.body,
  }));
  mockApi.createNote.mockResolvedValue({ ...serverNote, id: 42, version: 1 });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('编辑器自动保存', () => {
  it('输入后防抖 800ms 自动保存，状态行回到已保存', async () => {
    renderEditor(7);
    await flush();
    const body = screen.getByLabelText('正文') as HTMLTextAreaElement;
    fireEvent.change(body, { target: { value: '新正文' } });
    expect(screen.getByText(/未保存更改/)).toBeTruthy();
    await act(async () => {
      vi.advanceTimersByTime(800);
    });
    await flush();
    expect(mockApi.updateNote).toHaveBeenCalledWith(7, { version: 3, title: '旧标题', body: '新正文' });
    expect(screen.getByText(/已保存/)).toBeTruthy();
  });

  it('新建：首次输入触发创建，onCreated 收到新 id', async () => {
    const onCreated = vi.fn();
    render(
      <Editor
        noteId={null}
        allTags={[]}
        onTagsChanged={vi.fn()}
        onSaved={vi.fn()}
        onCreated={onCreated}
        onDeleted={vi.fn()}
        notify={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText('标题'), { target: { value: '新笔记' } });
    await act(async () => {
      vi.advanceTimersByTime(800);
    });
    await flush();
    expect(mockApi.createNote).toHaveBeenCalledWith({ title: '新笔记', body: '', tagNames: [] });
    expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ id: 42 }));
  });

  it('竞态：保存在途继续输入 → 串行补存最新内容，旧响应不覆盖', async () => {
    let resolveFirst: ((v: NoteDto) => void) | null = null;
    mockApi.updateNote.mockImplementationOnce(
      () =>
        new Promise<NoteDto>((resolve) => {
          resolveFirst = resolve;
        }),
    );
    renderEditor(7);
    await flush();
    const body = screen.getByLabelText('正文') as HTMLTextAreaElement;
    fireEvent.change(body, { target: { value: '第一版' } });
    await act(async () => {
      vi.advanceTimersByTime(800);
    });
    // 第一笔在途时继续输入
    fireEvent.change(body, { target: { value: '第二版' } });
    await act(async () => {
      vi.advanceTimersByTime(5000);
    });
    // 串行队列：第二笔尚未发出
    expect(mockApi.updateNote).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveFirst?.({ ...serverNote, version: 4, body: '第一版' });
    });
    await flush();
    // 第一笔完成后立即补存最新内容
    expect(mockApi.updateNote).toHaveBeenCalledTimes(2);
    expect(mockApi.updateNote).toHaveBeenLastCalledWith(7, { version: 4, title: '旧标题', body: '第二版' });
    await flush();
    expect(screen.getByText(/已保存/)).toBeTruthy();
    expect((screen.getByLabelText('正文') as HTMLTextAreaElement).value).toBe('第二版');
  });

  it('网络失败：重试 2 次后状态行显示保存失败且草稿入草稿箱', async () => {
    mockApi.updateNote.mockRejectedValue(new ApiError(0, 'NETWORK', '无法连接本地服务'));
    renderEditor(7);
    await flush();
    fireEvent.change(screen.getByLabelText('正文'), { target: { value: '离线编辑' } });
    await act(async () => {
      vi.advanceTimersByTime(800);
    });
    await flush();
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    await flush();
    await act(async () => {
      vi.advanceTimersByTime(1800);
    });
    await flush();
    expect(mockApi.updateNote).toHaveBeenCalledTimes(3); // 首发 + 2 次重试
    expect(screen.getByText(/保存失败/)).toBeTruthy();
    const draft = JSON.parse(localStorage.getItem('pkms.draft.7') ?? 'null') as { body: string } | null;
    expect(draft?.body).toBe('离线编辑');
  });
});

describe('409 冲突对话框', () => {
  async function triggerConflict(): Promise<void> {
    mockApi.updateNote.mockRejectedValueOnce(new ApiError(409, 'CONFLICT', '版本冲突'));
    // 挂载加载返回 v3；冲突后拉取服务器版本返回 v5
    mockApi.getNote.mockReset();
    mockApi.getNote.mockResolvedValueOnce({ ...serverNote });
    mockApi.getNote.mockResolvedValue({ ...serverNote, version: 5, body: '服务器上的新正文', title: '服务器标题' });
    renderEditor(7);
    await flush();
    fireEvent.change(screen.getByLabelText('正文'), { target: { value: '我的新正文' } });
    await act(async () => {
      vi.advanceTimersByTime(800);
    });
    await flush();
  }

  it('冲突时弹出三方对照，本地内容保留', async () => {
    await triggerConflict();
    expect(screen.getByText(/保存冲突/)).toBeTruthy();
    // 对话框确实处于打开状态（元素常驻 DOM，需查 open 而非仅查文本存在）
    expect((document.querySelector('dialog.dialog-wide') as HTMLDialogElement).open).toBe(true);
    // 「我的新正文」同时出现在编辑区与对话框我的版本窗格（两处各一份）
    expect(screen.getAllByText('我的新正文').length).toBe(2);
    expect(screen.getByText('服务器上的新正文')).toBeTruthy();
    expect((screen.getByLabelText('正文') as HTMLTextAreaElement).value).toBe('我的新正文');
  });

  it('用我的覆盖：以服务器 version 重提，成功后关闭', async () => {
    await triggerConflict();
    mockApi.updateNote.mockResolvedValue({ ...serverNote, version: 6, body: '我的新正文' });
    fireEvent.click(screen.getByText('用我的覆盖'));
    await flush();
    expect(mockApi.updateNote).toHaveBeenLastCalledWith(7, {
      version: 5,
      title: '旧标题',
      body: '我的新正文',
    });
    expect((document.querySelector('dialog.dialog-wide') as HTMLDialogElement).open).toBe(false);
  });

  it('载入服务器版本：本地版本进草稿箱，编辑器显示服务器内容', async () => {
    await triggerConflict();
    fireEvent.click(screen.getByText('载入服务器版本'));
    await flush();
    expect((screen.getByLabelText('正文') as HTMLTextAreaElement).value).toBe('服务器上的新正文');
    const draft = JSON.parse(localStorage.getItem('pkms.draft.7') ?? 'null') as { body: string } | null;
    expect(draft?.body).toBe('我的新正文');
  });

  it('取消：不提交任何请求，留在编辑器', async () => {
    await triggerConflict();
    const callsBefore = mockApi.updateNote.mock.calls.length;
    fireEvent.click(screen.getByText(/取消（留在编辑器）/));
    await flush();
    expect(mockApi.updateNote.mock.calls.length).toBe(callsBefore);
    expect((screen.getByLabelText('正文') as HTMLTextAreaElement).value).toBe('我的新正文');
  });
});

describe('草稿恢复', () => {
  it('按笔记 ID 发现草稿并可恢复（不依赖列表）', async () => {
    localStorage.setItem(
      'pkms.draft.7',
      JSON.stringify({ title: '草稿标题', body: '草稿正文', baseVersion: 3, savedAt: Date.now() + 100000 }),
    );
    renderEditor(7);
    await flush();
    expect(screen.getByText(/未保存草稿/)).toBeTruthy();
    fireEvent.click(screen.getByText('恢复草稿'));
    await flush();
    expect((screen.getByLabelText('正文') as HTMLTextAreaElement).value).toBe('草稿正文');
    expect((screen.getByLabelText('标题') as HTMLInputElement).value).toBe('草稿标题');
  });
});
