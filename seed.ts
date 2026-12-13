/**
 * 种子生成器（docs/04 §4.7）：只生成虚构数据，确定性 PRNG（mulberry32，种子可指定），
 * 同种子同结果；仅允许对空库执行，非空拒绝。禁止读取任何外部/真实数据。
 */
import { tx, type Db } from './connection.js';
import { insertAudit } from './auditRepo.js';
import { insertNote } from './notesRepo.js';
import { insertTag, linkNoteTag } from './tagsRepo.js';

export class SeedNotEmptyError extends Error {
  constructor() {
    super('种子只能对空库执行：当前库已有笔记或标签');
    this.name = 'SeedNotEmptyError';
  }
}

/** mulberry32：小而确定的 PRNG，仅用于虚构数据生成。 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TAG_NAMES = ['读书示例', '园艺示例', '烹饪示例', '旅行示例', '工作示例', '学习示例', '运动示例', '音乐示例'] as const;

const TITLE_TEMPLATES = [
  '虚构市散步记录',
  '示例读书笔记：如何整理卡片',
  '周末园艺试验小结',
  '虚构菜谱：番茄炖菜（示例）',
  '示例会议纪要模板',
  '学习新技能的第 {n} 天',
  '虚构山丘徒步见闻',
  '示例购物清单与预算',
  '雨天室内活动点子 {n}',
  '虚构乐队排练记录',
] as const;

const BODY_TEMPLATES = [
  '这是完全虚构的示例正文。今天在虚构市的公园里散步，天气晴好，记录下几条无关紧要的观察：长椅旁的花开得正盛，池塘里的鸭子在打盹。',
  '示例段落：本笔记用于演示搜索与分页功能。关键词包含园艺、烹饪与读书，方便验证全文检索是否命中。所有人名地名均为虚构。',
  '做法示例：先把虚构食材洗净切块，再小火慢炖。火候只是演示文本的一部分，不对应任何真实菜谱来源。',
  '纪要模板：参会者为示例甲、示例乙；议题为虚构项目的排期；结论为下周同一时间再议。以上内容纯属演示。',
  '学习记录：今天练习了示例技能的基础动作 {n} 次，感觉比昨天更稳定。计划明天继续，并把心得整理成卡片。',
] as const;

export interface SeedResult {
  notes: number;
  tags: number;
  links: number;
}

/** 生成 dev 级别种子：30 篇笔记、8 个标签、约 60 条关联，含置顶/归档/软删除各若干。 */
export function generateSeed(db: Db, opts: { seed?: number; baseTime?: number } = {}): SeedResult {
  const rand = mulberry32(opts.seed ?? 42);
  const baseTime = opts.baseTime ?? 1_700_000_000_000;

  const counts = db.prepare(
    'SELECT (SELECT COUNT(*) FROM notes) AS n, (SELECT COUNT(*) FROM tags) AS t',
  ).get() as { n: number; t: number };
  if (counts.n > 0 || counts.t > 0) throw new SeedNotEmptyError();

  return tx(db, () => {
    const tagIds: number[] = [];
    for (let i = 0; i < TAG_NAMES.length; i++) {
      const name = TAG_NAMES[i];
      if (name === undefined) continue;
      tagIds.push(insertTag(db, { name, now: baseTime + i * 1000 }));
    }

    let links = 0;
    for (let i = 0; i < 30; i++) {
      const now = baseTime + (i + 1) * 60_000 + Math.floor(rand() * 30_000);
      const titleTpl = TITLE_TEMPLATES[Math.floor(rand() * TITLE_TEMPLATES.length)] ?? '示例笔记';
      const bodyTpl = BODY_TEMPLATES[Math.floor(rand() * BODY_TEMPLATES.length)] ?? '示例正文。';
      const title = titleTpl.replace('{n}', String(i + 1));
      const body = bodyTpl.replace('{n}', String(3 + Math.floor(rand() * 20)));
      const noteId = insertNote(db, { title, body, pinned: i === 0, now });
      if (i === 1) {
        db.prepare('UPDATE notes SET archived = 1 WHERE id = ?').run(noteId);
      }
      // 每篇挂 1–3 个标签（确定性挑选）
      const tagCount = 1 + Math.floor(rand() * 3);
      const picked = new Set<number>();
      for (let k = 0; k < tagCount; k++) {
        const tagId = tagIds[Math.floor(rand() * tagIds.length)];
        if (tagId === undefined || picked.has(tagId)) continue;
        picked.add(tagId);
        linkNoteTag(db, noteId, tagId, now);
        links++;
      }
      if (i >= 28) {
        // 最后两篇预置为已软删除（回收站演示数据）
        db.prepare('UPDATE notes SET deleted_at = ? WHERE id = ?').run(now + 1000, noteId);
      }
    }

    db.prepare(
      "INSERT INTO app_meta(key, value, updated_at) VALUES ('seeded_dev', '1', ?) ON CONFLICT(key) DO UPDATE SET value='1', updated_at=excluded.updated_at",
    ).run(baseTime);
    insertAudit(db, {
      action: 'data.import',
      entityType: 'data',
      meta: { seeded_notes: 30, seeded_tags: TAG_NAMES.length },
      now: baseTime,
    });
    return { notes: 30, tags: TAG_NAMES.length, links };
  });
}
