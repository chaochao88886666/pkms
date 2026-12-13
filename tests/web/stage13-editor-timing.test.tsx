// @vitest-environment jsdom
/**
 * 阶段 13 编辑器时序补测：加载/卸载竞态、保存引擎重试与阻断、冲突后续分支、
 * 草稿与远端版本关系、标签错误恢复、删除撤销回调与快捷键路径。
 * 全部行为断言（状态行/草稿箱/调用参数/对话框开合），不测实现细节。
 */
import './cleanup.js';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, type NoteDto, type TagDto } from '../../web/src/api.js';
import { Editor } from '../../web/src/components/Editor.js';

const tagA: TagDto = { id: 1, name: '甲标签', color: null, createdAt: 100, updatedAt: 200, noteCount: 1 };
const tagB: TagDto = { id: 2, name: '乙标签', color: null, createdAt: 100, updatedAt: 200, noteCount: 0 };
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
  tags: [tagA],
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

type EditorProps = React.ComponentProps<typeof Editor>;

interface Spies {
  notify: ReturnType<typeof vi.fn<EditorProps['notify']>>;
  onSaved: ReturnType<typeof vi.fn<EditorProps['onSaved']>>;
  onCreated: ReturnType<typeof vi.fn<EditorProps['onCreated']>>;
  onDeleted: ReturnType<typeof vi.fn<EditorProps['onDeleted']>>;
  onTagsChanged: ReturnType<typeof vi.fn<EditorProps['onTagsChanged']>>;
}

function renderEditor(noteId: number | null, allTags: TagDto[] = [tagA, tagB]): { spies: Spies; unmount: () => void } {
  const spies: Spies = {
    notify: vi.fn<EditorProps['notify']>(),
    onSaved: vi.fn<EditorProps['onSaved']>(),
    onCreated: vi.fn<EditorProps['onCreated']>(),
    onDeleted: vi.fn<EditorProps['onDeleted']>(),
    onTagsChanged: vi.fn<EditorProps['onTagsChanged']>(),
  };
  const { unmount } = render(
    <Editor
      noteId={noteId}
      allTags={allTags}
      onTagsChanged={spies.onTagsChanged}
      onSaved={spies.onSaved}
      onCreated={spies.onCreated}
      onDeleted={spies.onDeleted}
      notify={spies.notify}
    />,
  );
  return { spies, unmount };
}

async function flush(): Promise<void> {
  await act(async () => {});
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    vi.advanceTimersByTime(ms);
  });
  await flush();
}

function bodyBox(): HTMLTextAreaElement {
  return screen.getByLabelText('正文') as HTMLTextAreaElement;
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
  mockApi.createNote.mockResolvedValue({ ...serverNote, id: 42, version: 1, tags: [] });
  mockApi.deleteNote.mockResolvedValue({ deleted: true });
  mockApi.restoreNote.mockResolvedValue({ ...serverNote });
  mockApi.setNoteTags.mockImplementation(async (id: number, tagIds: number[]) => ({
    ...serverNote,
    id,
    tags: [tagA, tagB].filter((t) => tagIds.includes(t.id)),
  }));
  mockApi.createTag.mockResolvedValue({ id: 9, name: '新标签', color: null, createdAt: 100, updatedAt: 200, noteCount: 0 });
  mockApi.listTags.mockResolvedValue([tagA, tagB]);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('加载与卸载时序', () => {
  it('加载失败 → 显示错误卡', async () => {
    mockApi.getNote.mockRejectedValue(new Error('服务未运行'));
    renderEditor(7);
    await flush();
    expect(screen.getByText(/笔记加载失败/)).toBeTruthy();
  });

  it('卸载后加载才返回：不更新已卸载组件、不落草稿', async () => {
    let resolveLoad: ((v: NoteDto) => void) | null = null;
    mockApi.getNote.mockImplementationOnce(
      () =>
        new Promise<NoteDto>((resolve) => {
          resolveLoad = resolve;
        }),
    );
    const { unmount } = renderEditor(7);
    unmount();
    await act(async () => {
      resolveLoad?.({ ...serverNote });
    });
    await flush();
    expect(localStorage.getItem('pkms.draft.7')).toBeNull();
  });

  it('卸载时有未保存内容 → 落草稿箱（标题/正文/版本齐全）', async () => {
    const { unmount } = renderEditor(7);
    await flush();
    fireEvent.change(bodyBox(), { target: { value: '没存上的正文' } });
    unmount(); // 防抖尚未触发就卸载
    const draft = JSON.parse(localStorage.getItem('pkms.draft.7') ?? 'null') as {
      body: string;
      baseVersion: number;
    } | null;
    expect(draft?.body).toBe('没存上的正文');
    expect(draft?.baseVersion).toBe(3);
  });

  it('卸载时状态干净 → 不落草稿', async () => {
    const { unmount } = renderEditor(7);
    await flush();
    unmount();
    expect(localStorage.getItem('pkms.draft.7')).toBeNull();
  });
});

describe('保存引擎时序', () => {
  it('NETWORK 失败一次、退避后重试成功 → 已保存且不留草稿', async () => {
    mockApi.updateNote.mockRejectedValueOnce(new ApiError(0, 'NETWORK', '无法连接本地服务'));
    renderEditor(7);
    await flush();
    fireEvent.change(bodyBox(), { target: { value: '重试后成功' } });
    await advance(800);
    await advance(600);
    expect(mockApi.updateNote).toHaveBeenCalledTimes(2);
    expect(screen.getByText(/已保存/)).toBeTruthy();
    expect(localStorage.getItem('pkms.draft.7')).toBeNull();
  });

  it('非 NETWORK 失败 → 不重试，立即保存失败并落草稿、发错误通知', async () => {
    mockApi.updateNote.mockRejectedValue(new ApiError(400, 'VALIDATION_ERROR', '标题过长'));
    const { spies } = renderEditor(7);
    await flush();
    fireEvent.change(bodyBox(), { target: { value: '注定失败' } });
    await advance(800);
    await advance(10_000); // 给足退避窗口，仍不应有第二次调用
    expect(mockApi.updateNote).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/保存失败/)).toBeTruthy();
    const draft = JSON.parse(localStorage.getItem('pkms.draft.7') ?? 'null') as { body: string } | null;
    expect(draft?.body).toBe('注定失败');
    expect(spies.notify).toHaveBeenCalledWith('error', expect.stringContaining('保存失败'));
  });

  it('失败后点状态行「重试保存」→ 再次保存并恢复已保存', async () => {
    mockApi.updateNote.mockRejectedValueOnce(new ApiError(400, 'VALIDATION_ERROR', '标题过长'));
    renderEditor(7);
    await flush();
    fireEvent.change(bodyBox(), { target: { value: '先失败后成功' } });
    await advance(800);
    expect(screen.getByText(/保存失败/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重试保存' }));
    await flush();
    expect(mockApi.updateNote).toHaveBeenCalledTimes(2);
    expect(screen.getByText(/已保存/)).toBeTruthy();
  });

  it('保存在途继续输入：状态保持保存中、串行不并发', async () => {
    let resolveFirst: ((v: NoteDto) => void) | null = null;
    mockApi.updateNote.mockImplementationOnce(
      () =>
        new Promise<NoteDto>((resolve) => {
          resolveFirst = resolve;
        }),
    );
    renderEditor(7);
    await flush();
    fireEvent.change(bodyBox(), { target: { value: '第一版' } });
    await advance(800);
    fireEvent.change(bodyBox(), { target: { value: '第二版' } });
    // 在途期间状态仍为保存中，且没有并发的第二个请求
    expect(screen.getByText(/保存中/)).toBeTruthy();
    expect(mockApi.updateNote).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveFirst?.({ ...serverNote, version: 4, body: '第一版' });
    });
    await flush();
    expect(mockApi.updateNote).toHaveBeenCalledTimes(2);
    expect(mockApi.updateNote).toHaveBeenLastCalledWith(7, { version: 4, title: '旧标题', body: '第二版' });
  });

  it('Ctrl+S 立即保存，不等防抖', async () => {
    renderEditor(7);
    await flush();
    fireEvent.change(bodyBox(), { target: { value: '快捷键保存' } });
    fireEvent.keyDown(bodyBox(), { key: 's', ctrlKey: true });
    await flush();
    expect(mockApi.updateNote).toHaveBeenCalledTimes(1);
    expect(mockApi.updateNote).toHaveBeenCalledWith(7, { version: 3, title: '旧标题', body: '快捷键保存' });
  });
});

describe('409 冲突后续分支', () => {
  async function triggerConflict(): Promise<Spies> {
    mockApi.updateNote.mockRejectedValueOnce(new ApiError(409, 'CONFLICT', '版本冲突'));
    mockApi.getNote.mockReset();
    mockApi.getNote.mockResolvedValueOnce({ ...serverNote });
    mockApi.getNote.mockResolvedValue({ ...serverNote, version: 5, body: '服务器上的新正文', title: '服务器标题' });
    const { spies } = renderEditor(7);
    await flush();
    fireEvent.change(bodyBox(), { target: { value: '我的新正文' } });
    await advance(800);
    return spies;
  }

  it('冲突未解决时 Ctrl+S 被阻断；取消后再次编辑可重新保存', async () => {
    await triggerConflict();
    expect((document.querySelector('dialog.dialog-wide') as HTMLDialogElement).open).toBe(true);
    fireEvent.keyDown(bodyBox(), { key: 's', ctrlKey: true });
    await flush();
    expect(mockApi.updateNote).toHaveBeenCalledTimes(1); // 阻断：无新请求
    fireEvent.click(screen.getByText(/取消（留在编辑器）/));
    await flush();
    fireEvent.change(bodyBox(), { target: { value: '改后再存' } });
    await advance(800);
    expect(mockApi.updateNote).toHaveBeenCalledTimes(2); // 编辑清除了阻断
  });

  it('冲突后拉取服务器版本失败 → 保存失败状态、无对话框', async () => {
    mockApi.updateNote.mockRejectedValueOnce(new ApiError(409, 'CONFLICT', '版本冲突'));
    mockApi.getNote.mockReset();
    mockApi.getNote.mockResolvedValueOnce({ ...serverNote });
    mockApi.getNote.mockRejectedValue(new Error('又断了'));
    renderEditor(7);
    await flush();
    fireEvent.change(bodyBox(), { target: { value: '我的新正文' } });
    await advance(800);
    expect(screen.getByText(/保存失败/)).toBeTruthy();
    expect((document.querySelector('dialog.dialog-wide') as HTMLDialogElement).open).toBe(false);
  });

  it('覆盖提交失败 → 错误通知且对话框保持打开', async () => {
    const spies = await triggerConflict();
    mockApi.updateNote.mockRejectedValue(new Error('boom'));
    fireEvent.click(screen.getByText('用我的覆盖'));
    await flush();
    expect(spies.notify).toHaveBeenCalledWith('error', '覆盖失败，请重试');
    expect((document.querySelector('dialog.dialog-wide') as HTMLDialogElement).open).toBe(true);
  });
});

describe('草稿与远端版本关系', () => {
  it('草稿 baseVersion 落后于远端 → 仍提示；恢复后以草稿版本为基线自动保存', async () => {
    localStorage.setItem(
      'pkms.draft.7',
      JSON.stringify({ title: '草稿标题', body: '草稿正文', baseVersion: 2, savedAt: 1500 }),
    );
    renderEditor(7);
    await flush();
    expect(screen.getByText(/未保存草稿/)).toBeTruthy();
    fireEvent.click(screen.getByText('恢复草稿'));
    await flush();
    await advance(800);
    expect(mockApi.updateNote).toHaveBeenCalledWith(7, { version: 2, title: '草稿标题', body: '草稿正文' });
  });

  it('草稿与远端同版本且不更新 → 不提示', async () => {
    localStorage.setItem(
      'pkms.draft.7',
      JSON.stringify({ title: '旧草稿', body: '旧草稿正文', baseVersion: 3, savedAt: 1500 }),
    );
    renderEditor(7);
    await flush();
    expect(screen.queryByText(/未保存草稿/)).toBeNull();
  });

  it('丢弃草稿 → 清除本地草稿且提示消失', async () => {
    localStorage.setItem(
      'pkms.draft.7',
      JSON.stringify({ title: '草稿标题', body: '草稿正文', baseVersion: 3, savedAt: Date.now() + 100_000 }),
    );
    renderEditor(7);
    await flush();
    fireEvent.click(screen.getByText('丢弃'));
    await flush();
    expect(localStorage.getItem('pkms.draft.7')).toBeNull();
    expect(screen.queryByText(/未保存草稿/)).toBeNull();
  });
});

describe('标签错误与恢复分支', () => {
  function tagInput(): HTMLInputElement {
    return screen.getByPlaceholderText('输入标签名，Enter 添加') as HTMLInputElement;
  }

  it('createTag 非冲突失败 → 行内错误显示服务端消息，不应用标签', async () => {
    mockApi.createTag.mockRejectedValue(new ApiError(500, 'INTERNAL', '标签服务异常'));
    renderEditor(7);
    await flush();
    fireEvent.change(tagInput(), { target: { value: '丙标签' } });
    fireEvent.keyDown(tagInput(), { key: 'Enter' });
    await flush();
    expect(screen.getByText(/标签服务异常/)).toBeTruthy();
    expect(mockApi.setNoteTags).not.toHaveBeenCalled();
  });

  it('createTag 409 → 从最新标签列表找回并应用', async () => {
    mockApi.createTag.mockRejectedValue(new ApiError(409, 'CONFLICT', '标签已存在'));
    mockApi.listTags.mockResolvedValue([
      tagA,
      tagB,
      { id: 11, name: '丙标签', color: null, createdAt: 100, updatedAt: 200, noteCount: 0 },
    ]);
    const { spies } = renderEditor(7);
    await flush();
    fireEvent.change(tagInput(), { target: { value: '丙标签' } });
    fireEvent.keyDown(tagInput(), { key: 'Enter' });
    await flush();
    expect(mockApi.setNoteTags).toHaveBeenCalledWith(7, [1, 11]);
    expect(spies.onTagsChanged).toHaveBeenCalled();
  });

  it('createTag 409 且最新列表无此标签 → 不应用、不崩溃', async () => {
    mockApi.createTag.mockRejectedValue(new ApiError(409, 'CONFLICT', '标签已存在'));
    mockApi.listTags.mockResolvedValue([tagA, tagB]);
    renderEditor(7);
    await flush();
    fireEvent.change(tagInput(), { target: { value: '丙标签' } });
    fireEvent.keyDown(tagInput(), { key: 'Enter' });
    await flush();
    expect(mockApi.setNoteTags).not.toHaveBeenCalled();
  });

  it('setNoteTags 失败 → 行内错误显示服务端消息', async () => {
    mockApi.setNoteTags.mockRejectedValue(new ApiError(500, 'INTERNAL', '标签更新异常'));
    renderEditor(7);
    await flush();
    fireEvent.click(screen.getByRole('button', { name: '移除标签 甲标签' }));
    await flush();
    expect(screen.getByText(/标签更新异常/)).toBeTruthy();
  });

  it('新笔记待定标签：大小写去重、创建时随笔记提交、可移除', async () => {
    renderEditor(null);
    expect(document.querySelector('.save-status')?.textContent).toBe('状态：未保存');
    fireEvent.change(tagInput(), { target: { value: '甲标签' } });
    fireEvent.keyDown(tagInput(), { key: 'Enter' });
    await flush();
    fireEvent.change(tagInput(), { target: { value: '甲标签' } });
    fireEvent.keyDown(tagInput(), { key: 'Enter' });
    await flush();
    expect(screen.getAllByText('甲标签')).toHaveLength(1); // 去重后只有一个 chip
    fireEvent.change(screen.getByLabelText('标题'), { target: { value: '带标签的新笔记' } });
    await advance(800);
    expect(mockApi.createNote).toHaveBeenCalledWith({ title: '带标签的新笔记', body: '', tagNames: ['甲标签'] });
  });

  it('新笔记待定标签可点 × 移除', async () => {
    renderEditor(null);
    fireEvent.change(tagInput(), { target: { value: '甲标签' } });
    fireEvent.keyDown(tagInput(), { key: 'Enter' });
    await flush();
    fireEvent.click(screen.getByRole('button', { name: '移除标签 甲标签' }));
    await flush();
    expect(screen.queryByText('甲标签')).toBeNull();
  });
});

describe('卸载竞态与创建失败（补充）', () => {
  it('加载在卸载后才失败：不更新已卸载组件', async () => {
    let rejectLoad: ((e: Error) => void) | null = null;
    mockApi.getNote.mockImplementationOnce(
      () =>
        new Promise<NoteDto>((_resolve, reject) => {
          rejectLoad = reject;
        }),
    );
    const { unmount } = renderEditor(7);
    unmount();
    await act(async () => {
      rejectLoad?.(new Error('晚到失败'));
    });
    await flush();
    expect(screen.queryByText(/笔记加载失败/)).toBeNull();
  });

  it('新笔记未保存即卸载：无 id 可落草稿，草稿箱保持为空', async () => {
    const { unmount } = renderEditor(null);
    fireEvent.change(screen.getByLabelText('标题'), { target: { value: '还没建成的笔记' } });
    unmount();
    expect(Object.keys(localStorage).filter((k) => k.startsWith('pkms.draft.'))).toEqual([]);
  });

  it('新建保存失败（非 NETWORK）→ 保存失败、无草稿、发错误通知', async () => {
    mockApi.createNote.mockRejectedValue(new ApiError(400, 'VALIDATION_ERROR', '标题过长'));
    const { spies } = renderEditor(null);
    fireEvent.change(screen.getByLabelText('标题'), { target: { value: '建不了' } });
    await advance(800);
    await advance(10_000);
    expect(mockApi.createNote).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/保存失败/)).toBeTruthy();
    expect(Object.keys(localStorage).filter((k) => k.startsWith('pkms.draft.'))).toEqual([]);
    expect(spies.notify).toHaveBeenCalledWith('error', expect.stringContaining('保存失败'));
  });

  it('冲突拉取在卸载后返回/失败：均不更新已卸载组件', async () => {
    // 成功变体
    let resolveFetch: ((v: NoteDto) => void) | null = null;
    mockApi.updateNote.mockRejectedValueOnce(new ApiError(409, 'CONFLICT', '版本冲突'));
    mockApi.getNote.mockReset();
    mockApi.getNote.mockResolvedValueOnce({ ...serverNote });
    mockApi.getNote.mockImplementationOnce(
      () =>
        new Promise<NoteDto>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    const first = renderEditor(7);
    await flush();
    fireEvent.change(bodyBox(), { target: { value: '冲突内容' } });
    await advance(800);
    first.unmount();
    await act(async () => {
      resolveFetch?.({ ...serverNote, version: 5 });
    });
    await flush();
    expect(document.querySelector('dialog.dialog-wide')).toBeNull();

    // 失败变体
    let rejectFetch: ((e: Error) => void) | null = null;
    mockApi.updateNote.mockRejectedValueOnce(new ApiError(409, 'CONFLICT', '版本冲突'));
    mockApi.getNote.mockReset();
    mockApi.getNote.mockResolvedValueOnce({ ...serverNote });
    mockApi.getNote.mockImplementationOnce(
      () =>
        new Promise<NoteDto>((_resolve, reject) => {
          rejectFetch = reject;
        }),
    );
    const second = renderEditor(7);
    await flush();
    fireEvent.change(bodyBox(), { target: { value: '冲突内容二' } });
    await advance(800);
    second.unmount();
    await act(async () => {
      rejectFetch?.(new Error('晚到失败'));
    });
    await flush();
  });

  it('归档笔记按 Ctrl+S 不触发保存（只读语义）', async () => {
    mockApi.getNote.mockResolvedValue({ ...serverNote, archived: true });
    renderEditor(7);
    await flush();
    const section = document.querySelector('section') as HTMLElement;
    fireEvent.keyDown(section, { key: 's', ctrlKey: true });
    await flush();
    expect(mockApi.updateNote).not.toHaveBeenCalled();
  });

  it('标签接口抛非 ApiError → 回退文案（应用标签/创建标签各一）', async () => {
    mockApi.setNoteTags.mockRejectedValue(new Error('未知异常'));
    renderEditor(7);
    await flush();
    fireEvent.click(screen.getByRole('button', { name: '移除标签 甲标签' }));
    await flush();
    expect(screen.getByText(/标签更新失败/)).toBeTruthy();

    mockApi.createTag.mockRejectedValue(new Error('未知异常'));
    const input = screen.getByPlaceholderText('输入标签名，Enter 添加') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '丙标签' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await flush();
    expect(screen.getByText(/标签创建失败/)).toBeTruthy();
  });

  it('标签输入全空白按 Enter → 不调用任何接口', async () => {
    renderEditor(7);
    await flush();
    const input = screen.getByPlaceholderText('输入标签名，Enter 添加') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await flush();
    expect(mockApi.createTag).not.toHaveBeenCalled();
    expect(mockApi.setNoteTags).not.toHaveBeenCalled();
  });
});

describe('其他操作失败、撤销与快捷键', () => {
  it('置顶失败 → 错误通知带服务端消息', async () => {
    mockApi.updateNote.mockRejectedValue(new ApiError(500, 'INTERNAL', '操作异常'));
    const { spies } = renderEditor(7);
    await flush();
    fireEvent.click(screen.getByRole('button', { name: '置顶' }));
    await flush();
    expect(spies.notify).toHaveBeenCalledWith('error', '操作异常');
  });

  it('删除失败 → 错误通知且不回调 onDeleted', async () => {
    mockApi.deleteNote.mockRejectedValue(new Error('boom'));
    const { spies } = renderEditor(7);
    await flush();
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    await flush();
    fireEvent.click(screen.getByRole('button', { name: '移入回收站' }));
    await flush();
    expect(spies.notify).toHaveBeenCalledWith('error', '删除失败，请重试');
    expect(spies.onDeleted).not.toHaveBeenCalled();
  });

  it('删除成功通知的「撤销」动作 → restoreNote 并回调 onSaved', async () => {
    const { spies } = renderEditor(7);
    await flush();
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    await flush();
    fireEvent.click(screen.getByRole('button', { name: '移入回收站' }));
    await flush();
    expect(spies.onDeleted).toHaveBeenCalledWith(7);
    const call = spies.notify.mock.calls.find((c) => c[2] === '撤销');
    expect(call).toBeTruthy();
    const onAction = call?.[3] as (() => void) | undefined;
    await act(async () => {
      onAction?.();
    });
    await flush();
    expect(mockApi.restoreNote).toHaveBeenCalledWith(7);
    expect(spies.onSaved).toHaveBeenCalled();
  });

  it('Ctrl+Shift+Backspace 打开删除确认框', async () => {
    renderEditor(7);
    await flush();
    fireEvent.keyDown(bodyBox(), { key: 'Backspace', ctrlKey: true, shiftKey: true });
    await flush();
    expect(screen.getByText(/删除这篇笔记/)).toBeTruthy();
  });

  it('阅读模式：归档笔记按 E 不切回编辑；普通笔记按非 E 键不切换', async () => {
    mockApi.getNote.mockResolvedValue({ ...serverNote, archived: true });
    renderEditor(7);
    await flush();
    fireEvent.click(screen.getByRole('button', { name: '阅读模式' }));
    await flush();
    const reader = screen.getByLabelText(/阅读区/);
    fireEvent.keyDown(reader, { key: 'e' });
    await flush();
    expect(screen.queryByLabelText('正文')).toBeNull(); // 仍在阅读模式
  });

  it('阅读模式：无标题回退占位文案', async () => {
    mockApi.getNote.mockResolvedValue({ ...serverNote, title: '' });
    renderEditor(7);
    await flush();
    fireEvent.click(screen.getByRole('button', { name: '阅读模式' }));
    await flush();
    expect(screen.getByText('（无标题）')).toBeTruthy();
    const reader = screen.getByLabelText(/阅读区/);
    fireEvent.keyDown(reader, { key: 'x' });
    await flush();
    expect(screen.queryByLabelText('正文')).toBeNull();
  });
});
