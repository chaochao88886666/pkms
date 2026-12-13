/**
 * Toast 反馈区（docs/05 §5.1/§5.6）：普通结果 aria-live=polite，
 * 错误 aria-live=assertive 且不自动消失；Toast 不获取焦点。
 */
export interface ToastItem {
  id: number;
  kind: 'ok' | 'error';
  text: string;
  actionLabel?: string | undefined;
  onAction?: (() => void) | undefined;
}

export function Toasts(props: {
  toasts: ToastItem[];
  onDismiss: (id: number) => void;
}): React.JSX.Element {
  const ok = props.toasts.filter((t) => t.kind === 'ok');
  const errors = props.toasts.filter((t) => t.kind === 'error');
  const render = (t: ToastItem): React.JSX.Element => (
    <div key={t.id} className={t.kind === 'error' ? 'toast toast-error' : 'toast'} role="status">
      <span>
        {t.kind === 'error' ? '⚠ ' : '✓ '}
        {t.text}
      </span>
      {t.actionLabel !== undefined && t.onAction !== undefined ? (
        <button type="button" onClick={() => t.onAction?.()}>
          {t.actionLabel}
        </button>
      ) : null}
      <button type="button" aria-label="关闭提示" onClick={() => props.onDismiss(t.id)}>
        ×
      </button>
    </div>
  );
  return (
    <>
      <div className="toast-region" aria-live="polite" aria-label="操作结果">
        {ok.map(render)}
      </div>
      <div className="toast-region toast-region-error" aria-live="assertive" aria-label="错误提示">
        {errors.map(render)}
      </div>
    </>
  );
}
