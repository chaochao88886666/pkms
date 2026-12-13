/**
 * 侧栏（docs/05 §5.1 + 页面 E）：视图导航 + 标签列表（点选筛选）+ 标签管理
 * （行内重命名：重名 → 行内报错「标签名已存在」；删除：确认框注明影响篇数，笔记不删）。
 */
import { useState } from 'react';
import { api, ApiError, type TagDto } from '../api.js';
import { ConfirmDialog } from './dialogs.js';

export type NavView = 'all' | 'pinned' | 'archived' | 'trash' | 'data' | 'audit' | { tagId: number };

export function Sidebar(props: {
  activeTagId: number | null;
  activeView: string;
  tags: TagDto[];
  onNavigate: (view: NavView) => void;
  onTagsChanged: () => void;
  notify: (kind: 'ok' | 'error', text: string) => void;
}): React.JSX.Element {
  const [managing, setManaging] = useState(false);
  const [renamingId, setRenamingId] = useState<number | null>(null);
  const [renameText, setRenameText] = useState('');
  const [renameError, setRenameError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<TagDto | null>(null);

  const commitRename = async (tag: TagDto): Promise<void> => {
    const name = renameText.trim();
    if (name === '' || name === tag.name) {
      setRenamingId(null);
      setRenameError(null);
      return;
    }
    try {
      await api.updateTag(tag.id, name);
      setRenamingId(null);
      setRenameError(null);
      props.onTagsChanged();
      props.notify('ok', `标签已重命名为「${name}」`);
    } catch (err) {
      setRenameError(
        err instanceof ApiError && err.code === 'CONFLICT'
          ? '标签名已存在'
          : err instanceof ApiError
            ? err.message
            : '重命名失败',
      );
    }
  };

  const confirmDelete = async (): Promise<void> => {
    if (deleteTarget === null) return;
    const target = deleteTarget;
    try {
      await api.deleteTag(target.id);
      setDeleteTarget(null);
      props.onTagsChanged();
      props.notify('ok', `标签「${target.name}」已删除`);
      if (props.activeTagId === target.id) props.onNavigate('all');
    } catch {
      setDeleteTarget(null);
      props.notify('error', '标签删除失败，请重试');
    }
  };

  const navItem = (view: string, label: string, target: NavView): React.JSX.Element => (
    <li key={view}>
      <button
        type="button"
        aria-current={props.activeView === view && props.activeTagId === null ? 'page' : undefined}
        onClick={() => props.onNavigate(target)}
      >
        {label}
      </button>
    </li>
  );

  return (
    <nav aria-label="主导航" className="sidebar">
      <ul className="nav-list">
        {navItem('all', '全部笔记', 'all')}
        {navItem('pinned', '置顶', 'pinned')}
        {navItem('archived', '归档', 'archived')}
        {navItem('trash', '回收站', 'trash')}
        {navItem('data', '数据管理', 'data')}
        {navItem('audit', '审计记录', 'audit')}
      </ul>

      <div className="sidebar-tags-head">
        <h2>标签</h2>
        <button type="button" aria-expanded={managing} onClick={() => setManaging(!managing)}>
          {managing ? '完成' : '管理'}
        </button>
      </div>
      {props.tags.length === 0 ? (
        <p className="hint">还没有标签，在笔记上添加第一个标签</p>
      ) : (
        <ul className="nav-list" aria-label="标签列表">
          {props.tags.map((tag) => (
            <li key={tag.id} className="tag-nav-item">
              {renamingId === tag.id ? (
                <span className="rename-box">
                  <label className="visually-hidden" htmlFor={`rename-${tag.id}`}>
                    新标签名
                  </label>
                  <input
                    id={`rename-${tag.id}`}
                    value={renameText}
                    autoFocus
                    aria-describedby={renameError !== null ? `rename-error-${tag.id}` : undefined}
                    onChange={(e) => setRenameText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void commitRename(tag);
                      if (e.key === 'Escape') {
                        setRenamingId(null);
                        setRenameError(null);
                      }
                    }}
                    onBlur={() => void commitRename(tag)}
                  />
                  {renameError !== null ? (
                    <span id={`rename-error-${tag.id}`} className="field-error" role="alert">
                      ⚠ {renameError}
                    </span>
                  ) : null}
                </span>
              ) : (
                <>
                  <button
                    type="button"
                    aria-current={props.activeTagId === tag.id ? 'page' : undefined}
                    onClick={() => props.onNavigate({ tagId: tag.id })}
                  >
                    {tag.name}
                    {tag.noteCount !== undefined ? <span className="note-item-meta">（{tag.noteCount}）</span> : null}
                  </button>
                  {managing ? (
                    <>
                      <button
                        type="button"
                        aria-label={`重命名标签 ${tag.name}`}
                        onClick={() => {
                          setRenamingId(tag.id);
                          setRenameText(tag.name);
                          setRenameError(null);
                        }}
                      >
                        改名
                      </button>
                      <button type="button" aria-label={`删除标签 ${tag.name}`} onClick={() => setDeleteTarget(tag)}>
                        删除
                      </button>
                    </>
                  ) : null}
                </>
              )}
            </li>
          ))}
        </ul>
      )}

      <ConfirmDialog
        open={deleteTarget !== null}
        title="删除这个标签？"
        confirmLabel="删除标签"
        danger
        onConfirm={() => void confirmDelete()}
        onCancel={() => setDeleteTarget(null)}
      >
        <p>
          标签「{deleteTarget?.name}」将从 {deleteTarget?.noteCount ?? 0} 篇笔记上移除，笔记本身不会被删除。
        </p>
      </ConfirmDialog>
    </nav>
  );
}
