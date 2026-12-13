// @vitest-environment jsdom
/**
 * 阶段 11 覆盖补强（Editor 分支）：置顶/归档切换、阅读模式、标签 chip
 * 添加（已有/新建）/移除/退格删末个、删除确认与取消、归档横幅。
 */
import './cleanup.js';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type NoteDto, type TagDto } from '../../web/src/api.js';
import { Editor } from '../../web/src/components/Editor.js';

const tagA: TagDto = { id: 1, name: '甲标签', color: null, createdAt: 100, updatedAt: 200, noteCount: 1 };
const tagB: TagDto = { id: 2, name: '乙标签', color: null, createdAt: 100, updatedAt: 200, noteCount: 0 };
const serverNote: NoteDto = {
  id: 7,
  title: '标题甲',
  body: '正文甲',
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

async function flush(): Promise<void> {
  await act(async () => {});
}

function renderEditor(note: NoteDto = serverNote): void {
  render(
    <Editor
      noteId={note.id}
      allTags={[tagA, tagB]}
      onTagsChanged={vi.fn()}
      onSaved={vi.fn()}
      onCreated={vi.fn()}
      onDeleted={vi.fn()}
      notify={vi.fn()}
    />,
  );
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  vi.clearAllMocks();
  mockApi.getNote.mockResolvedValue({ ...serverNote });
  mockApi.updateNote.mockImplementation(async (id: number, patch: Record<string, unknown>) => ({
    ...serverNote,
    id,
    version: (patch['version'] as number) + 1,
    pinned: (patch['pinned'] as boolean | undefined) ?? serverNote.pinned,
    archived: (patch['archived'] as boolean | undefined) ?? serverNote.archived,
  }));
  mockApi.setNoteTags.mockImplementation(async (id: number, tagIds: number[]) => ({
    ...serverNote,
    id,
    tags: [tagA, tagB].filter((t) => tagIds.includes(t.id)),
  }));
  mockApi.createTag.mockResolvedValue({ id: 9, name: '新标签', color: null, createdAt: 100, updatedAt: 200, noteCount: 0 });
  mockApi.deleteNote.mockResolvedValue({ deleted: true });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('Editor 工具栏与模式分支', () => {
  it('置顶切换与归档切换调用 updateNote 对应字段', async () => {
    renderEditor();
    await flush();
    fireEvent.click(screen.getByRole('button', { name: '置顶' }));
    await flush();
    expect(mockApi.updateNote).toHaveBeenCalledWith(7, expect.objectContaining({ pinned: true }));
    fireEvent.click(screen.getByRole('button', { name: '归档' }));
    await flush();
    expect(mockApi.updateNote).toHaveBeenCalledWith(7, expect.objectContaining({ archived: true }));
  });

  it('阅读模式切换与 E 键回到编辑', async () => {
    renderEditor();
    await flush();
    fireEvent.click(screen.getByRole('button', { name: '阅读模式' }));
    await flush();
    const reader = screen.getByLabelText(/阅读区/);
    fireEvent.keyDown(reader, { key: 'e' });
    await flush();
    expect(screen.getByLabelText('正文')).toBeTruthy();
  });

  it('已归档笔记显示归档横幅，取消归档调用 updateNote', async () => {
    mockApi.getNote.mockResolvedValue({ ...serverNote, archived: true });
    renderEditor();
    await flush();
    expect(screen.getByText(/已归档，正文只读/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '取消归档' }));
    await flush();
    expect(mockApi.updateNote).toHaveBeenCalledWith(7, expect.objectContaining({ archived: false }));
  });

  it('删除：取消零调用，确认调用 deleteNote', async () => {
    renderEditor();
    await flush();
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    await flush();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    await flush();
    expect(mockApi.deleteNote).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '删除' }));
    await flush();
    fireEvent.click(screen.getByRole('button', { name: '移入回收站' }));
    await flush();
    expect(mockApi.deleteNote).toHaveBeenCalledWith(7);
  });
});

describe('Editor 标签 chip 分支', () => {
  it('输入已有标签名 Enter → setNoteTags 追加；移除 chip → setNoteTags 减少', async () => {
    renderEditor();
    await flush();
    const input = screen.getByPlaceholderText('输入标签名，Enter 添加') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '乙标签' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await flush();
    expect(mockApi.setNoteTags).toHaveBeenCalledWith(7, [1, 2]);
    fireEvent.click(screen.getByRole('button', { name: '移除标签 甲标签' }));
    await flush();
    expect(mockApi.setNoteTags).toHaveBeenCalledWith(7, [2]);
  });

  it('输入新标签名 Enter → createTag 后 setNoteTags', async () => {
    renderEditor();
    await flush();
    const input = screen.getByPlaceholderText('输入标签名，Enter 添加') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '新标签' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await flush();
    expect(mockApi.createTag).toHaveBeenCalledWith('新标签');
    expect(mockApi.setNoteTags).toHaveBeenCalledWith(7, [1, 9]);
  });

  it('标签输入为空时退格 → 删除末个标签并回填名字', async () => {
    renderEditor();
    await flush();
    const input = screen.getByPlaceholderText('输入标签名，Enter 添加') as HTMLInputElement;
    fireEvent.keyDown(input, { key: 'Backspace' });
    await flush();
    expect(mockApi.setNoteTags).toHaveBeenCalledWith(7, []);
    expect(input.value).toBe('甲标签');
  });

  it('重复添加已存在的标签 → 不调用接口（去重分支）', async () => {
    renderEditor();
    await flush();
    const input = screen.getByPlaceholderText('输入标签名，Enter 添加') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '甲标签' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await flush();
    expect(mockApi.setNoteTags).not.toHaveBeenCalled();
    expect(mockApi.createTag).not.toHaveBeenCalled();
  });
});
