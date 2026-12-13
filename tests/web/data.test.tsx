// @vitest-environment jsdom
import './cleanup.js';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const exportDoc = {
  format: 'pkms-export',
  version: 1,
  exportedAt: 1,
  counts: { notes: 2, tags: 1 },
  checksum: 'a'.repeat(64),
  tags: [{ id: 1, name: '甲', color: null, createdAt: 0, updatedAt: 0 }],
  notes: [
    { id: 1, title: '虚构甲', body: 'x', pinned: false, archived: false, version: 1, createdAt: 0, updatedAt: 0, deletedAt: null, tagIds: [1] },
    { id: 2, title: '虚构乙', body: 'y', pinned: false, archived: false, version: 1, createdAt: 0, updatedAt: 0, deletedAt: null, tagIds: [] },
  ],
};

const fakeApi = {
  exportData: vi.fn(async () => exportDoc),
  importPreview: vi.fn(async () => ({
    token: 'tok-1',
    expiresAt: Date.now() + 600_000,
    summary: { notesTotal: 2, tagsTotal: 1, add: 1, overwrite: 1, skip: 0, tagsAdd: 1, tagsReuse: 0, titles: ['虚构甲'] },
  })),
  importApply: vi.fn(async () => ({ added: 1, overwritten: 1, skipped: 0 })),
  createBackup: vi.fn(async () => ({ name: 'backup-20990101-000000-abcd-v1.db', sizeBytes: 4096, createdAt: 1, sha256: 'x', notes: 2, tags: 1 })),
  listBackups: vi.fn(async () => [{ name: 'backup-20990101-000000-abcd-v1.db', sizeBytes: 4096, createdAt: 1 }]),
  restorePreview: vi.fn(async () => ({
    token: 'tok-r',
    expiresAt: Date.now() + 600_000,
    summary: { backup: { name: 'backup-20990101-000000-abcd-v1.db', notes: 2, tags: 1, schemaVersion: 1 }, current: { notes: 5, tags: 3 } },
  })),
  restoreApply: vi.fn(async () => ({ restoredNotes: 2, restoredTags: 1, safetyBackup: 'pre-restore-20990101-000000-eeff-v1.db' })),
};

vi.mock('../../web/src/api.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../web/src/api.js')>();
  return { ...orig, api: { ...orig.api, ...fakeApi } };
});

const { DataView } = await import('../../web/src/components/DataView.js');
const { ApiError } = await import('../../web/src/api.js');

function fakeFile(content: string): File {
  return {
    size: new TextEncoder().encode(content).length,
    text: async () => content,
  } as unknown as File;
}

function renderView(): { notify: ReturnType<typeof vi.fn>; onDataChanged: ReturnType<typeof vi.fn> } {
  const notify = vi.fn();
  const onDataChanged = vi.fn();
  render(<DataView notify={notify} onDataChanged={onDataChanged} />);
  return { notify, onDataChanged };
}

async function chooseFile(content: string): Promise<void> {
  const input = screen.getByLabelText('选择导入文件');
  fireEvent.change(input, { target: { files: [fakeFile(content)] } });
}

describe('DataView 导入流程', () => {
  it('选文件 → 预览摘要 → 取消：不提交且明示数据未变化', async () => {
    renderView();
    await chooseFile(JSON.stringify(exportDoc));
    expect(await screen.findByText(/将新增 1 篇、覆盖 1 篇/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '取消导入' }));
    expect(await screen.findByText(/已取消导入，数据未发生变化/)).toBeTruthy();
    expect(fakeApi.importApply).not.toHaveBeenCalled();
  });

  it('确认导入 → 以令牌+文档提交并显示结果', async () => {
    const { onDataChanged } = renderView();
    await chooseFile(JSON.stringify(exportDoc));
    await screen.findByText(/导入预览（尚未写入）/);
    fireEvent.click(screen.getByRole('button', { name: '确认导入' }));
    await waitFor(() => expect(fakeApi.importApply).toHaveBeenCalledWith('tok-1', exportDoc));
    expect(await screen.findByText(/导入完成：新增 1 篇、覆盖 1 篇/)).toBeTruthy();
    expect(onDataChanged).toHaveBeenCalled();
  });

  it('提交遇 410 → 显示过期状态与恢复路径', async () => {
    fakeApi.importApply.mockRejectedValueOnce(new ApiError(410, 'PREVIEW_EXPIRED', '预览已过期或令牌无效，请重新预览'));
    renderView();
    await chooseFile(JSON.stringify(exportDoc));
    await screen.findByText(/导入预览（尚未写入）/);
    fireEvent.click(screen.getByRole('button', { name: '确认导入' }));
    expect(await screen.findByText(/请重新选择文件生成新预览/)).toBeTruthy();
  });

  it('非 JSON 文件 → 报错且不调预览接口', async () => {
    renderView();
    await chooseFile('not json at all');
    expect(await screen.findByText(/文件不是有效的 JSON/)).toBeTruthy();
    expect(fakeApi.importPreview).not.toHaveBeenCalled();
  });
});

describe('DataView 备份与恢复流程', () => {
  it('创建备份 → 调接口并刷新列表', async () => {
    const { notify } = renderView();
    expect(await screen.findByText('backup-20990101-000000-abcd-v1.db')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '创建备份' }));
    await waitFor(() => expect(fakeApi.createBackup).toHaveBeenCalled());
    expect(notify).toHaveBeenCalledWith('ok', expect.stringContaining('备份已创建'));
  });

  it('恢复：预览 → 二次确认 → 提交；确认框取消则不提交', async () => {
    renderView();
    await screen.findByText('backup-20990101-000000-abcd-v1.db');
    fireEvent.click(screen.getByRole('button', { name: '恢复此备份' }));
    expect(await screen.findByText(/恢复预览（尚未执行）/)).toBeTruthy();
    expect(screen.getByText(/当前数据：5 篇笔记/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '恢复备份…' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('确认恢复备份');
    // 先取消一次
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(fakeApi.restoreApply).not.toHaveBeenCalled();
    // 再次打开并确认
    fireEvent.click(screen.getByRole('button', { name: '恢复备份…' }));
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByRole('button', { name: '确认恢复' }));
    await waitFor(() => expect(fakeApi.restoreApply).toHaveBeenCalledWith('tok-r', 'backup-20990101-000000-abcd-v1.db'));
    expect(await screen.findByText(/如需反悔可再从它恢复/)).toBeTruthy();
  });

  it('恢复预览页点「取消恢复」→ 不提交且明示未变化', async () => {
    renderView();
    await screen.findByText('backup-20990101-000000-abcd-v1.db');
    fireEvent.click(screen.getByRole('button', { name: '恢复此备份' }));
    await screen.findByText(/恢复预览（尚未执行）/);
    fireEvent.click(screen.getByRole('button', { name: '取消恢复' }));
    expect(await screen.findByText(/已取消恢复，数据未发生变化/)).toBeTruthy();
    expect(fakeApi.restoreApply).not.toHaveBeenCalled();
  });
});
