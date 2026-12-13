// @vitest-environment jsdom
import './cleanup.js';
import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { renderMarkdown } from '../../web/src/markdown.js';

function renderBody(text: string): HTMLElement {
  const { container } = render(<div>{renderMarkdown(text)}</div>);
  return container;
}

describe('Markdown 子集渲染（D7）', () => {
  it('标题/列表/代码块/引用块渲染为语义元素', () => {
    const c = renderBody('# 一级\n\n- 甲\n- 乙\n\n```\ncode <x>\n```\n\n> 引用');
    expect(c.querySelector('h2')?.textContent).toBe('一级');
    expect(c.querySelectorAll('li').length).toBe(2);
    expect(c.querySelector('pre code')?.textContent).toBe('code <x>');
    expect(c.querySelector('blockquote')?.textContent).toBe('引用');
  });

  it('行内：粗体/斜体/行内代码', () => {
    const c = renderBody('这是 **粗体** 与 *斜体* 和 `代码`');
    expect(c.querySelector('strong')?.textContent).toBe('粗体');
    expect(c.querySelector('em')?.textContent).toBe('斜体');
    expect(c.querySelector('p code')?.textContent).toBe('代码');
  });

  it('XSS：原始 HTML 只作纯文本，绝不生成元素（AC-S4）', () => {
    const c = renderBody('<script>alert(1)</script> 与 <img src=x onerror=alert(2)>');
    expect(c.querySelector('script')).toBeNull();
    expect(c.querySelector('img')).toBeNull();
    expect(c.textContent).toContain('<script>alert(1)</script>');
  });

  it('链接协议白名单：https 可点（带 rel），javascript: 按纯文本', () => {
    const c = renderBody('[好站](https://example.com) 与 [坏站](javascript:alert(1))');
    const links = c.querySelectorAll('a');
    expect(links.length).toBe(1);
    expect(links[0]?.getAttribute('href')).toBe('https://example.com');
    expect(links[0]?.getAttribute('rel')).toContain('noreferrer');
    expect(c.textContent).toContain('[坏站](javascript:alert(1))');
  });

  it('子集外语法按普通文本显示，不报错', () => {
    const c = renderBody('| 表格 | 单元格 |\n\n[^脚注]');
    expect(c.textContent).toContain('表格');
    expect(c.textContent).toContain('[^脚注]');
  });
});
