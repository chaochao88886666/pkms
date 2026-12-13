// @vitest-environment jsdom
/**
 * 阶段 13 前端：备份保留清理两阶段流——预览展示删除/保留清单、取消零副作用、
 * 确认后以令牌提交、409/410 进入过期态并明示未删除。
 */
import './cleanup.js';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const oldBackup = { name: 'backup-20231114-221300-aaaa-v1.db', sizeBytes: 2048, createdAt: 1000 };
const keptBackup = { name: 'backup-20231114-221400-bbbb-v1.db', sizeBytes: 4096, createdAt: 2000 };

const fakeApi = {
  exportData: vi.fn(async () => ({ exportedAt: 1, counts: { notes: 0, tags: 0 } })),
  importPreview: vi.fn(),
  importApply: vi.fn(),
  createBackup: vi.fn(),
  listBackups: vi.fn(async () => [keptBackup, oldBackup]),
  restorePreview: vi.fn(),
  restoreApply: vi.fn(),
  prunePreview: vi.fn(async () => ({
    token: 'prune-tok',
    expiresAt: Date.now() + 600_000,
    plan: { delete: [oldBackup], keep: [keptBackup], freedBytes: 2048, unmanaged: 1 },
  })),
  pruneApply: vi.fn(async () => ({ deleted: [oldBackup.name], freedBytes: 2048 })),
};

vi.mock('../../web/src/api.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../web/src/api.js')>();
  return { ...orig, api: { ...orig.api, ...fakeApi } };
});

const { DataView } = await import('../../web/src/components/DataView.js');
const { ApiError } = await import('../../web/src/api.js');

function renderView(): { notify: ReturnType<typeof vi.fn>; onDataChanged: ReturnType<typeof vi.fn> } {
  const notify = vi.fn();
  const onDataChanged = vi.fn();
  render(<DataView notify={notify} onDataChanged={onDataChanged} />);
  return { notify, onDataChanged };
}

beforeEach(() => {
  vi.clearAllMocks();
  fakeApi.listBackups.mockResolvedValue([keptBackup, oldBackup]);
  fakeApi.prunePreview.mockResolvedValue({
    token: 'prune-tok',
    expiresAt: Date.now() + 600_000,
    plan: { delete: [oldBackup], keep: [keptBackup], freedBytes: 2048, unmanaged: 1 },
  });
  fakeApi.pruneApply.mockResolvedValue({ deleted: [oldBackup.name], freedBytes: 2048 });
});

describe('DataView 备份清理（两阶段）', () => {
  it('预览展示将删除/将保留清单与不受影响的迁移备份数', async () => {
    renderView();
    fireEvent.click(await screen.findByRole('button', { name: '预览清理旧备份' }));
    expect(await screen.findByText(/清理预览（尚未删除）/)).toBeTruthy();
    // 备份名同时出现在备份列表与「将删除」清单两处
    expect(screen.getAllByText(new RegExp(oldBackup.name))).toHaveLength(2);
    expect(screen.getByText(/将保留 1 份备份/)).toBeTruthy();
    expect(screen.getByText(/1 份迁移备份不受此策略影响/)).toBeTruthy();
    expect(fakeApi.pruneApply).not.toHaveBeenCalled();
  });

  it('取消清理：不提交、明示未删除任何备份', async () => {
    renderView();
    fireEvent.click(await screen.findByRole('button', { name: '预览清理旧备份' }));
    await screen.findByText(/清理预览（尚未删除）/);
    fireEvent.click(screen.getByRole('button', { name: '取消清理' }));
    expect(await screen.findByText(/已取消清理，未删除任何备份/)).toBeTruthy();
    expect(fakeApi.pruneApply).not.toHaveBeenCalled();
  });

  it('确认清理：以预览令牌提交，成功后刷新列表并通知', async () => {
    const { notify, onDataChanged } = renderView();
    fireEvent.click(await screen.findByRole('button', { name: '预览清理旧备份' }));
    await screen.findByText(/清理预览（尚未删除）/);
    fireEvent.click(screen.getByRole('button', { name: /确认清理（删除 1 份）/ }));
    await waitFor(() => expect(fakeApi.pruneApply).toHaveBeenCalledWith('prune-tok'));
    expect(await screen.findByText(/已清理 1 份旧备份/)).toBeTruthy();
    expect(notify).toHaveBeenCalledWith('ok', expect.stringContaining('已清理 1 份旧备份'));
    expect(onDataChanged).toHaveBeenCalled();
  });

  it('提交时备份集合已变化（409）→ 过期态，明示未删除并可关闭', async () => {
    fakeApi.pruneApply.mockRejectedValue(new ApiError(409, 'CONFLICT', '内容与预览时不一致，请重新预览确认'));
    renderView();
    fireEvent.click(await screen.findByRole('button', { name: '预览清理旧备份' }));
    await screen.findByText(/清理预览（尚未删除）/);
    fireEvent.click(screen.getByRole('button', { name: /确认清理（删除 1 份）/ }));
    expect(await screen.findByText(/未删除任何备份，请重新预览/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '知道了' }));
    await waitFor(() => expect(screen.queryByText(/未删除任何备份，请重新预览/)).toBeNull());
  });

  it('无超限备份时预览显示无可清理，确认按钮禁用', async () => {
    fakeApi.prunePreview.mockResolvedValue({
      token: 'prune-tok',
      expiresAt: Date.now() + 600_000,
      plan: { delete: [], keep: [keptBackup], freedBytes: 0, unmanaged: 0 },
    });
    renderView();
    fireEvent.click(await screen.findByRole('button', { name: '预览清理旧备份' }));
    expect(await screen.findByText(/没有需要清理的备份/)).toBeTruthy();
    expect((screen.getByRole('button', { name: /确认清理/ }) as HTMLButtonElement).disabled).toBe(true);
  });
});
