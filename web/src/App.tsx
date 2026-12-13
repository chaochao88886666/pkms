/**
 * 应用外壳：hash 路由（docs/05 §5.1）、三栏布局、全局快捷键、搜索模式、
 * 服务不可达横幅、草稿恢复提示、Toast 汇总。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type TagDto } from './api.js';
import { listDraftIds } from './drafts.js';
import { AuditView } from './components/AuditView.js';
import { DataView } from './components/DataView.js';
import { Editor } from './components/Editor.js';
import { NoteList, type ListView } from './components/NoteList.js';
import { Sidebar, type NavView } from './components/Sidebar.js';
import { Toasts, type ToastItem } from './components/Toasts.js';
import { HelpDialog } from './components/dialogs.js';
import { TrashView } from './components/TrashView.js';

interface Route {
  view: string; // all | pinned | archived | tag | trash | data | audit
  tagId: number | null;
  noteId: number | null;
  isNew: boolean;
}

function parseHashString(raw: string): Route {
  const parts = raw.replace(/^#\/?/, '').split('/').filter((p) => p !== '');
  if (parts.length === 0) return { view: 'all', tagId: null, noteId: null, isNew: false };
  const head = parts[0] as string;
  if (head === 'new') return { view: 'all', tagId: null, noteId: null, isNew: true };
  if (head === 'tag') {
    return {
      view: 'tag',
      tagId: Number(parts[1] ?? 0) || null,
      noteId: parts[2] !== undefined ? Number(parts[2]) || null : null,
      isNew: false,
    };
  }
  if (head === 'trash' || head === 'data' || head === 'audit') {
    return { view: head, tagId: null, noteId: null, isNew: false };
  }
  const view = head === 'pinned' || head === 'archived' ? head : 'all';
  const noteId = parts[1] !== undefined ? Number(parts[1]) || null : null;
  return { view, tagId: null, noteId, isNew: false };
}

function parseHash(): Route {
  return parseHashString(window.location.hash);
}

function viewSeg(route: Route): string {
  if (route.view === 'tag') return `tag/${route.tagId ?? ''}`;
  return route.view === 'all' ? 'notes' : route.view;
}

const VIEW_TITLES: Record<string, string> = {
  all: '全部笔记',
  pinned: '置顶笔记',
  archived: '归档笔记',
  tag: '标签筛选',
  trash: '回收站',
  data: '数据管理',
  audit: '审计记录',
};

export function App(): React.JSX.Element {
  const [route, setRoute] = useState<Route>(() => parseHash());
  const [session, setSession] = useState(0);
  const [listRefresh, setListRefresh] = useState(0);
  const [trashRefresh, setTrashRefresh] = useState(0);
  const [tags, setTags] = useState<TagDto[]>([]);
  const [tagsVersion, setTagsVersion] = useState(0);
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [serviceDown, setServiceDown] = useState(false);
  const [draftIds, setDraftIds] = useState<number[]>([]);
  const [helpOpen, setHelpOpen] = useState(false);
  const toastSeq = useRef(0);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const h1Ref = useRef<HTMLHeadingElement | null>(null);
  const prevViewRef = useRef(route.view);

  const notify = useCallback(
    (kind: 'ok' | 'error', text: string, actionLabel?: string, onAction?: () => void): void => {
      const id = ++toastSeq.current;
      setToasts((prev) => [...prev, { id, kind, text, actionLabel, onAction }]);
      if (kind === 'ok') {
        setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), 6000);
      }
    },
    [],
  );

  // 路由：hash 变化同步状态
  useEffect(() => {
    const onHash = (): void => setRoute(parseHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  // 视图切换后焦点落到主标题（docs/05 §5.4）
  useEffect(() => {
    if (prevViewRef.current !== route.view) {
      prevViewRef.current = route.view;
      h1Ref.current?.focus();
    }
  }, [route.view]);

  // 标签列表
  useEffect(() => {
    void api
      .listTags()
      .then(setTags)
      .catch(() => setServiceDown(true));
  }, [tagsVersion]);

  // 健康检查（服务不可达横幅）
  const checkHealth = useCallback((): void => {
    void api
      .health()
      .then(() => setServiceDown(false))
      .catch(() => setServiceDown(true));
  }, []);
  useEffect(() => {
    checkHealth();
    setDraftIds(listDraftIds());
  }, [checkHealth]);

  // 搜索防抖 300ms；查询变化即由 NoteList 重置游标
  useEffect(() => {
    const t = setTimeout(() => setDebouncedQuery(query.trim()), 300);
    return () => clearTimeout(t);
  }, [query]);

  const navigate = useCallback((hash: string): void => {
    setSession((s) => s + 1);
    window.location.hash = hash;
    setRoute(parseHashString(hash));
  }, []);

  const onNavigate = (view: NavView): void => {
    setQuery('');
    setDebouncedQuery('');
    if (typeof view === 'object') navigate(`#/tag/${view.tagId}`);
    else if (view === 'all') navigate('#/notes');
    else navigate(`#/${view}`);
  };

  const openNote = (id: number): void => {
    navigate(`#/${viewSeg(route)}/${id}`);
  };

  const newNote = useCallback((): void => {
    setQuery('');
    setDebouncedQuery('');
    setSession((s) => s + 1);
    window.location.hash = '#/new';
    setRoute({ view: 'all', tagId: null, noteId: null, isNew: true });
  }, []);

  // 全局快捷键
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const target = e.target as HTMLElement | null;
      const typing = target !== null && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA');
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
        return;
      }
      if (((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n') || (e.altKey && e.key.toLowerCase() === 'n')) {
        e.preventDefault();
        newNote();
        return;
      }
      if (e.key === '?' && !typing) {
        setHelpOpen(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [newNote]);

  const searching =
    debouncedQuery !== '' &&
    (route.view === 'all' || route.view === 'pinned' || route.view === 'archived' || route.view === 'tag');
  const activeTag = route.view === 'tag' ? tags.find((t) => t.id === route.tagId) : undefined;
  const listView: ListView = searching
    ? { kind: 'search', query: debouncedQuery }
    : route.view === 'pinned'
      ? { kind: 'pinned' }
      : route.view === 'archived'
        ? { kind: 'archived' }
        : route.view === 'tag'
          ? { kind: 'tag', tagId: route.tagId ?? 0, tagName: activeTag?.name ?? '' }
          : { kind: 'all' };

  const editorOpen = route.noteId !== null || route.isNew;
  const title = searching ? `搜索：${debouncedQuery}` : (VIEW_TITLES[route.view] ?? '全部笔记');

  return (
    <>
      <a className="skip-link" href="#main-content">
        跳到主内容
      </a>
      <header className="app-header">
        <span className="brand">PKMS · 本地知识库</span>
        <div className="search-box">
          <label htmlFor="global-search">搜索笔记</label>
          <input
            id="global-search"
            ref={searchRef}
            type="search"
            value={query}
            placeholder="输入关键词（Ctrl+K）"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                setQuery('');
                setDebouncedQuery('');
              }
            }}
          />
        </div>
        <button type="button" className="btn-primary" onClick={newNote}>
          新建笔记
        </button>
        <button type="button" onClick={() => setHelpOpen(true)} aria-label="打开快捷键帮助">
          快捷键
        </button>
      </header>

      {serviceDown ? (
        <div className="banner banner-error" role="alert">
          <span>⚠ 无法连接本地服务，数据可能不是最新状态。</span>
          <button type="button" onClick={checkHealth}>
            重新检查
          </button>
        </div>
      ) : null}
      {draftIds.length > 0 ? (
        <div className="banner" role="status">
          <span>发现 {draftIds.length} 篇笔记有未保存草稿。</span>
          <button
            type="button"
            onClick={() => {
              const first = draftIds[0] as number;
              setDraftIds([]);
              navigate(`#/notes/${first}`);
            }}
          >
            打开第一篇恢复
          </button>
          <button type="button" onClick={() => setDraftIds([])}>
            稍后再说
          </button>
        </div>
      ) : null}

      <div className="layout">
        <Sidebar
          activeTagId={route.view === 'tag' ? route.tagId : null}
          activeView={route.view}
          tags={tags}
          onNavigate={onNavigate}
          onTagsChanged={() => setTagsVersion((v) => v + 1)}
          notify={notify}
        />
        <main id="main-content" className="main">
          <h1 tabIndex={-1} ref={h1Ref}>
            {title}
          </h1>
          {route.view === 'trash' ? (
            <TrashView refreshKey={trashRefresh} notify={notify} onRestored={() => setListRefresh((v) => v + 1)} />
          ) : route.view === 'audit' ? (
            <AuditView />
          ) : route.view === 'data' ? (
            <DataView
              notify={notify}
              onDataChanged={() => {
                setListRefresh((v) => v + 1);
                setTagsVersion((v) => v + 1);
                setTrashRefresh((v) => v + 1);
              }}
            />
          ) : (
            <div className={editorOpen ? 'panes panes-open' : 'panes'}>
              <section aria-label="笔记列表区" className="list-pane">
                <NoteList
                  view={listView}
                  refreshKey={listRefresh}
                  selectedId={route.noteId}
                  onSelect={openNote}
                  onNewNote={newNote}
                  onClearFilter={() => onNavigate('all')}
                />
              </section>
              {editorOpen ? (
                <div className="editor-pane">
                  <Editor
                    key={`${route.isNew ? 'new' : route.noteId}-${session}`}
                    noteId={route.isNew ? null : route.noteId}
                    allTags={tags}
                    onTagsChanged={() => setTagsVersion((v) => v + 1)}
                    onCreated={(note) => {
                      // 创建成功后把 id 写进 hash（replaceState 不触发重挂载，编辑不中断）
                      history.replaceState(null, '', `#/notes/${note.id}`);
                      setRoute({ view: 'all', tagId: null, noteId: note.id, isNew: false });
                      setListRefresh((v) => v + 1);
                    }}
                    onSaved={() => setListRefresh((v) => v + 1)}
                    onDeleted={() => {
                      setListRefresh((v) => v + 1);
                      setTrashRefresh((v) => v + 1);
                      navigate(`#/${viewSeg(route)}`);
                    }}
                    notify={notify}
                  />
                </div>
              ) : null}
            </div>
          )}
        </main>
      </div>

      <Toasts toasts={toasts} onDismiss={(id) => setToasts((prev) => prev.filter((t) => t.id !== id))} />
      <HelpDialog open={helpOpen} onClose={() => setHelpOpen(false)} />
    </>
  );
}
