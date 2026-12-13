/** 审计记录（docs/05 页面 G，P1）：只读时间线，游标加载，无编辑入口。 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, type AuditDto } from '../api.js';

const ACTION_LABELS: Record<string, string> = {
  'note.create': '创建笔记',
  'note.update': '更新笔记',
  'note.soft_delete': '移入回收站',
  'note.restore': '恢复笔记',
  'note.purge': '彻底删除笔记',
  'tag.create': '创建标签',
  'tag.update': '重命名标签',
  'tag.delete': '删除标签',
  'data.export': '导出数据',
  'data.import': '导入数据',
  'data.backup': '创建备份',
  'data.restore': '恢复备份',
};

export function AuditView(): React.JSX.Element {
  const [items, setItems] = useState<AuditDto[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const seqRef = useRef(0);

  const fetchPage = useCallback(async (cursor: string | null, append: boolean): Promise<void> => {
    const seq = ++seqRef.current;
    try {
      const page = await api.listAudit(cursor, 30);
      if (seq !== seqRef.current) return;
      setItems((prev) => (append ? [...prev, ...page.items] : page.items));
      setNextCursor(page.nextCursor);
      setError(null);
    } catch (err) {
      if (seq !== seqRef.current) return;
      setError(err instanceof ApiError ? `${err.message}（错误码 ${err.code}）` : '加载失败，请重试');
    } finally {
      if (seq === seqRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchPage(null, false);
  }, [fetchPage]);

  if (loading && items.length === 0) return <p aria-busy="true">正在加载审计记录…</p>;
  return (
    <div>
      {error !== null ? (
        <div className="error-card" role="alert">
          <p>⚠ 审计记录加载失败：{error}</p>
          <button type="button" onClick={() => void fetchPage(null, false)}>
            重试
          </button>
        </div>
      ) : null}
      {!loading && error === null && items.length === 0 ? <p>暂无记录</p> : null}
      <ul className="audit-list" aria-label="审计记录列表">
        {items.map((entry) => (
          <li key={entry.id}>
            <time dateTime={new Date(entry.ts).toISOString()}>
              {new Date(entry.ts).toLocaleString('zh-CN')}
            </time>{' '}
            <span>{ACTION_LABELS[entry.action] ?? entry.action}</span>{' '}
            <span className="note-item-meta">
              {entry.entityType}
              {entry.entityId !== null ? ` #${entry.entityId}` : ''}
              {entry.meta !== null ? ` · ${JSON.stringify(entry.meta)}` : ''}
            </span>
          </li>
        ))}
      </ul>
      {nextCursor !== null ? (
        <button type="button" onClick={() => void fetchPage(nextCursor, true)}>
          加载更多
        </button>
      ) : null}
    </div>
  );
}
