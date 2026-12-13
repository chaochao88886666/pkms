// @vitest-environment jsdom
import './cleanup.js';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ConfirmDialog } from '../../web/src/components/dialogs.js';

describe('确认对话框', () => {
  it('打开时 dialog 处于 open 状态，含标题与两个操作按钮', () => {
    render(
      <ConfirmDialog open title="确认操作" confirmLabel="确认执行" onConfirm={vi.fn()} onCancel={vi.fn()}>
        <p>说明文字</p>
      </ConfirmDialog>,
    );
    const dlg = document.querySelector('dialog');
    expect(dlg?.open).toBe(true);
    expect(screen.getByText('确认操作')).toBeTruthy();
    expect(screen.getByText('说明文字')).toBeTruthy();
  });

  it('点取消 → onCancel；点确认 → onConfirm（互不串扰）', () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    render(
      <ConfirmDialog open title="确认操作" confirmLabel="确认执行" onConfirm={onConfirm} onCancel={onCancel}>
        <p>说明</p>
      </ConfirmDialog>,
    );
    fireEvent.click(screen.getByText('取消'));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('确认执行'));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('关闭后（open=false）dialog 不再 open', () => {
    const { rerender } = render(
      <ConfirmDialog open title="确认操作" confirmLabel="确认执行" onConfirm={vi.fn()} onCancel={vi.fn()}>
        <p>说明</p>
      </ConfirmDialog>,
    );
    expect(document.querySelector('dialog')?.open).toBe(true);
    rerender(
      <ConfirmDialog open={false} title="确认操作" confirmLabel="确认执行" onConfirm={vi.fn()} onCancel={vi.fn()}>
        <p>说明</p>
      </ConfirmDialog>,
    );
    expect(document.querySelector('dialog')?.open).toBe(false);
  });
});
