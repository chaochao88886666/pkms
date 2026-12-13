/**
 * 回收站（docs/05 页面 D）：查看、恢复、彻底删除。
 * 彻底删除走两阶段界面：先预览（标题+不可恢复说明）再确认；取消零副作用。
 * 服务端要求 confirm:true（缺失 → 428），本组件确认后才发出。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, type NoteDto } from '../api.js';
import { ConfirmDialog } from './dialogs.js';

export function TrashView(props: {
  refreshKey: number;
  notify: (kind: 'ok' | 'error', text: string) => void;
  onRestored: () => void;
}): React.JSX.Element {
  const [items, setItems] = useState<NoteDto[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [rowError, setRowError] = useState<{ id: number; text: string } | null>(null);
  const [purgeTarget, setPurgeTarget] = useState<NoteDto | null>(null);
  const seqRef = useRef(0);

  const fetchPage = useCallback(
    async (cursor: string | null, append: boolean): Promise<void> => {
      const seq = ++seqRef.current;
      try {
        const page = await api.listTrash(cursor, 20);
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
    },
    [],
  );

  useEffect(() => {
    void fetchPage(null, false);
  }, [fetchPage, props.refreshKey]);

  const restore = async (note: NoteDto): Promise<void> => {
    try {
      await api.restoreNote(note.id);
      setItems((prev) => prev.filter((n) => n.id !== note.id));
      setRowError(null);
      props.notify('ok', `已恢复「${note.title}」`);
      props.onRestored();
    } catch (err) {
      setRowError({ id: note.id, text: err instanceof ApiError ? err.message : '恢复失败' });
    }
  };

  const purge = async (): Promise<void> => {
    if (purgeTarget === null) return;
    const target = purgeTarget;
    try {
      await api.purgeNote(target.id);
      setItems((prev) => prev.filter((n) => n.id !== target.id));
      setPurgeTarget(null);
      setRowError(null);
      props.notify('ok', `已彻底删除「${target.title}」`);
    } catch (err) {
      setPurgeTarget(null);
      setRowError({ id: target.id, text: err instanceof ApiError ? err.message : '彻底删除失败' });
    }
  };

  if (loading && items.length === 0) return <p aria-busy="true">正在加载回收站…</p>;

  return (
    <div>
      {error !== null ? (
        <div className="error-card" role="alert">
          <p>⚠ 回收站加载失败：{error}</p>
          <button type="button" onClick={() => void fetchPage(null, false)}>
            重试
          </button>
        </div>
      ) : null}
      {!loading && error === null && items.length === 0 ? <p>回收站是空的</p> : null}
      <ul className="trash-list" aria-label="回收站列表">
        {items.map((note) => (
          <li key={note.id} className="trash-item">
            <span className="trash-title">{note.title}</span>
            <span className="note-item-meta">
              删除于 {note.deletedAt !== null ? new Date(note.deletedAt).toLocaleString('zh-CN') : '未知'}
            </span>
            <button type="button" onClick={() => void restore(note)}>
              恢复
            </button>
            <button type="button" className="btn-danger-outline" onClick={() => setPurgeTarget(note)}>
              彻底删除
            </button>
            {rowError?.id === note.id ? (
              <span className="field-error" role="alert">
                ⚠ {rowError.text}
              </span>
            ) : null}
          </li>
        ))}
      </ul>
      {nextCursor !== null ? (
        <button type="button" onClick={() => void fetchPage(nextCursor, true)}>
          加载更多
        </button>
      ) : null}

      <ConfirmDialog
        open={purgeTarget !== null}
        title="彻底删除这篇笔记？"
        confirmLabel="彻底删除"
        danger
        onConfirm={() => void purge()}
        onCancel={() => setPurgeTarget(null)}
      >
        <p>
          「{purgeTarget?.title}」将被<strong>永久删除，不可恢复</strong>。请确认这就是你要删除的笔记。
        </p>
      </ConfirmDialog>
    </div>
  );
}
