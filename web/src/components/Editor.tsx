/**
 * 编辑器（docs/05 页面 B + §5.5 错误恢复）。
 * 保存引擎：防抖 800ms；串行队列（同一时刻至多一个在途请求，后续输入并入下一次保存，
 * 旧响应不可能覆盖新内容）；NETWORK 失败指数退避重试 2 次，仍失败 → 状态行可重试 + 草稿入草稿箱；
 * 409 → 冲突对话框三分支（覆盖/载入服务器版本/取消），任何分支不静默丢内容。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, type NoteDto, type TagDto } from '../api.js';
import { clearDraft, loadDraft, saveDraft, type Draft } from '../drafts.js';
import { renderMarkdown } from '../markdown.js';
import { ConfirmDialog, ConflictDialog } from './dialogs.js';

type SaveState = 'clean' | 'dirty' | 'saving' | 'failed';

const DEBOUNCE_MS = 800;
const RETRY_DELAYS = [600, 1800];

export function Editor(props: {
  noteId: number | null;
  allTags: TagDto[];
  onTagsChanged: () => void;
  onSaved: (note: NoteDto) => void;
  onCreated: (note: NoteDto) => void;
  onDeleted: (id: number) => void;
  notify: (kind: 'ok' | 'error', text: string, actionLabel?: string, onAction?: () => void) => void;
}): React.JSX.Element {
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'error'>(props.noteId === null ? 'ready' : 'loading');
  const [note, setNote] = useState<NoteDto | null>(null);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [pendingTagNames, setPendingTagNames] = useState<string[]>([]);
  const [saveState, setSaveState] = useState<SaveState>('clean');
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(null);
  const [conflict, setConflict] = useState<NoteDto | null>(null);
  const [draftOffer, setDraftOffer] = useState<Draft | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [mode, setMode] = useState<'edit' | 'read'>('edit');
  const [tagInput, setTagInput] = useState('');
  const [tagError, setTagError] = useState<string | null>(null);

  const idRef = useRef<number | null>(props.noteId);
  const baseVersionRef = useRef<number>(0);
  const fieldsRef = useRef({ title: '', body: '' });
  const inFlightRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const conflictBlockRef = useRef(false);
  const saveStateRef = useRef<SaveState>('clean');
  const mountedRef = useRef(true);

  const setSave = (s: SaveState): void => {
    saveStateRef.current = s;
    setSaveState(s);
  };

  const archived = note?.archived === true;

  // ---------- 加载 ----------
  useEffect(() => {
    mountedRef.current = true;
    if (props.noteId === null) return;
    const id = props.noteId;
    void (async () => {
      try {
        const fetched = await api.getNote(id);
        if (!mountedRef.current) return;
        idRef.current = fetched.id;
        baseVersionRef.current = fetched.version;
        setNote(fetched);
        setTitle(fetched.title);
        setBody(fetched.body);
        fieldsRef.current = { title: fetched.title, body: fetched.body };
        setLoadState('ready');
        const draft = loadDraft(id);
        if (draft !== null && (draft.baseVersion !== fetched.version || draft.savedAt > fetched.updatedAt)) {
          setDraftOffer(draft);
        }
      } catch {
        if (mountedRef.current) setLoadState('error');
      }
    })();
    return () => {
      mountedRef.current = false;
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      // 卸载时仍有未保存内容 → 落草稿箱（崩溃/切换兜底）
      if (saveStateRef.current === 'dirty' || saveStateRef.current === 'failed') {
        const idNow = idRef.current;
        if (idNow !== null) {
          saveDraft(idNow, {
            title: fieldsRef.current.title,
            body: fieldsRef.current.body,
            baseVersion: baseVersionRef.current,
            savedAt: Date.now(),
          });
        }
      }
    };
    // 仅挂载时加载一次（App 以 sessionKey 控制重挂载）
  }, []);

  // ---------- 保存引擎 ----------
  const persistDraftIfUnsaved = useCallback((): void => {
    const id = idRef.current;
    if (id === null) return;
    saveDraft(id, {
      title: fieldsRef.current.title,
      body: fieldsRef.current.body,
      baseVersion: baseVersionRef.current,
      savedAt: Date.now(),
    });
  }, []);

  const doSave = useCallback(async (): Promise<void> => {
    if (inFlightRef.current || conflictBlockRef.current) return;
    if (archived) return;
    const snapshot = { ...fieldsRef.current };
    const isCreate = idRef.current === null;
    if (!isCreate && saveStateRef.current === 'clean') return;
    inFlightRef.current = true;
    setSave('saving');
    let attempt = 0;
    try {
      for (;;) {
        try {
          const saved = isCreate
            ? await api.createNote({ title: snapshot.title, body: snapshot.body, tagNames: pendingTagNames })
            : await api.updateNote(idRef.current as number, {
                version: baseVersionRef.current,
                title: snapshot.title,
                body: snapshot.body,
              });
          // 成功
          idRef.current = saved.id;
          baseVersionRef.current = saved.version;
          setNote(saved);
          setPendingTagNames([]);
          clearDraft(saved.id);
          setLastSavedAt(Date.now());
          if (isCreate) props.onCreated(saved);
          else props.onSaved(saved);
          if (fieldsRef.current.title === snapshot.title && fieldsRef.current.body === snapshot.body) {
            setSave('clean');
          } else {
            // 保存期间又有新输入：立即并入下一次保存
            setSave('dirty');
            inFlightRef.current = false;
            void doSave();
          }
          return;
        } catch (err) {
          if (err instanceof ApiError && err.code === 'CONFLICT' && !isCreate) {
            conflictBlockRef.current = true;
            try {
              const server = await api.getNote(idRef.current as number);
              if (mountedRef.current) setConflict(server);
            } catch {
              if (mountedRef.current) setSave('failed');
            }
            return;
          }
          const retryable = err instanceof ApiError && err.code === 'NETWORK';
          if (retryable && attempt < RETRY_DELAYS.length) {
            await new Promise((r) => setTimeout(r, RETRY_DELAYS[attempt] as number));
            attempt++;
            continue;
          }
          setSave('failed');
          persistDraftIfUnsaved();
          props.notify('error', '保存失败，内容已存入本地草稿箱，可点击状态行重试');
          return;
        }
      }
    } finally {
      inFlightRef.current = false;
    }
  }, [pendingTagNames, archived]);

  const scheduleSave = useCallback((): void => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => void doSave(), DEBOUNCE_MS);
  }, [doSave]);

  const onFieldChange = (next: { title: string; body: string }): void => {
    fieldsRef.current = next;
    setTitle(next.title);
    setBody(next.body);
    conflictBlockRef.current = false; // 再次编辑即允许重试保存（若仍冲突会再弹对话框）
    if (saveStateRef.current !== 'saving') setSave('dirty');
    scheduleSave();
  };

  // ---------- 冲突三分支 ----------
  const resolveOverwrite = async (): Promise<void> => {
    if (conflict === null || idRef.current === null) return;
    try {
      const saved = await api.updateNote(idRef.current, {
        version: conflict.version,
        title: fieldsRef.current.title,
        body: fieldsRef.current.body,
      });
      baseVersionRef.current = saved.version;
      setNote(saved);
      clearDraft(saved.id);
      conflictBlockRef.current = false;
      setConflict(null);
      setSave('clean');
      setLastSavedAt(Date.now());
      props.onSaved(saved);
      props.notify('ok', '已用我的版本覆盖服务器版本');
    } catch {
      props.notify('error', '覆盖失败，请重试');
    }
  };

  const resolveLoadServer = (): void => {
    if (conflict === null || idRef.current === null) return;
    // 本地版本先入草稿箱，不丢弃
    persistDraftIfUnsaved();
    const server = conflict;
    setNote(server);
    setTitle(server.title);
    setBody(server.body);
    fieldsRef.current = { title: server.title, body: server.body };
    baseVersionRef.current = server.version;
    conflictBlockRef.current = false;
    setConflict(null);
    setSave('clean');
    setDraftOffer(loadDraft(idRef.current));
    props.notify('ok', '已载入服务器版本；你的版本已存入草稿箱，可在上方提示中恢复');
  };

  // ---------- 草稿恢复 ----------
  const restoreDraft = (): void => {
    if (draftOffer === null) return;
    fieldsRef.current = { title: draftOffer.title, body: draftOffer.body };
    setTitle(draftOffer.title);
    setBody(draftOffer.body);
    baseVersionRef.current = draftOffer.baseVersion;
    setDraftOffer(null);
    setSave('dirty');
    scheduleSave();
  };

  const discardDraft = (): void => {
    if (idRef.current !== null) clearDraft(idRef.current);
    setDraftOffer(null);
  };

  // ---------- 标签 ----------
  const applyTags = async (nextIds: number[]): Promise<void> => {
    if (idRef.current === null || note === null) return;
    try {
      const updated = await api.setNoteTags(idRef.current, nextIds);
      setNote(updated);
      setTagError(null);
      props.onTagsChanged();
    } catch (err) {
      setTagError(err instanceof ApiError ? err.message : '标签更新失败');
    }
  };

  const addTag = async (): Promise<void> => {
    const name = tagInput.trim();
    if (name === '') return;
    setTagInput('');
    if (idRef.current === null) {
      // 未保存的新笔记：先记名字，创建时一并提交
      if (!pendingTagNames.some((t) => t.toLowerCase() === name.toLowerCase())) {
        setPendingTagNames((prev) => [...prev, name]);
        setSave('dirty');
        scheduleSave();
      }
      return;
    }
    if (note === null) return;
    if (note.tags.some((t) => t.name.toLowerCase() === name.toLowerCase())) return;
    let tag = props.allTags.find((t) => t.name.toLowerCase() === name.toLowerCase());
    if (tag === undefined) {
      try {
        tag = await api.createTag(name);
        props.onTagsChanged();
      } catch (err) {
        if (err instanceof ApiError && err.code === 'CONFLICT') {
          const fresh = await api.listTags();
          tag = fresh.find((t) => t.name.toLowerCase() === name.toLowerCase());
          props.onTagsChanged();
        } else {
          setTagError(err instanceof ApiError ? err.message : '标签创建失败');
          return;
        }
      }
    }
    if (tag !== undefined) {
      await applyTags([...note.tags.map((t) => t.id), tag.id]);
    }
  };

  // ---------- 其他操作 ----------
  const toggleFlag = async (patch: { pinned?: boolean; archived?: boolean }): Promise<void> => {
    if (note === null || idRef.current === null) return;
    try {
      const saved = await api.updateNote(idRef.current, { version: baseVersionRef.current, ...patch });
      baseVersionRef.current = saved.version;
      setNote(saved);
      props.onSaved(saved);
    } catch (err) {
      props.notify('error', err instanceof ApiError ? err.message : '操作失败');
    }
  };

  const confirmDelete = async (): Promise<void> => {
    if (idRef.current === null) return;
    const id = idRef.current;
    try {
      await api.deleteNote(id);
      clearDraft(id);
      setDeleteOpen(false);
      props.notify('ok', '笔记已移入回收站', '撤销', () => {
        void api.restoreNote(id).then(() => props.onSaved(note as NoteDto));
      });
      props.onDeleted(id);
    } catch {
      props.notify('error', '删除失败，请重试');
    }
  };

  const onEditorKeyDown = (e: React.KeyboardEvent): void => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      void doSave();
    }
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key === 'Backspace') {
      e.preventDefault();
      if (idRef.current !== null) setDeleteOpen(true);
    }
  };

  if (loadState === 'loading') return <p aria-busy="true">正在加载笔记…</p>;
  if (loadState === 'error') {
    return (
      <div className="error-card" role="alert">
        <p>⚠ 笔记加载失败，可能是服务未运行或笔记不存在。</p>
      </div>
    );
  }

  const saveText =
    saveState === 'saving'
      ? '保存中…'
      : saveState === 'dirty'
        ? '未保存更改'
        : saveState === 'failed'
          ? '保存失败'
          : lastSavedAt !== null
            ? `已保存 ${new Date(lastSavedAt).toLocaleTimeString('zh-CN')}`
            : idRef.current === null
              ? '未保存'
              : '已保存';

  const currentTags: TagDto[] = note?.tags ?? [];
  const displayPending = idRef.current === null ? pendingTagNames : [];

  return (
    <section aria-label="笔记编辑区" onKeyDown={onEditorKeyDown}>
      {draftOffer !== null ? (
        <div className="draft-banner" role="status">
          <span>发现这篇笔记的未保存草稿（{new Date(draftOffer.savedAt).toLocaleString('zh-CN')}）。</span>
          <button type="button" onClick={restoreDraft}>
            恢复草稿
          </button>
          <button type="button" onClick={discardDraft}>
            丢弃
          </button>
        </div>
      ) : null}

      {archived ? (
        <div className="banner" role="status">
          <span>这篇笔记已归档，正文只读。</span>
          <button type="button" onClick={() => void toggleFlag({ archived: false })}>
            取消归档
          </button>
        </div>
      ) : null}

      <div className="editor-toolbar">
        <button
          type="button"
          aria-pressed={mode === 'read'}
          onClick={() => setMode(mode === 'edit' ? 'read' : 'edit')}
        >
          {mode === 'edit' ? '阅读模式' : '编辑模式'}
        </button>
        {note !== null ? (
          <>
            <button type="button" aria-pressed={note.pinned} onClick={() => void toggleFlag({ pinned: !note.pinned })}>
              {note.pinned ? '取消置顶' : '置顶'}
            </button>
            {!archived ? (
              <button type="button" onClick={() => void toggleFlag({ archived: true })}>
                归档
              </button>
            ) : null}
            <button type="button" className="btn-danger-outline" onClick={() => setDeleteOpen(true)}>
              删除
            </button>
          </>
        ) : null}
        <span className="save-status" aria-live="polite">
          状态：{saveText}
          {saveState === 'failed' ? (
            <button
              type="button"
              onClick={() => {
                setSave('dirty');
                void doSave();
              }}
            >
              重试保存
            </button>
          ) : null}
        </span>
      </div>

      {mode === 'read' ? (
        <article
          className="reader"
          tabIndex={0}
          aria-label="阅读区（按 E 进入编辑）"
          onKeyDown={(e) => {
            if (e.key.toLowerCase() === 'e' && !archived) setMode('edit');
          }}
        >
          <h2>{title || '（无标题）'}</h2>
          <div>{renderMarkdown(body)}</div>
        </article>
      ) : (
        <>
          <div className="field">
            <label htmlFor="note-title">标题</label>
            <input
              id="note-title"
              type="text"
              value={title}
              maxLength={200}
              readOnly={archived}
              placeholder="输入标题"
              onChange={(e) => onFieldChange({ title: e.target.value, body })}
            />
          </div>
          <div className="field">
            <label htmlFor="note-body">正文</label>
            <textarea
              id="note-body"
              value={body}
              readOnly={archived}
              rows={16}
              placeholder="输入正文（支持 Markdown 子集：# 标题、- 列表、**粗体**、链接）"
              onChange={(e) => onFieldChange({ title, body: e.target.value })}
            />
          </div>
        </>
      )}

      <div className="field">
        <label htmlFor="tag-input">标签</label>
        <div className="tag-row">
          {currentTags.map((t) => (
            <span key={t.id} className="chip">
              {t.name}
              {!archived ? (
                <button
                  type="button"
                  aria-label={`移除标签 ${t.name}`}
                  onClick={() => void applyTags(currentTags.filter((x) => x.id !== t.id).map((x) => x.id))}
                >
                  ×
                </button>
              ) : null}
            </span>
          ))}
          {displayPending.map((name) => (
            <span key={name} className="chip">
              {name}
              <button
                type="button"
                aria-label={`移除标签 ${name}`}
                onClick={() => setPendingTagNames((prev) => prev.filter((x) => x !== name))}
              >
                ×
              </button>
            </span>
          ))}
          {!archived ? (
            <>
              <input
                id="tag-input"
                type="text"
                value={tagInput}
                list="tag-candidates"
                placeholder="输入标签名，Enter 添加"
                aria-describedby={tagError !== null ? 'tag-error' : undefined}
                onChange={(e) => setTagInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void addTag();
                  }
                  if (e.key === 'Backspace' && tagInput === '' && currentTags.length > 0) {
                    const last = currentTags[currentTags.length - 1] as TagDto;
                    void applyTags(currentTags.slice(0, -1).map((x) => x.id));
                    setTagInput(last.name);
                  }
                }}
              />
              <datalist id="tag-candidates">
                {props.allTags.map((t) => (
                  <option key={t.id} value={t.name} />
                ))}
              </datalist>
            </>
          ) : null}
        </div>
        {tagError !== null ? (
          <p id="tag-error" className="field-error" role="alert">
            ⚠ {tagError}
          </p>
        ) : null}
      </div>

      <ConflictDialog
        open={conflict !== null}
        mineTitle={title}
        mineBody={body}
        server={conflict}
        onOverwrite={() => void resolveOverwrite()}
        onLoadServer={resolveLoadServer}
        onCancel={() => setConflict(null)}
      />
      <ConfirmDialog
        open={deleteOpen}
        title="删除这篇笔记？"
        confirmLabel="移入回收站"
        onConfirm={() => void confirmDelete()}
        onCancel={() => setDeleteOpen(false)}
      >
        <p>「{title || '（无标题）'}」将被移入回收站，之后可以恢复。</p>
      </ConfirmDialog>
    </section>
  );
}
