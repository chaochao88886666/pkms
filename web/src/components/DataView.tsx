/**
 * 数据管理页（docs/05 页面 F）：导出 / 导入（两阶段）/ 备份 / 恢复（两阶段）。
 * 预览 ≠ 授权：预览只展示摘要与影响，必须再次明确确认才提交；
 * 取消零副作用并明示「数据未发生变化」；令牌过期/内容变化有专门状态与恢复路径；
 * 提交中禁用按钮防重复点击；恢复另有二次确认对话框。
 */
import { useEffect, useRef, useState } from 'react';
import {
  api,
  ApiError,
  type BackupCreatedDto,
  type BackupInfoDto,
  type ExportDocumentDto,
  type ImportSummaryDto,
  type PrunePlanDto,
  type RestoreSummaryDto,
} from '../api.js';
import { ConfirmDialog } from './dialogs.js';

type ImportPhase =
  | { kind: 'idle' }
  | { kind: 'previewing' }
  | { kind: 'previewed'; doc: ExportDocumentDto; token: string; expiresAt: number; summary: ImportSummaryDto }
  | { kind: 'applying'; doc: ExportDocumentDto; token: string; summary: ImportSummaryDto }
  | { kind: 'done'; added: number; overwritten: number; skipped: number }
  | { kind: 'cancelled' }
  | { kind: 'expired'; message: string }
  | { kind: 'error'; message: string };

type PrunePhase =
  | { kind: 'idle' }
  | { kind: 'previewing' }
  | { kind: 'previewed'; token: string; expiresAt: number; plan: PrunePlanDto }
  | { kind: 'applying'; plan: PrunePlanDto }
  | { kind: 'done'; deleted: string[]; freedBytes: number }
  | { kind: 'cancelled' }
  | { kind: 'expired'; message: string }
  | { kind: 'error'; message: string };

type RestorePhase =
  | { kind: 'idle' }
  | { kind: 'previewing'; name: string }
  | { kind: 'previewed'; name: string; token: string; expiresAt: number; summary: RestoreSummaryDto }
  | { kind: 'applying'; name: string; summary: RestoreSummaryDto }
  | { kind: 'done'; name: string; restoredNotes: number; safetyBackup: string }
  | { kind: 'cancelled' }
  | { kind: 'expired'; message: string }
  | { kind: 'error'; message: string };

/** 与服务端导入上限一致（阶段 16：shared LIMITS.importBodyBytes = 64MB；服务端流式落盘解析，前端此处仅做体积预检）。 */
const MAX_IMPORT_BYTES = 67_108_864;

function errText(err: unknown, fallback: string): string {
  return err instanceof ApiError ? `${err.message}（错误码 ${err.code}）` : fallback;
}

export function DataView(props: {
  notify: (kind: 'ok' | 'error', text: string) => void;
  onDataChanged: () => void;
}): React.JSX.Element {
  const [exporting, setExporting] = useState(false);
  const [imp, setImp] = useState<ImportPhase>({ kind: 'idle' });
  const [backups, setBackups] = useState<BackupInfoDto[]>([]);
  const [backupsError, setBackupsError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [restore, setRestore] = useState<RestorePhase>({ kind: 'idle' });
  const [restoreConfirmOpen, setRestoreConfirmOpen] = useState(false);
  const [prune, setPrune] = useState<PrunePhase>({ kind: 'idle' });
  const fileRef = useRef<HTMLInputElement | null>(null);
  const importHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const restoreHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const pruneHeadingRef = useRef<HTMLHeadingElement | null>(null);

  const loadBackups = async (): Promise<void> => {
    try {
      setBackups(await api.listBackups());
      setBackupsError(null);
    } catch (err) {
      setBackupsError(errText(err, '备份列表加载失败'));
    }
  };

  useEffect(() => {
    void loadBackups();
  }, []);

  useEffect(() => {
    if (imp.kind === 'previewed') importHeadingRef.current?.focus();
  }, [imp.kind]);
  useEffect(() => {
    if (restore.kind === 'previewed') restoreHeadingRef.current?.focus();
  }, [restore.kind]);
  useEffect(() => {
    if (prune.kind === 'previewed') pruneHeadingRef.current?.focus();
  }, [prune.kind]);

  // ---------- 导出 ----------
  const doExport = async (): Promise<void> => {
    setExporting(true);
    try {
      const doc = await api.exportData();
      const blob = new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `pkms-export-${new Date(doc.exportedAt).toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      props.notify('ok', `已导出 ${doc.counts.notes} 篇笔记、${doc.counts.tags} 个标签`);
    } catch (err) {
      props.notify('error', errText(err, '导出失败'));
    } finally {
      setExporting(false);
    }
  };

  // ---------- 导入 ----------
  const onFileChosen = async (file: File): Promise<void> => {
    if (file.size > MAX_IMPORT_BYTES) {
      setImp({ kind: 'error', message: `文件过大（${file.size} 字节），上限为 ${MAX_IMPORT_BYTES} 字节` });
      return;
    }
    setImp({ kind: 'previewing' });
    let doc: ExportDocumentDto;
    try {
      doc = JSON.parse(await file.text()) as ExportDocumentDto;
    } catch {
      setImp({ kind: 'error', message: '文件不是有效的 JSON，无法导入' });
      return;
    }
    try {
      const preview = await api.importPreview(doc);
      setImp({ kind: 'previewed', doc, token: preview.token, expiresAt: preview.expiresAt, summary: preview.summary });
    } catch (err) {
      setImp({ kind: 'error', message: errText(err, '导入预览失败') });
    }
  };

  const applyImport = async (): Promise<void> => {
    if (imp.kind !== 'previewed') return;
    const { doc, token, summary } = imp;
    setImp({ kind: 'applying', doc, token, summary });
    try {
      const result = await api.importApply(token, doc);
      setImp({ kind: 'done', ...result });
      props.notify('ok', `导入完成：新增 ${result.added}、覆盖 ${result.overwritten}、跳过 ${result.skipped}`);
      props.onDataChanged();
    } catch (err) {
      if (err instanceof ApiError && (err.code === 'PREVIEW_EXPIRED' || err.code === 'CONFLICT')) {
        setImp({ kind: 'expired', message: err.message });
      } else {
        setImp({ kind: 'error', message: errText(err, '导入失败，数据库未发生变化') });
      }
    }
  };

  // ---------- 备份 ----------
  const doCreateBackup = async (): Promise<void> => {
    setCreating(true);
    try {
      const created: BackupCreatedDto = await api.createBackup();
      props.notify('ok', `备份已创建：${created.name}（${created.notes} 篇笔记）`);
      await loadBackups();
    } catch (err) {
      props.notify('error', errText(err, '备份创建失败'));
    } finally {
      setCreating(false);
    }
  };

  // ---------- 备份保留清理（两阶段；取消零副作用，绝不自动删除） ----------
  const startPrunePreview = async (): Promise<void> => {
    setPrune({ kind: 'previewing' });
    try {
      const preview = await api.prunePreview();
      setPrune({ kind: 'previewed', token: preview.token, expiresAt: preview.expiresAt, plan: preview.plan });
    } catch (err) {
      setPrune({ kind: 'error', message: errText(err, '清理预览失败') });
    }
  };

  const applyPrune = async (): Promise<void> => {
    if (prune.kind !== 'previewed') return;
    const { token, plan } = prune;
    setPrune({ kind: 'applying', plan });
    try {
      const result = await api.pruneApply(token);
      setPrune({ kind: 'done', deleted: result.deleted, freedBytes: result.freedBytes });
      props.notify('ok', `已清理 ${result.deleted.length} 份旧备份，释放 ${(result.freedBytes / 1024).toFixed(1)} KB`);
      props.onDataChanged();
      await loadBackups();
    } catch (err) {
      if (err instanceof ApiError && (err.code === 'PREVIEW_EXPIRED' || err.code === 'CONFLICT')) {
        setPrune({ kind: 'expired', message: err.message });
      } else {
        setPrune({ kind: 'error', message: errText(err, '清理失败，未删除任何备份') });
      }
    }
  };

  // ---------- 恢复 ----------
  const startRestorePreview = async (name: string): Promise<void> => {
    setRestore({ kind: 'previewing', name });
    try {
      const preview = await api.restorePreview(name);
      setRestore({ kind: 'previewed', name, token: preview.token, expiresAt: preview.expiresAt, summary: preview.summary });
    } catch (err) {
      setRestore({ kind: 'error', message: errText(err, '恢复预览失败') });
    }
  };

  const applyRestore = async (): Promise<void> => {
    if (restore.kind !== 'previewed') return;
    const { name, token, summary } = restore;
    setRestoreConfirmOpen(false);
    setRestore({ kind: 'applying', name, summary });
    try {
      const result = await api.restoreApply(token, name);
      setRestore({ kind: 'done', name, restoredNotes: result.restoredNotes, safetyBackup: result.safetyBackup });
      props.notify('ok', `已从备份恢复 ${result.restoredNotes} 篇笔记；恢复前的当前数据已另存为 ${result.safetyBackup}`);
      props.onDataChanged();
      await loadBackups();
    } catch (err) {
      if (err instanceof ApiError && (err.code === 'PREVIEW_EXPIRED' || err.code === 'CONFLICT')) {
        setRestore({ kind: 'expired', message: err.message });
      } else {
        setRestore({ kind: 'error', message: errText(err, '恢复失败，当前数据未发生变化') });
      }
    }
  };

  return (
    <div className="data-view">
      <section aria-labelledby="export-heading">
        <h2 id="export-heading">导出</h2>
        <p className="hint">把全部笔记与标签导出为版本化 JSON 文件（含校验和），可用于迁移或留存。</p>
        <button type="button" className="btn-primary" disabled={exporting} onClick={() => void doExport()}>
          {exporting ? '正在导出…' : '导出数据'}
        </button>
      </section>

      <section aria-labelledby="import-heading">
        <h2 id="import-heading">导入</h2>
        <p className="hint">选择导出的 JSON 文件后先预览影响（新增/覆盖/跳过），确认后才真正写入；取消不会改变任何数据。</p>
        <div className="field">
          <label htmlFor="import-file">选择导入文件</label>
          <input
            id="import-file"
            ref={fileRef}
            type="file"
            accept=".json,application/json"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f !== undefined) void onFileChosen(f);
              e.target.value = '';
            }}
          />
        </div>
        <div aria-live="polite">
          {imp.kind === 'previewing' ? <p>正在校验文件并生成预览…</p> : null}
          {imp.kind === 'error' ? (
            <p className="field-error" role="alert">
              ⚠ {imp.message}
            </p>
          ) : null}
          {imp.kind === 'expired' ? (
            <div className="error-card" role="alert">
              <p>⚠ {imp.message}。请重新选择文件生成新预览。</p>
              <button type="button" onClick={() => setImp({ kind: 'idle' })}>
                知道了
              </button>
            </div>
          ) : null}
          {imp.kind === 'cancelled' ? <p role="status">已取消导入，数据未发生变化。</p> : null}
          {imp.kind === 'done' ? (
            <p role="status">
              ✓ 导入完成：新增 {imp.added} 篇、覆盖 {imp.overwritten} 篇、跳过 {imp.skipped} 篇。
            </p>
          ) : null}
        </div>
        {(imp.kind === 'previewed' || imp.kind === 'applying') ? (
          <div className="preview-card">
            <h3 tabIndex={-1} ref={importHeadingRef}>
              导入预览（尚未写入）
            </h3>
            <ul>
              <li>文件内容：{imp.summary.notesTotal} 篇笔记、{imp.summary.tagsTotal} 个标签</li>
              <li>将新增 {imp.summary.add} 篇、覆盖 {imp.summary.overwrite} 篇、跳过（内容相同）{imp.summary.skip} 篇</li>
              <li>标签：将新建 {imp.summary.tagsAdd} 个、复用已有 {imp.summary.tagsReuse} 个</li>
              <li>预览有效期至 {new Date(imp.kind === 'previewed' ? imp.expiresAt : 0).toLocaleTimeString('zh-CN')}，过期需重新预览</li>
            </ul>
            {imp.summary.titles.length > 0 ? (
              <>
                <p>将写入的笔记（前 {imp.summary.titles.length} 篇）：</p>
                <ul>
                  {imp.summary.titles.map((t, i) => (
                    <li key={i}>{t}</li>
                  ))}
                </ul>
              </>
            ) : null}
            <div className="dialog-actions">
              <button type="button" disabled={imp.kind === 'applying'} onClick={() => setImp({ kind: 'cancelled' })}>
                取消导入
              </button>
              <button type="button" className="btn-primary" disabled={imp.kind === 'applying'} onClick={() => void applyImport()}>
                {imp.kind === 'applying' ? '正在导入…' : '确认导入'}
              </button>
            </div>
          </div>
        ) : null}
      </section>

      <section aria-labelledby="backup-heading">
        <h2 id="backup-heading">备份与恢复</h2>
        <p className="hint">备份是数据库的完整副本，保存在本机备份目录。恢复会用备份内容替换当前全部笔记与标签，恢复前会自动再备份一次当前数据。</p>
        <button type="button" className="btn-primary" disabled={creating} onClick={() => void doCreateBackup()}>
          {creating ? '正在创建…' : '创建备份'}
        </button>
        {backupsError !== null ? (
          <p className="field-error" role="alert">
            ⚠ {backupsError}
          </p>
        ) : null}
        {backups.length === 0 ? (
          <p>暂无备份</p>
        ) : (
          <ul className="backup-list" aria-label="备份列表">
            {backups.map((b) => (
              <li key={b.name} className="backup-item">
                <span>{b.name}</span>
                <span className="note-item-meta">
                  {new Date(b.createdAt).toLocaleString('zh-CN')} · {(b.sizeBytes / 1024).toFixed(1)} KB
                </span>
                <button
                  type="button"
                  disabled={restore.kind === 'previewing' || restore.kind === 'applying'}
                  onClick={() => void startRestorePreview(b.name)}
                >
                  恢复此备份
                </button>
              </li>
            ))}
          </ul>
        )}

        <p className="hint">
          备份保留策略：手动备份保留最近 10 份、恢复前安全备份保留最近 5 份（迁移备份不受此策略影响）。
          超限备份不会自动删除——先预览将清理的清单，确认后才执行；预览后备份集合有变化会拒绝执行，请重新预览。
        </p>
        <button
          type="button"
          disabled={backups.length === 0 || prune.kind === 'previewing' || prune.kind === 'applying'}
          onClick={() => void startPrunePreview()}
        >
          {prune.kind === 'previewing' ? '正在生成清理预览…' : '预览清理旧备份'}
        </button>
        <div aria-live="polite">
          {prune.kind === 'error' ? (
            <p className="field-error" role="alert">
              ⚠ {prune.message}
            </p>
          ) : null}
          {prune.kind === 'expired' ? (
            <div className="error-card" role="alert">
              <p>⚠ {prune.message}。未删除任何备份，请重新预览。</p>
              <button type="button" onClick={() => setPrune({ kind: 'idle' })}>
                知道了
              </button>
            </div>
          ) : null}
          {prune.kind === 'cancelled' ? <p role="status">已取消清理，未删除任何备份。</p> : null}
          {prune.kind === 'done' ? (
            <p role="status">
              ✓ 已清理 {prune.deleted.length} 份旧备份，释放 {(prune.freedBytes / 1024).toFixed(1)} KB。
            </p>
          ) : null}
        </div>
        {(prune.kind === 'previewed' || prune.kind === 'applying') ? (
          <div className="preview-card">
            <h3 tabIndex={-1} ref={pruneHeadingRef}>
              清理预览（尚未删除）
            </h3>
            {prune.plan.delete.length === 0 ? (
              <p>当前备份数未超过保留上限，没有需要清理的备份。</p>
            ) : (
              <>
                <p>将删除以下 {prune.plan.delete.length} 份备份，共释放 {(prune.plan.freedBytes / 1024).toFixed(1)} KB：</p>
                <ul>
                  {prune.plan.delete.map((b) => (
                    <li key={b.name}>
                      {b.name}（{(b.sizeBytes / 1024).toFixed(1)} KB）
                    </li>
                  ))}
                </ul>
              </>
            )}
            <p>将保留 {prune.plan.keep.length} 份备份{prune.plan.unmanaged > 0 ? `；另有 ${prune.plan.unmanaged} 份迁移备份不受此策略影响` : ''}。</p>
            <div className="dialog-actions">
              <button type="button" disabled={prune.kind === 'applying'} onClick={() => setPrune({ kind: 'cancelled' })}>
                取消清理
              </button>
              <button
                type="button"
                className="btn-danger"
                disabled={prune.kind === 'applying' || prune.plan.delete.length === 0}
                onClick={() => void applyPrune()}
              >
                {prune.kind === 'applying' ? '正在清理…' : `确认清理（删除 ${prune.plan.delete.length} 份）`}
              </button>
            </div>
          </div>
        ) : null}

        <div aria-live="polite">
          {restore.kind === 'previewing' ? <p>正在读取备份并生成预览…</p> : null}
          {restore.kind === 'error' ? (
            <p className="field-error" role="alert">
              ⚠ {restore.message}
            </p>
          ) : null}
          {restore.kind === 'expired' ? (
            <div className="error-card" role="alert">
              <p>⚠ {restore.message}。请重新发起恢复预览。</p>
              <button type="button" onClick={() => setRestore({ kind: 'idle' })}>
                知道了
              </button>
            </div>
          ) : null}
          {restore.kind === 'cancelled' ? <p role="status">已取消恢复，数据未发生变化。</p> : null}
          {restore.kind === 'done' ? (
            <p role="status">
              ✓ 已从「{restore.name}」恢复 {restore.restoredNotes} 篇笔记；恢复前的当前数据已存为备份「{restore.safetyBackup}」，如需反悔可再从它恢复。
            </p>
          ) : null}
        </div>

        {(restore.kind === 'previewed' || restore.kind === 'applying') ? (
          <div className="preview-card">
            <h3 tabIndex={-1} ref={restoreHeadingRef}>
              恢复预览（尚未执行）
            </h3>
            <ul>
              <li>备份「{restore.summary.backup.name}」：{restore.summary.backup.notes} 篇笔记、{restore.summary.backup.tags} 个标签（数据库 v{restore.summary.backup.schemaVersion}）</li>
              <li>当前数据：{restore.summary.current.notes} 篇笔记、{restore.summary.current.tags} 个标签——恢复后将被备份内容整体替换</li>
              <li>执行恢复前，系统会自动把当前数据另存为一份新备份，可用于反悔</li>
            </ul>
            <div className="dialog-actions">
              <button type="button" disabled={restore.kind === 'applying'} onClick={() => setRestore({ kind: 'cancelled' })}>
                取消恢复
              </button>
              <button
                type="button"
                className="btn-danger"
                disabled={restore.kind === 'applying'}
                onClick={() => setRestoreConfirmOpen(true)}
              >
                {restore.kind === 'applying' ? '正在恢复…' : '恢复备份…'}
              </button>
            </div>
          </div>
        ) : null}

        <ConfirmDialog
          open={restoreConfirmOpen && restore.kind === 'previewed'}
          title="确认恢复备份？"
          confirmLabel="确认恢复"
          danger
          onConfirm={() => void applyRestore()}
          onCancel={() => setRestoreConfirmOpen(false)}
        >
          <p>
            当前全部笔记与标签将被备份
            {restore.kind === 'previewed' ? `「${restore.summary.backup.name}」` : ''}的内容替换。
            恢复前会自动备份当前数据，之后仍可反悔。
          </p>
        </ConfirmDialog>
      </section>
    </div>
  );
}
