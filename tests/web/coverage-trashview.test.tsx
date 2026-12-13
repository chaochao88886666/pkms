// @vitest-environment jsdom
/**
 * 阶段 12 分支补强：TrashView 剩余分支（阶段 11/12 覆盖率报告定位）：
 * 加载失败的非 ApiError 兜底文案、竞态下过期响应被丢弃（成功/失败两路）、
 * 恢复/彻底删除失败的行内错误双分支、deletedAt 为 null 的「未知」显示。
 */
import './cleanup.js';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const mockApi = {
  listTrash: vi.fn(),
  restoreNote: vi.fn(),
  purgeNote: vi.fn(),
};

vi.mock('../../web/src/api.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../web/src/api.js')>();
  return { ...orig, api: { ...orig.api, ...mockApi } };
});

const { TrashView } = await import('../../web/src/components/TrashView.js');
const { ApiError } = await import('../../web/src/api.js');

const note = (id: number, title: string, deletedAt: number | null) => ({
  id, title, body: '', pinned: false, archived: false, version: 1,
  createdAt: 0, updatedAt: 0, deletedAt, tags: [],
});

function renderTrash(refreshKey = 0): { notify: ReturnType<typeof vi.fn>; rerenderKey: (k: number) => void } {
  const notify = vi.fn();
  const ui = (k: number) => <TrashView refreshKey={k} notify={notify} onRestored={vi.fn()} />;
  const { rerender } = render(ui(refreshKey));
  return { notify, rerenderKey: (k: number) => rerender(ui(k)) };
}

describe('TrashView 剩余分支', () => {
  it('加载失败（非 ApiError）→ 兜底文案；点重试后成功加载', async () => {
    mockApi.listTrash.mockRejectedValueOnce(new Error('network'));
    mockApi.listTrash.mockResolvedValueOnce({ items: [note(1, '虚构甲', 1000)], nextCursor: null });
    renderTrash();
    expect(await screen.findByText(/回收站加载失败：加载失败，请重试/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(await screen.findByText('虚构甲')).toBeTruthy();
  });

  it('竞态：先发的请求后到（成功）→ 过期响应被丢弃，只显示最新结果', async () => {
    let resolveFirst: (v: unknown) => void = () => {};
    mockApi.listTrash.mockImplementationOnce(() => new Promise((res) => (resolveFirst = res as (v: unknown) => void)));
    mockApi.listTrash.mockResolvedValueOnce({ items: [note(2, '新结果', 2000)], nextCursor: null });
    const { rerenderKey } = renderTrash(0);
    rerenderKey(1);
    expect(await screen.findByText('新结果')).toBeTruthy();
    resolveFirst({ items: [note(1, '过期结果', 1000)], nextCursor: null });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText('过期结果')).toBeNull();
    expect(screen.getByText('新结果')).toBeTruthy();
  });

  it('竞态：先发的请求后到（失败）→ 过期错误被丢弃，不显示错误卡', async () => {
    let rejectFirst: (e: unknown) => void = () => {};
    mockApi.listTrash.mockImplementationOnce(() => new Promise((_, rej) => (rejectFirst = rej)));
    mockApi.listTrash.mockResolvedValueOnce({ items: [note(2, '新结果', 2000)], nextCursor: null });
    const { rerenderKey } = renderTrash(0);
    rerenderKey(1);
    expect(await screen.findByText('新结果')).toBeTruthy();
    rejectFirst(new ApiError(500, 'INTERNAL', '过期错误'));
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText(/回收站加载失败/)).toBeNull();
  });

  it('恢复失败：ApiError 显示其消息，非 ApiError 显示兜底文案', async () => {
    mockApi.listTrash.mockResolvedValue({ items: [note(1, '虚构甲', 1000), note(2, '虚构乙', 1000)], nextCursor: null });
    mockApi.restoreNote.mockRejectedValueOnce(new ApiError(404, 'NOT_FOUND', '笔记不存在'));
    renderTrash();
    await screen.findByText('虚构甲');
    const restoreBtns = screen.getAllByRole('button', { name: '恢复' });
    fireEvent.click(restoreBtns[0] as HTMLElement);
    expect(await screen.findByText(/笔记不存在/)).toBeTruthy();
    mockApi.restoreNote.mockRejectedValueOnce(new Error('boom'));
    fireEvent.click(restoreBtns[1] as HTMLElement);
    expect(await screen.findByText(/⚠ 恢复失败/)).toBeTruthy();
  });

  it('彻底删除失败：ApiError 显示消息并关闭对话框；非 ApiError 显示兜底文案', async () => {
    mockApi.listTrash.mockResolvedValue({ items: [note(1, '虚构甲', 1000), note(2, '虚构乙', 1000)], nextCursor: null });
    mockApi.purgeNote.mockRejectedValueOnce(new ApiError(409, 'CONFLICT', '状态已变化'));
    renderTrash();
    await screen.findByText('虚构甲');
    const purgeBtns = screen.getAllByRole('button', { name: '彻底删除' });
    fireEvent.click(purgeBtns[0] as HTMLElement);
    const dlg = await screen.findByRole('dialog');
    fireEvent.click(within(dlg).getByRole('button', { name: '彻底删除' }));
    expect(await screen.findByText(/状态已变化/)).toBeTruthy();
    mockApi.purgeNote.mockRejectedValueOnce(new Error('boom'));
    fireEvent.click(purgeBtns[1] as HTMLElement);
    const dlg2 = await screen.findByRole('dialog');
    fireEvent.click(within(dlg2).getByRole('button', { name: '彻底删除' }));
    expect(await screen.findByText(/⚠ 彻底删除失败/)).toBeTruthy();
  });

  it('deletedAt 为 null → 删除时间显示「未知」', async () => {
    mockApi.listTrash.mockResolvedValue({ items: [note(1, '虚构甲', null)], nextCursor: null });
    renderTrash();
    expect(await screen.findByText(/删除于 未知/)).toBeTruthy();
  });

  it('加载更多：有 nextCursor 时追加下一页', async () => {
    mockApi.listTrash
      .mockResolvedValueOnce({ items: [note(1, '第一页', 1000)], nextCursor: 'cur-2' })
      .mockResolvedValueOnce({ items: [note(2, '第二页', 1000)], nextCursor: null });
    renderTrash();
    expect(await screen.findByText('第一页')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /加载更多/ }));
    expect(await screen.findByText('第二页')).toBeTruthy();
    await waitFor(() => expect(mockApi.listTrash).toHaveBeenCalledTimes(2));
  });
});
