// @vitest-environment jsdom
/**
 * 阶段 14 长尾分支补强（Sidebar）：针对阶段 13 覆盖率报告中 Sidebar.tsx
 * 未覆盖的行为分支——改名空名/原名空转（不调接口）、改名失败文案分级
 * （非 CONFLICT 的 ApiError 显示原文、非 ApiError 显示通用文案）、
 * 删除当前筛选中的标签后自动回到全部、标签无计数时不渲染计数。
 */
import './cleanup.js';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, type TagDto } from '../../web/src/api.js';
import { Sidebar } from '../../web/src/components/Sidebar.js';

const tag: TagDto = { id: 1, name: '甲标签', color: null, createdAt: 100, updatedAt: 200, noteCount: 2 };

const mockApi = vi.hoisted(() => ({
  updateTag: vi.fn(),
  deleteTag: vi.fn(),
  createTag: vi.fn(),
}));

vi.mock('../../web/src/api.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../web/src/api.js')>();
  return { ...original, api: mockApi };
});

async function flush(): Promise<void> {
  await act(async () => {});
}

function renderSidebar(extra: Partial<React.ComponentProps<typeof Sidebar>> = {}) {
  const props = {
    activeView: 'all',
    activeTagId: null,
    tags: [tag],
    onNavigate: vi.fn(),
    onTagsChanged: vi.fn(),
    notify: vi.fn(),
    ...extra,
  } as React.ComponentProps<typeof Sidebar>;
  return { props, ...render(<Sidebar {...props} />) };
}

async function startRename(): Promise<HTMLInputElement> {
  // 管理模式可能已开启（改名空转后不退出管理模式），此时无「管理」按钮可点
  const manage = screen.queryByRole('button', { name: '管理' });
  if (manage !== null) fireEvent.click(manage);
  fireEvent.click(screen.getByRole('button', { name: '重命名标签 甲标签' }));
  return screen.getByLabelText('新标签名') as HTMLInputElement;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockApi.updateTag.mockResolvedValue({ ...tag, name: '新名' });
  mockApi.deleteTag.mockResolvedValue({ deleted: true });
});

describe('Sidebar 改名与删除边缘（阶段 14）', () => {
  it('改名提交原名或空名：不调用接口，直接退出编辑态', async () => {
    renderSidebar();
    const input = await startRename();
    fireEvent.change(input, { target: { value: '甲标签' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await flush();
    expect(mockApi.updateTag).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('新标签名')).toBeNull();

    const input2 = await startRename();
    fireEvent.change(input2, { target: { value: '   ' } });
    fireEvent.keyDown(input2, { key: 'Enter' });
    await flush();
    expect(mockApi.updateTag).not.toHaveBeenCalled();
  });

  it('改名失败（非 CONFLICT 的 ApiError）：显示服务端原文', async () => {
    mockApi.updateTag.mockRejectedValue(new ApiError(500, 'INTERNAL', '服务异常请稍后'));
    renderSidebar();
    const input = await startRename();
    fireEvent.change(input, { target: { value: '别的名字' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await flush();
    expect(await screen.findByText(/服务异常请稍后/)).toBeTruthy();
  });

  it('改名失败（非 ApiError）：显示通用文案「重命名失败」', async () => {
    mockApi.updateTag.mockRejectedValue(new Error('boom'));
    renderSidebar();
    const input = await startRename();
    fireEvent.change(input, { target: { value: '别的名字' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await flush();
    expect(await screen.findByText(/重命名失败/)).toBeTruthy();
  });

  it('删除当前筛选中的标签：删除成功后自动回到全部笔记', async () => {
    const { props } = renderSidebar({ activeView: 'tag', activeTagId: 1 });
    fireEvent.click(screen.getByRole('button', { name: '管理' }));
    fireEvent.click(screen.getByRole('button', { name: '删除标签 甲标签' }));
    await flush();
    fireEvent.click(screen.getByRole('button', { name: '删除标签' }));
    await flush();
    expect(mockApi.deleteTag).toHaveBeenCalledWith(1);
    expect(props.onNavigate).toHaveBeenCalledWith('all');
  });

  it('标签无 noteCount 时不渲染计数', async () => {
    const bare: TagDto = { id: 2, name: '无计数标签', color: null, createdAt: 1, updatedAt: 2 };
    renderSidebar({ tags: [bare] });
    expect(screen.getByText('无计数标签')).toBeTruthy();
    expect(screen.queryByText(/（\d+）/)).toBeNull();
  });
});
