/**
 * 笔记列表（docs/05 页面 A + C）：全部/置顶/归档/标签筛选与搜索结果共用。
 * 状态：首屏骨架、空（无笔记/筛选无结果）、错误卡+重试、翻页行内加载；
 * 游标分页由「加载更多」显式触发（当前页反馈 = 已加载计数）；视图/查询变化即重置游标。
 * 搜索请求竞态：序号守卫，旧请求结果不得覆盖新查询。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, type NoteDto, type SearchHitDto } from '../api.js';

export type ListView =
  | { kind: 'all' }
  | { kind: 'pinned' }
  | { kind: 'archived' }
  | { kind: 'tag'; tagId: number; tagName: string }
  | { kind: 'search'; query: string };

const PAGE_SIZE = 20;

export function Snippet(props: { snippet: string }): React.JSX.Element {
  // 服务端片段含 <mark> 标记：拆分后以 React 节点渲染，其余文本按纯文本输出（不透传 HTML）
  const parts = props.snippet.split(/(<\/?mark>)/);
  let inMark = false;
  return (
    <span className="snippet">
      {parts.map((part, idx) => {
        if (part === '<mark>') {
          inMark = true;
          return null;
        }
        if (part === '</mark>') {
          inMark = false;
          return null;
        }
        return inMark ? <mark key={idx}>{part}</mark> : <span key={idx}>{part}</span>;
      })}
    </span>
  );
}

export function NoteList(props: {
  view: ListView;
  refreshKey: number;
  selectedId: number | null;
  onSelect: (id: number) => void;
  onNewNote: () => void;
  onClearFilter: () => void;
}): React.JSX.Element {
  const [items, setItems] = useState<(NoteDto | SearchHitDto)[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<'fts' | 'title' | null>(null);
  const seqRef = useRef(0);
  const viewKey = JSON.stringify(props.view);

  const fetchPage = useCallback(
    async (cursor: string | null, append: boolean): Promise<void> => {
      const seq = ++seqRef.current;
      if (append) setLoadingMore(true);
      else setLoading(true);
      try {
        if (props.view.kind === 'search') {
          const page = await api.search(props.view.query, cursor, PAGE_SIZE);
          if (seq !== seqRef.current) return; // 旧查询结果丢弃
          setMode(page.mode);
          setItems((prev) => (append ? [...prev, ...page.items] : page.items));
          setNextCursor(page.nextCursor);
        } else {
          const v = props.view;
          const page = await api.listNotes({
            cursor,
            limit: PAGE_SIZE,
            tagId: v.kind === 'tag' ? v.tagId : undefined,
            archived: v.kind === 'archived' ? true : undefined,
            pinnedOnly: v.kind === 'pinned' ? true : undefined,
          });
          if (seq !== seqRef.current) return;
          setItems((prev) => (append ? [...prev, ...page.items] : page.items));
          setNextCursor(page.nextCursor);
        }
        setError(null);
      } catch (err) {
        if (seq !== seqRef.current) return;
        setError(err instanceof ApiError ? `${err.message}（错误码 ${err.code}）` : '加载失败，请重试');
      } finally {
        if (seq === seqRef.current) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    // viewKey 概括 view 内容；refreshKey 变化（保存/删除后）也重拉首屏
    [viewKey, props.refreshKey],
  );

  useEffect(() => {
    setItems([]);
    setNextCursor(null);
    setMode(null);
    void fetchPage(null, false);
  }, [fetchPage]);

  const onListKeyDown = (e: React.KeyboardEvent): void => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const current = document.activeElement as HTMLElement | null;
    if (current === null || !current.classList.contains('note-item-btn')) return;
    e.preventDefault();
    const buttons = Array.from(document.querySelectorAll<HTMLElement>('.note-item-btn'));
    const idx = buttons.indexOf(current);
    const next = e.key === 'ArrowDown' ? buttons[idx + 1] : buttons[idx - 1];
    next?.focus();
  };

  if (loading && items.length === 0) {
    return (
      <div aria-busy="true" aria-label="正在加载笔记列表">
        <div className="skeleton-row" />
        <div className="skeleton-row" />
        <div className="skeleton-row" />
        <p className="hint">正在加载…</p>
      </div>
    );
  }

  return (
    <div>
      {props.view.kind === 'search' ? (
        <p className="hint" role="status">
          {error === null ? `找到 ${items.length} 条结果${nextCursor !== null ? '（还有更多）' : ''}` : ''}
          {mode === 'title' ? '；短词仅匹配标题' : ''}
        </p>
      ) : (
        <p className="hint" role="status">
          共 {items.length} 条（已加载）{nextCursor !== null ? '，还有更多' : ''}
        </p>
      )}

      {error !== null ? (
        <div className="error-card" role="alert">
          <p>⚠ 列表加载失败：{error}</p>
          <button type="button" onClick={() => void fetchPage(null, false)}>
            重试
          </button>
        </div>
      ) : null}

      {!loading && error === null && items.length === 0 ? (
        props.view.kind === 'search' ? (
          <div className="empty-state">
            <p>没有找到包含「{props.view.query}」的笔记</p>
            <p className="hint">可以检查错别字，或换一个关键词试试。</p>
          </div>
        ) : props.view.kind === 'all' ? (
          <div className="empty-state">
            <p>还没有笔记</p>
            <button type="button" className="btn-primary" onClick={props.onNewNote}>
              新建笔记
            </button>
          </div>
        ) : (
          <div className="empty-state">
            <p>
              {props.view.kind === 'tag'
                ? `标签「${props.view.tagName}」下没有笔记`
                : props.view.kind === 'pinned'
                  ? '没有置顶笔记'
                  : '没有归档笔记'}
            </p>
            <button type="button" onClick={props.onClearFilter}>
              清除筛选
            </button>
          </div>
        )
      ) : null}

      <ul className="note-list" onKeyDown={onListKeyDown} aria-label="笔记列表">
        {items.map((note) => (
          <li key={note.id}>
            <button
              type="button"
              className="note-item-btn"
              aria-current={props.selectedId === note.id ? 'true' : undefined}
              onClick={() => props.onSelect(note.id)}
            >
              <span className="note-item-title">
                {note.pinned ? <span className="badge">置顶</span> : null}
                {note.archived ? <span className="badge">归档</span> : null}
                {note.title}
              </span>
              {'snippet' in note && note.snippet !== '' ? <Snippet snippet={note.snippet} /> : null}
              <span className="note-item-meta">
                {new Date(note.updatedAt).toLocaleString('zh-CN')}
                {note.tags.length > 0 ? ` · ${note.tags.map((t) => t.name).join('、')}` : ''}
              </span>
            </button>
          </li>
        ))}
      </ul>

      {nextCursor !== null ? (
        <button
          type="button"
          disabled={loadingMore}
          onClick={() => void fetchPage(nextCursor, true)}
        >
          {loadingMore ? '正在加载…' : '加载更多'}
        </button>
      ) : null}
    </div>
  );
}
