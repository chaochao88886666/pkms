/**
 * 本地草稿箱（docs/05 §5.5）：localStorage 键 pkms.draft.<noteId>，
 * 存正文/标题/baseVersion/保存时刻；保存成功即清除。
 * 恢复按稳定 ID 取（编辑器按 id 直查 API，不依赖列表扫描）。
 */

export interface Draft {
  title: string;
  body: string;
  baseVersion: number;
  savedAt: number;
}

const PREFIX = 'pkms.draft.';

function key(id: number): string {
  return `${PREFIX}${id}`;
}

export function saveDraft(id: number, draft: Draft): void {
  try {
    localStorage.setItem(key(id), JSON.stringify(draft));
  } catch {
    // 存储不可用（隐私模式等）时静默：草稿是兜底而非主存储
  }
}

export function loadDraft(id: number): Draft | null {
  try {
    const raw = localStorage.getItem(key(id));
    if (raw === null) return null;
    const parsed = JSON.parse(raw) as Partial<Draft>;
    if (
      typeof parsed.title !== 'string' ||
      typeof parsed.body !== 'string' ||
      typeof parsed.baseVersion !== 'number' ||
      typeof parsed.savedAt !== 'number'
    ) {
      return null;
    }
    return parsed as Draft;
  } catch {
    return null;
  }
}

export function clearDraft(id: number): void {
  try {
    localStorage.removeItem(key(id));
  } catch {
    // 忽略
  }
}

/** 扫描草稿箱中的笔记 id（用于启动时提示有未恢复草稿）。 */
export function listDraftIds(): number[] {
  const ids: number[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k !== null && k.startsWith(PREFIX)) {
        const n = Number(k.slice(PREFIX.length));
        if (Number.isInteger(n) && n > 0) ids.push(n);
      }
    }
  } catch {
    // 忽略
  }
  return ids.sort((a, b) => a - b);
}
