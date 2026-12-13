// @vitest-environment jsdom
/**
 * 阶段 12 分支补强：DataView 剩余状态分支（阶段 11 覆盖率报告定位）。
 * 覆盖：errText 双分支（ApiError 带码 / 非 ApiError 兜底文案）、备份列表加载
 * 失败、导出成功/失败、文件过大、预览失败、导入/恢复的 CONFLICT 过期分支、
 * 一般错误分支、过期卡片「知道了」回到 idle、预览 titles 为空、applying 态。
 */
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
  ],
};

const fakeApi = {
  exportData: vi.fn(async () => exportDoc),
  importPreview: vi.fn(async () => ({
    token: 'tok-1',
    expiresAt: Date.now() + 600_000,
    summary: { notesTotal: 2, tagsTotal: 1, add: 1, overwrite: 1, skip: 0, tagsAdd: 1, tagsReuse: 0, titles: [] as string[] },
  })),
  importApply: vi.fn(async () => ({ added: 1, overwritten: 1, skipped: 0 })),
  createBackup: vi.fn(async () => ({ name: 'backup-20990101-000000-abcd-v1.db', sizeBytes: 4096, createdAt: 1, sha256: 'x', notes: 2, tags: 1 })),
  listBackups: vi.fn(async () => [{ name: 'backup-20990101-000000-abcd-v1.db', sizeBytes: 4096, createdAt: 1 }]),
  restorePreview: vi.fn(async () => ({
    token: 'tok-r',
    expiresAt: Date.now() + 600_000,
    summary: { backup: { name: 'backup-20990101-000000-abcd-v1.db', notes: 2, tags: 1, schemaVersion: 1 }, current: { notes: 5, tags: 3 } },
  })),
  restoreApply: vi.fn(async () => ({ restoredNotes: 2, restoredTags: 1, safetyBackup: 'pre-restore-x.db' })),
};

vi.mock('../../web/src/api.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../../web/src/api.js')>();
  return { ...orig, api: { ...orig.api, ...fakeApi } };
});

const { DataView } = await import('../../web/src/components/DataView.js');
const { ApiError } = await import('../../web/src/api.js');

function fakeFile(content: string, sizeOverride?: number): File {
  return {
    size: sizeOverride ?? new TextEncoder().encode(content).length,
    text: async () => content,
  } as unknown as File;
}

function renderView(): { notify: ReturnType<typeof vi.fn> } {
  const notify = vi.fn();
  render(<DataView notify={notify} onDataChanged={vi.fn()} />);
  return { notify };
}

async function chooseFile(content: string, sizeOverride?: number): Promise<void> {
  const input = screen.getByLabelText('选择导入文件');
  fireEvent.change(input, { target: { files: [fakeFile(content, sizeOverride)] } });
}

async function toImportPreview(): Promise<void> {
  await chooseFile(JSON.stringify(exportDoc));
  await screen.findByText(/导入预览（尚未写入）/);
}

async function toRestorePreview(): Promise<void> {
  await screen.findByText('backup-20990101-000000-abcd-v1.db');
  fireEvent.click(screen.getByRole('button', { name: '恢复此备份' }));
  await screen.findByText(/恢复预览（尚未执行）/);
}

describe('DataView 错误文案分支（errText）', () => {
  it('备份列表加载失败：ApiError 显示消息+错误码；非 ApiError 显示兜底文案', async () => {
    fakeApi.listBackups.mockRejectedValueOnce(new ApiError(500, 'INTERNAL', '服务器内部错误'));
    renderView();
    expect(await screen.findByText(/服务器内部错误（错误码 INTERNAL）/)).toBeTruthy();
    cleanupMocks();
    fakeApi.listBackups.mockRejectedValueOnce(new Error('network down'));
    renderView();
    expect(await screen.findByText(/备份列表加载失败/)).toBeTruthy();
  });

  it('暂无备份：列表为空时显示「暂无备份」', async () => {
    fakeApi.listBackups.mockResolvedValueOnce([]);
    renderView();
    expect(await screen.findByText('暂无备份')).toBeTruthy();
  });
});

function cleanupMocks(): void {
  vi.clearAllMocks();
  fakeApi.listBackups.mockResolvedValue([{ name: 'backup-20990101-000000-abcd-v1.db', sizeBytes: 4096, createdAt: 1 }]);
}

describe('DataView 导出分支', () => {
  it('导出成功 → 生成下载并通知计数；失败（ApiError）→ 通知带码错误', async () => {
    const createUrl = vi.fn(() => 'blob:fake');
    const revokeUrl = vi.fn();
    Object.assign(URL, { createObjectURL: createUrl, revokeObjectURL: revokeUrl });
    const { notify } = renderView();
    fireEvent.click(screen.getByRole('button', { name: '导出数据' }));
    await waitFor(() => expect(notify).toHaveBeenCalledWith('ok', expect.stringContaining('已导出 2 篇笔记')));
    expect(createUrl).toHaveBeenCalled();
    expect(revokeUrl).toHaveBeenCalledWith('blob:fake');
    fakeApi.exportData.mockRejectedValueOnce(new ApiError(500, 'INTERNAL', '导出炸了'));
    fireEvent.click(screen.getByRole('button', { name: '导出数据' }));
    await waitFor(() => expect(notify).toHaveBeenCalledWith('error', expect.stringContaining('导出炸了（错误码 INTERNAL）')));
  });
});

describe('DataView 导入剩余分支', () => {
  it('文件过大 → 直接报错，不调预览', async () => {
    renderView();
    // 阈值随阶段 16 F-03 决策 C 更新：前端预检上限与服务端同步为 64MB（原 1MB）。
    await chooseFile('{}', 67_108_865);
    expect(await screen.findByText(/文件过大/)).toBeTruthy();
    expect(fakeApi.importPreview).not.toHaveBeenCalled();
  });

  it('预览接口失败：ApiError 带码显示；非 ApiError 显示兜底文案', async () => {
    fakeApi.importPreview.mockRejectedValueOnce(new ApiError(400, 'VALIDATION_ERROR', '文档不合法'));
    renderView();
    await chooseFile(JSON.stringify(exportDoc));
    expect(await screen.findByText(/文档不合法（错误码 VALIDATION_ERROR）/)).toBeTruthy();
    fakeApi.importPreview.mockRejectedValueOnce(new Error('boom'));
    await chooseFile(JSON.stringify(exportDoc));
    expect(await screen.findByText(/导入预览失败/)).toBeTruthy();
  });

  it('预览 titles 为空 → 不渲染「将写入的笔记」清单', async () => {
    renderView();
    await toImportPreview();
    expect(screen.queryByText(/将写入的笔记/)).toBeNull();
  });

  it('导入提交 CONFLICT → 过期卡片；点「知道了」回到 idle', async () => {
    fakeApi.importApply.mockRejectedValueOnce(new ApiError(409, 'CONFLICT', '数据已变化'));
    renderView();
    await toImportPreview();
    fireEvent.click(screen.getByRole('button', { name: '确认导入' }));
    expect(await screen.findByText(/请重新选择文件生成新预览/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '知道了' }));
    await waitFor(() => expect(screen.queryByText(/请重新选择文件生成新预览/)).toBeNull());
  });

  it('导入提交一般错误（非过期类 ApiError / 非 ApiError）→ error 状态文案', async () => {
    fakeApi.importApply.mockRejectedValueOnce(new ApiError(500, 'INTERNAL', '写库失败'));
    renderView();
    await toImportPreview();
    fireEvent.click(screen.getByRole('button', { name: '确认导入' }));
    expect(await screen.findByText(/写库失败（错误码 INTERNAL）/)).toBeTruthy();
    fakeApi.importApply.mockRejectedValueOnce(new Error('boom'));
    await toImportPreview();
    fireEvent.click(screen.getByRole('button', { name: '确认导入' }));
    expect(await screen.findByText(/导入失败，数据库未发生变化/)).toBeTruthy();
  });

  it('导入 applying 态：提交中按钮禁用且预览卡片仍在', async () => {
    let resolveApply: (v: { added: number; overwritten: number; skipped: number }) => void = () => {};
    fakeApi.importApply.mockImplementationOnce(
      () => new Promise((res) => (resolveApply = res)),
    );
    renderView();
    await toImportPreview();
    fireEvent.click(screen.getByRole('button', { name: '确认导入' }));
    const applyingBtn = await screen.findByRole('button', { name: '正在导入…' });
    expect((applyingBtn as HTMLButtonElement).disabled).toBe(true);
    resolveApply({ added: 1, overwritten: 1, skipped: 0 });
    expect(await screen.findByText(/导入完成：新增 1 篇/)).toBeTruthy();
  });
});

describe('DataView 备份/恢复剩余分支', () => {
  it('创建备份失败 → 通知错误（ApiError 带码）', async () => {
    fakeApi.createBackup.mockRejectedValueOnce(new ApiError(500, 'INTERNAL', '磁盘炸了'));
    const { notify } = renderView();
    fireEvent.click(screen.getByRole('button', { name: '创建备份' }));
    await waitFor(() => expect(notify).toHaveBeenCalledWith('error', expect.stringContaining('磁盘炸了（错误码 INTERNAL）')));
  });

  it('恢复预览失败：ApiError 带码；非 ApiError 兜底文案', async () => {
    fakeApi.restorePreview.mockRejectedValueOnce(new ApiError(400, 'VALIDATION_ERROR', '备份损坏'));
    renderView();
    await screen.findByText('backup-20990101-000000-abcd-v1.db');
    fireEvent.click(screen.getByRole('button', { name: '恢复此备份' }));
    expect(await screen.findByText(/备份损坏（错误码 VALIDATION_ERROR）/)).toBeTruthy();
    fakeApi.restorePreview.mockRejectedValueOnce(new Error('boom'));
    fireEvent.click(screen.getByRole('button', { name: '恢复此备份' }));
    expect(await screen.findByText(/恢复预览失败/)).toBeTruthy();
  });

  it('恢复提交 PREVIEW_EXPIRED → 过期卡片；点「知道了」回到 idle', async () => {
    fakeApi.restoreApply.mockRejectedValueOnce(new ApiError(410, 'PREVIEW_EXPIRED', '预览已过期'));
    renderView();
    await toRestorePreview();
    fireEvent.click(screen.getByRole('button', { name: '恢复备份…' }));
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByRole('button', { name: '确认恢复' }));
    expect(await screen.findByText(/请重新发起恢复预览/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '知道了' }));
    await waitFor(() => expect(screen.queryByText(/请重新发起恢复预览/)).toBeNull());
  });

  it('恢复提交 CONFLICT → 过期卡片；一般错误 → 兜底文案', async () => {
    fakeApi.restoreApply.mockRejectedValueOnce(new ApiError(409, 'CONFLICT', '数据已变化'));
    renderView();
    await toRestorePreview();
    fireEvent.click(screen.getByRole('button', { name: '恢复备份…' }));
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByRole('button', { name: '确认恢复' }));
    expect(await screen.findByText(/请重新发起恢复预览/)).toBeTruthy();
    fakeApi.restoreApply.mockRejectedValueOnce(new Error('boom'));
    await toRestorePreview();
    fireEvent.click(screen.getByRole('button', { name: '恢复备份…' }));
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByRole('button', { name: '确认恢复' }));
    expect(await screen.findByText(/恢复失败，当前数据未发生变化/)).toBeTruthy();
  });
});
