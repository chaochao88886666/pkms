/**
 * 对话框组件（docs/05 §5.3/§5.4）：原生 <dialog> + showModal（浏览器提供焦点陷阱与
 * 关闭后焦点返回）；环境不支持 showModal 时降级为 open 属性。
 * Esc 由 dialog 原生 cancel 事件处理 → 走 onCancel，取消路径零副作用。
 */
import { useEffect, useRef, type ReactNode } from 'react';
import type { NoteDto } from '../api.js';

export function useModal(open: boolean): React.RefObject<HTMLDialogElement | null> {
  const ref = useRef<HTMLDialogElement | null>(null);
  useEffect(() => {
    const dlg = ref.current;
    if (dlg === null) return;
    if (open && !dlg.open) {
      try {
        dlg.showModal();
      } catch {
        dlg.setAttribute('open', '');
      }
    } else if (!open && dlg.open) {
      if (typeof dlg.close === 'function') dlg.close();
      else dlg.removeAttribute('open');
    }
  }, [open ]);
  return ref;
}

export function ConfirmDialog(props: {
  open: boolean;
  title: string;
  children: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}): React.JSX.Element {
  const ref = useModal(props.open);
  return (
    <dialog
      ref={ref}
      aria-labelledby="confirm-title"
      onCancel={(e) => {
        e.preventDefault();
        props.onCancel();
      }}
      onClose={() => {
        // showModal 关闭（Esc 已被 onCancel 拦截）；兜底同步状态
      }}
    >
      <h2 id="confirm-title">{props.title}</h2>
      <div>{props.children}</div>
      <div className="dialog-actions">
        <button type="button" onClick={props.onCancel} autoFocus>
          取消
        </button>
        <button
          type="button"
          className={props.danger === true ? 'btn-danger' : 'btn-primary'}
          onClick={props.onConfirm}
        >
          {props.confirmLabel}
        </button>
      </div>
    </dialog>
  );
}

/** 行级差异：返回只在 mine 中出现的行与只在 server 中出现的行（集合口径，供高亮对照）。 */
export function diffLines(mine: string, server: string): { mineOnly: Set<string>; serverOnly: Set<string> } {
  const mineSet = new Set(mine.split('\n'));
  const serverSet = new Set(server.split('\n'));
  return {
    mineOnly: new Set([...mineSet].filter((l) => !serverSet.has(l))),
    serverOnly: new Set([...serverSet].filter((l) => !mineSet.has(l))),
  };
}

export function ConflictDialog(props: {
  open: boolean;
  mineTitle: string;
  mineBody: string;
  server: NoteDto | null;
  onOverwrite: () => void;
  onLoadServer: () => void;
  onCancel: () => void;
}): React.JSX.Element {
  const ref = useModal(props.open);
  const server = props.server;
  const diff =
    server === null ? { mineOnly: new Set<string>(), serverOnly: new Set<string>() } : diffLines(props.mineBody, server.body);
  const renderLines = (text: string, only: Set<string>): ReactNode =>
    text.split('\n').map((line, idx) => (
      <div key={idx} className={only.has(line) && line !== '' ? 'diff-line' : undefined}>
        {line === '' ? ' ' : line}
      </div>
    ));
  return (
    <dialog
      ref={ref}
      aria-labelledby="conflict-title"
      className="dialog-wide"
      onCancel={(e) => {
        e.preventDefault();
        props.onCancel();
      }}
    >
      <h2 id="conflict-title">保存冲突：服务器上已有更新版本</h2>
      <p>
        这篇笔记在别处（或另一个窗口）被修改过。你的本地内容没有丢失，请选择如何处理——任何选择都不会静默丢弃内容。
      </p>
      <div className="conflict-panes">
        <section aria-label="我的版本">
          <h3>我的版本</h3>
          <p className="conflict-note-title">{props.mineTitle}</p>
          <div className="conflict-body">{renderLines(props.mineBody, diff.mineOnly)}</div>
        </section>
        <section aria-label="服务器版本">
          <h3>服务器版本{server !== null ? `（v${server.version}）` : ''}</h3>
          <p className="conflict-note-title">{server?.title ?? ''}</p>
          <div className="conflict-body">{server !== null ? renderLines(server.body, diff.serverOnly) : null}</div>
        </section>
      </div>
      <p className="hint">高亮行是仅在一侧出现的内容。「载入服务器版本」会把你的版本存入本地草稿箱，不会丢弃。</p>
      <div className="dialog-actions">
        <button type="button" onClick={props.onCancel} autoFocus>
          取消（留在编辑器）
        </button>
        <button type="button" onClick={props.onLoadServer}>
          载入服务器版本
        </button>
        <button type="button" className="btn-primary" onClick={props.onOverwrite}>
          用我的覆盖
        </button>
      </div>
    </dialog>
  );
}

export function HelpDialog(props: { open: boolean; onClose: () => void }): React.JSX.Element {
  const ref = useModal(props.open);
  return (
    <dialog
      ref={ref}
      aria-labelledby="help-title"
      onCancel={(e) => {
        e.preventDefault();
        props.onClose();
      }}
    >
      <h2 id="help-title">键盘快捷键</h2>
      <ul className="shortcut-list">
        <li><kbd>Ctrl/Cmd + K</kbd> 聚焦搜索框</li>
        <li><kbd>Ctrl/Cmd + N</kbd> 新建笔记（浏览器拦截时用 <kbd>Alt + N</kbd>）</li>
        <li><kbd>Ctrl/Cmd + S</kbd> 立即保存（编辑区）</li>
        <li><kbd>Esc</kbd> 关闭对话框 / 退出搜索 / 焦点回列表</li>
        <li><kbd>↑</kbd> / <kbd>↓</kbd> 在列表中移动焦点</li>
        <li><kbd>E</kbd> 阅读模式进入编辑</li>
        <li><kbd>Ctrl/Cmd + Shift + Backspace</kbd> 删除当前笔记（仍需确认）</li>
        <li><kbd>?</kbd> 打开本帮助</li>
      </ul>
      <div className="dialog-actions">
        <button type="button" onClick={props.onClose} autoFocus>
          关闭
        </button>
      </div>
    </dialog>
  );
}
