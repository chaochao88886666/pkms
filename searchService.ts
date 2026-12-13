/**
 * 搜索服务（架构 D5）：
 * - 规范化后 ≥3 字符（或多关键词）→ FTS5 trigram MATCH，多词 AND，短语转义防注入；
 * - <3 字符单关键词 → 标题 LIKE 回退（参数化，通配符转义）；
 * 两条路径都过滤已删除记录；FTS 路径按 rank 游标分页，LIKE 路径按列表游标分页。
 */
import type { Db } from '../db/connection.js';
import { searchFts, searchLikeMulti, searchTitleLike } from '../db/notesRepo.js';
import { tagsForNotes } from '../db/tagsRepo.js';
import { encodeCursor, type ListCursor, type SearchCursor } from '../shared/cursor.js';
import { noteToDto, type SearchHitDto } from './dto.js';
import type { Page } from './notesService.js';

export class SearchService {
  constructor(private readonly db: Db) {}

  search(opts: {
    q: string;
    limit: number;
    ftsCursor: SearchCursor | null;
    listCursor: ListCursor | null;
  }): Page<SearchHitDto> & { mode: 'fts' | 'title' } {
    const terms = opts.q.split(/\s+/).filter((t) => t.length > 0);
    // trigram 对 <3 字词无 token：长词走 FTS，短词转 LIKE 行内过滤（多词 AND 语义不变）
    const longTerms = terms.filter((t) => t.length >= 3);
    const shortTerms = terms.filter((t) => t.length < 3);
    const useFts = longTerms.length > 0;

    if (useFts) {
      // 每个长词作为短语字面量：内部双引号翻倍转义，杜绝 FTS 语法注入
      const matchExpr = longTerms.map((t) => `"${t.replaceAll('"', '""')}"`).join(' AND ');
      const rows = searchFts(
        this.db,
        matchExpr,
        opts.ftsCursor === null ? null : { rank: opts.ftsCursor.rank, id: opts.ftsCursor.id },
        opts.limit + 1,
        shortTerms.map((t) => likePattern(t)),
      );
      const hasMore = rows.length > opts.limit;
      const pageRows = hasMore ? rows.slice(0, opts.limit) : rows;
      const tagMap = tagsForNotes(
        this.db,
        pageRows.map((r) => r.id),
      );
      const items = pageRows.map((r) => ({
        ...noteToDto(r, tagMap.get(r.id) ?? []),
        snippet: r.snippet,
      }));
      const last = pageRows[pageRows.length - 1];
      return {
        items,
        nextCursor:
          hasMore && last !== undefined
            ? encodeCursor({ kind: 'search', rank: last.rank, id: last.id })
            : null,
        mode: 'fts',
      };
    }

    // 全短词回退：多词走 (标题 OR 正文) LIKE 的 AND；单词维持 D5 的标题匹配
    if (terms.length > 1) {
      const rows = searchLikeMulti(
        this.db,
        terms.map((t) => likePattern(t)),
        opts.listCursor === null
          ? null
          : {
              pinned: opts.listCursor.pinned,
              updatedAt: opts.listCursor.updatedAt,
              id: opts.listCursor.id,
            },
        opts.limit + 1,
      );
      return this.likePage(rows, opts.limit);
    }
    const term = terms[0] ?? '';
    const pattern = likePattern(term);
    const rows = searchTitleLike(
      this.db,
      pattern,
      opts.listCursor === null
        ? null
        : {
            pinned: opts.listCursor.pinned,
            updatedAt: opts.listCursor.updatedAt,
            id: opts.listCursor.id,
          },
      opts.limit + 1,
    );
    return this.likePage(rows, opts.limit);
  }

  /** LIKE 路径的统一分页组装（无 rank，snippet 为空）。 */
  private likePage(
    rows: import('../db/notesRepo.js').NoteRow[],
    limit: number,
  ): Page<SearchHitDto> & { mode: 'title' } {
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const tagMap = tagsForNotes(
      this.db,
      pageRows.map((r) => r.id),
    );
    const items = pageRows.map((r) => ({ ...noteToDto(r, tagMap.get(r.id) ?? []), snippet: '' }));
    const last = pageRows[pageRows.length - 1];
    return {
      items,
      nextCursor:
        hasMore && last !== undefined
          ? encodeCursor({
              kind: 'list',
              pinned: last.pinned,
              updatedAt: last.updated_at,
              id: last.id,
            })
          : null,
      mode: 'title',
    };
  }
}

/** 把任意词转成 LIKE 字面量模式：% _ \ 全部转义。 */
function likePattern(term: string): string {
  return `%${term.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')}%`;
}
