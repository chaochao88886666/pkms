/**
 * Markdown 子集渲染器（决策 D7，docs/05 §5.2）。
 * 安全模型：所有正文文本只以 React 文本节点输出，原始 HTML 永不透传（AC-S4 结构性保证）；
 * 链接仅允许 http:/https:/mailto: 协议，其余按纯文本显示。
 * 支持：#–###### 标题、无序/有序列表、围栏代码块、引用块、分隔线、段落；
 * 行内：`代码`、**粗体**、*斜体*、[文字](链接)。子集外语法按普通文本显示。
 */
import type { ReactNode } from 'react';

const LINK_RE = /\[([^\]]*)\]\(([^)\s]+)\)/;
const SAFE_PROTOCOL = /^(https?:|mailto:)/i;

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let rest = text;
  let i = 0;
  const pushText = (t: string): void => {
    if (t !== '') nodes.push(t);
  };
  while (rest.length > 0) {
    // 行内代码
    const codeIdx = rest.indexOf('`');
    const boldIdx = rest.indexOf('**');
    const linkMatch = LINK_RE.exec(rest);
    const linkIdx = linkMatch === null ? -1 : linkMatch.index;
    // 斜体：单个 * 且不是 ** 的一部分
    let italicIdx = -1;
    for (let j = 0; j < rest.length; j++) {
      if (rest[j] === '*' && rest[j + 1] !== '*' && rest[j - 1] !== '*') {
        italicIdx = j;
        break;
      }
    }
    const candidates = [
      { kind: 'code', idx: codeIdx },
      { kind: 'bold', idx: boldIdx },
      { kind: 'link', idx: linkIdx },
      { kind: 'italic', idx: italicIdx },
    ].filter((c) => c.idx >= 0);
    if (candidates.length === 0) {
      pushText(rest);
      break;
    }
    candidates.sort((a, b) => a.idx - b.idx);
    const first = candidates[0] as { kind: string; idx: number };
    pushText(rest.slice(0, first.idx));
    const tail = rest.slice(first.idx);
    const key = `${keyPrefix}-${i++}`;
    if (first.kind === 'code') {
      const end = tail.indexOf('`', 1);
      if (end === -1) {
        pushText(tail);
        break;
      }
      nodes.push(<code key={key}>{tail.slice(1, end)}</code>);
      rest = tail.slice(end + 1);
    } else if (first.kind === 'bold') {
      const end = tail.indexOf('**', 2);
      if (end === -1) {
        pushText(tail);
        break;
      }
      nodes.push(<strong key={key}>{renderInline(tail.slice(2, end), key)}</strong>);
      rest = tail.slice(end + 2);
    } else if (first.kind === 'italic') {
      const end = tail.indexOf('*', 1);
      if (end === -1) {
        pushText(tail);
        break;
      }
      nodes.push(<em key={key}>{renderInline(tail.slice(1, end), key)}</em>);
      rest = tail.slice(end + 1);
    } else {
      const m = LINK_RE.exec(tail) as RegExpExecArray;
      const label = m[1] as string;
      const url = m[2] as string;
      if (SAFE_PROTOCOL.test(url)) {
        nodes.push(
          <a key={key} href={url} rel="noreferrer noopener" target="_blank">
            {renderInline(label, key)}
          </a>,
        );
      } else {
        // 不安全协议：整段按纯文本显示，不生成链接
        pushText(m[0]);
      }
      rest = tail.slice(m[0].length);
    }
  }
  return nodes;
}

export function renderMarkdown(text: string): ReactNode[] {
  const lines = text.split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;
  let key = 0;
  const nextKey = (): string => `b${key++}`;

  while (i < lines.length) {
    const line = lines[i] as string;
    if (line.trim() === '') {
      i++;
      continue;
    }
    // 围栏代码块
    if (line.trimStart().startsWith('```')) {
      const buf: string[] = [];
      i++;
      while (i < lines.length && !(lines[i] as string).trimStart().startsWith('```')) {
        buf.push(lines[i] as string);
        i++;
      }
      i++; // 跳过结束围栏（若存在）
      blocks.push(
        <pre key={nextKey()}>
          <code>{buf.join('\n')}</code>
        </pre>,
      );
      continue;
    }
    // 标题
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading !== null) {
      const level = (heading[1] as string).length;
      const content = renderInline(heading[2] as string, nextKey());
      const Tag = `h${Math.min(level + 1, 6)}` as 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
      // 阅读区内标题从 h2 起（页面 h1 是视图标题），层级不跳级到 h6 封顶
      blocks.push(<Tag key={nextKey()}>{content}</Tag>);
      i++;
      continue;
    }
    // 分隔线
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      blocks.push(<hr key={nextKey()} />);
      i++;
      continue;
    }
    // 引用块
    if (line.trimStart().startsWith('>')) {
      const buf: string[] = [];
      while (i < lines.length && (lines[i] as string).trimStart().startsWith('>')) {
        buf.push((lines[i] as string).replace(/^\s*>\s?/, ''));
        i++;
      }
      blocks.push(<blockquote key={nextKey()}>{renderInline(buf.join(' '), nextKey())}</blockquote>);
      continue;
    }
    // 无序列表
    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i] as string)) {
        items.push((lines[i] as string).replace(/^\s*[-*]\s+/, ''));
        i++;
      }
      blocks.push(
        <ul key={nextKey()}>
          {items.map((item, idx) => (
            <li key={idx}>{renderInline(item, `${nextKey()}-${idx}`)}</li>
          ))}
        </ul>,
      );
      continue;
    }
    // 有序列表
    if (/^\s*\d+[.、)]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+[.、)]\s+/.test(lines[i] as string)) {
        items.push((lines[i] as string).replace(/^\s*\d+[.、)]\s+/, ''));
        i++;
      }
      blocks.push(
        <ol key={nextKey()}>
          {items.map((item, idx) => (
            <li key={idx}>{renderInline(item, `${nextKey()}-${idx}`)}</li>
          ))}
        </ol>,
      );
      continue;
    }
    // 普通段落：合并连续非空、非块起始行
    const buf: string[] = [line];
    i++;
    while (i < lines.length) {
      const l = lines[i] as string;
      if (
        l.trim() === '' ||
        l.trimStart().startsWith('```') ||
        /^#{1,6}\s/.test(l) ||
        /^\s*[-*]\s+/.test(l) ||
        /^\s*\d+[.、)]\s+/.test(l) ||
        l.trimStart().startsWith('>')
      ) {
        break;
      }
      buf.push(l);
      i++;
    }
    blocks.push(<p key={nextKey()}>{renderInline(buf.join(' '), nextKey())}</p>);
  }
  return blocks;
}
