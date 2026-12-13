// @vitest-environment jsdom
/**
 * 阶段 12 分支补强：markdown 渲染器剩余分支（未闭合行内标记、有序列表、
 * 段落合并的中断条件、未闭合围栏、标题层级封顶）。
 * 定位依据：阶段 11/12 覆盖率报告 markdown.tsx 未覆盖分支。
 */
import './cleanup.js';
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { renderMarkdown } from '../../web/src/markdown.js';

function renderBody(text: string): HTMLElement {
  const { container } = render(<div>{renderMarkdown(text)}</div>);
  return container;
}

describe('Markdown 剩余分支', () => {
  it('未闭合的行内代码/粗体/斜体 → 按纯文本显示，不生成元素', () => {
    const c1 = renderBody('前面 `未闭合代码');
    expect(c1.querySelector('code')).toBeNull();
    expect(c1.textContent).toContain('`未闭合代码');
    const c2 = renderBody('前面 **未闭合粗体');
    expect(c2.querySelector('strong')).toBeNull();
    expect(c2.textContent).toContain('**未闭合粗体');
    const c3 = renderBody('前面 *未闭合斜体');
    expect(c3.querySelector('em')).toBeNull();
    expect(c3.textContent).toContain('*未闭合斜体');
  });

  it('有序列表（数字+点/顿号/括号）渲染为 ol/li', () => {
    const c = renderBody('1. 第一项\n2、 第二项\n3) 第三项');
    const ol = c.querySelector('ol');
    expect(ol).not.toBeNull();
    expect(ol?.querySelectorAll('li').length).toBe(3);
    expect(ol?.textContent).toContain('第一项');
  });

  it('未闭合围栏代码块 → 读到文末仍渲染为 pre', () => {
    const c = renderBody('```\nconst a = 1;\nconst b = 2;');
    const pre = c.querySelector('pre');
    expect(pre).not.toBeNull();
    expect(pre?.textContent).toContain('const b = 2;');
  });

  it('段落合并在代码围栏/标题/引用/有序列表前中断', () => {
    const c1 = renderBody('一段话\n```\ncode\n```');
    expect(c1.querySelector('p')?.textContent).toBe('一段话');
    expect(c1.querySelector('pre')).not.toBeNull();
    const c2 = renderBody('一段话\n# 标题行');
    expect(c2.querySelector('p')?.textContent).toBe('一段话');
    expect(c2.querySelector('h2')?.textContent).toBe('标题行');
    const c3 = renderBody('一段话\n> 引用行');
    expect(c3.querySelector('p')?.textContent).toBe('一段话');
    expect(c3.querySelector('blockquote')?.textContent).toContain('引用行');
    const c4 = renderBody('一段话\n1. 列表项');
    expect(c4.querySelector('p')?.textContent).toBe('一段话');
    expect(c4.querySelector('ol')).not.toBeNull();
    const c5 = renderBody('一段话\n- 无序项');
    expect(c5.querySelector('p')?.textContent).toBe('一段话');
    expect(c5.querySelector('ul')).not.toBeNull();
  });

  it('多行普通段落合并为一个 p（空格连接）', () => {
    const c = renderBody('第一行\n第二行');
    const ps = c.querySelectorAll('p');
    expect(ps.length).toBe(1);
    expect(ps[0]?.textContent).toBe('第一行 第二行');
  });

  it('标题层级封顶：一级标题→h2，六级标题→h6（不越界）', () => {
    const c = renderBody('# 一级\n\n###### 六级');
    expect(c.querySelector('h2')?.textContent).toBe('一级');
    expect(c.querySelector('h6')?.textContent).toBe('六级');
  });
});
