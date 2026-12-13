/**
 * 性能基线数据生成（阶段 10）：固定种子 PRNG 生成 20,000 篇虚构笔记，
 * 分布参数写死在本文件，任何机器上可复现同一数据集。
 * 只写调用方给定的临时数据库路径，绝不接触项目 data/ 目录。
 */
import { openDatabase } from '../dist/server/db/connection.js';
import { runMigrations } from '../dist/server/db/migrations.js';

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TOPICS = ['知识管理', '季度复盘', '读书笔记', '项目计划', '旅行见闻', '菜谱整理', '健身记录', '读书摘录', '会议纪要', '灵感收集', '学习心得', '工作日志', '理财规划', '园艺日记', '摄影技巧', '编程练习', '语言学习', '音乐欣赏', '电影评论', '家居改造'];
const SENTENCES = [
  '今天整理了关于知识管理的若干想法，重点是把零散信息串成体系。',
  '季度复盘时发现，持续记录比偶尔爆发更重要。',
  '这本书的核心观点是：注意力是最稀缺的资源。',
  '项目计划需要拆成每周可交付的小步。',
  '旅行见闻：山里的空气很好，当地人也很热情。',
  '菜谱整理：先把常用的十道菜练熟。',
  '健身记录：深蹲五组，状态不错。',
  '会议纪要：结论有三条，待办已经分配。',
  '灵感收集：把想法先写下来，不评判。',
  '学习心得：费曼技巧确实有效，讲不明白就是没学懂。',
  '工作日志：今天主要处理了积压的邮件。',
  '理财规划：应急金保持六个月开支。',
];

export const PERF_SPEC = {
  seed: 20261207,
  notes: 20_000,
  tags: 40,
  commonTerm: '知识管理',
  commonRatio: 0.3,
  rareTerm: '稀有词元麒麟',
  rareCount: 5,
  midTerm: '季度复盘',
  midRatio: 0.05,
  pinnedRatio: 0.05,
  archivedRatio: 0.1,
  deletedRatio: 0.05,
};

export function generatePerfDb(dbPath) {
  const rand = mulberry32(PERF_SPEC.seed);
  const db = openDatabase({ path: dbPath });
  runMigrations(db, { dbPath });
  const baseTs = 1_700_000_000_000;
  const span = 2 * 365 * 24 * 3600 * 1000;
  db.exec('BEGIN IMMEDIATE');
  try {
    const insTag = db.prepare('INSERT INTO tags(id, name, color, created_at, updated_at) VALUES (?, ?, NULL, ?, ?)');
    for (let i = 1; i <= PERF_SPEC.tags; i++) {
      insTag.run(i, `虚构标签${i}`, baseTs, baseTs);
    }
    const insNote = db.prepare(
      'INSERT INTO notes(id, title, body, pinned, archived, version, created_at, updated_at, deleted_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)',
    );
    const insLink = db.prepare('INSERT INTO note_tags(note_id, tag_id, created_at) VALUES (?, ?, ?)');
    let rareLeft = PERF_SPEC.rareCount;
    for (let id = 1; id <= PERF_SPEC.notes; id++) {
      const topic = TOPICS[Math.floor(rand() * TOPICS.length)];
      const title = `${topic} 第${id}篇`;
      const sentenceCount = 4 + Math.floor(rand() * 24);
      const parts = [];
      for (let s = 0; s < sentenceCount; s++) {
        parts.push(SENTENCES[Math.floor(rand() * SENTENCES.length)]);
      }
      let body = parts.join('');
      if (rand() < PERF_SPEC.commonRatio) body += '这篇与知识管理有关，需要纳入知识管理体系。';
      if (rand() < PERF_SPEC.midRatio) body += '附：季度复盘要点若干。';
      if (rareLeft > 0 && id % 4000 === 0) {
        body += `特别记录：${PERF_SPEC.rareTerm}出现了。`;
        rareLeft--;
      }
      const ts = baseTs + Math.floor(rand() * span);
      const pinned = rand() < PERF_SPEC.pinnedRatio ? 1 : 0;
      const archived = rand() < PERF_SPEC.archivedRatio ? 1 : 0;
      const deletedAt = rand() < PERF_SPEC.deletedRatio ? ts + 1000 : null;
      insNote.run(id, title, body, pinned, archived, ts, ts, deletedAt);
      const tagCount = Math.floor(rand() * 4);
      const used = new Set();
      for (let t = 0; t < tagCount; t++) {
        const tagId = 1 + Math.floor(rand() * PERF_SPEC.tags);
        if (used.has(tagId)) continue;
        used.add(tagId);
        insLink.run(id, tagId, ts);
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  const counts = {
    notes: db.prepare('SELECT COUNT(*) AS c FROM notes').get().c,
    alive: db.prepare('SELECT COUNT(*) AS c FROM notes WHERE deleted_at IS NULL').get().c,
    tags: db.prepare('SELECT COUNT(*) AS c FROM tags').get().c,
    links: db.prepare('SELECT COUNT(*) AS c FROM note_tags').get().c,
    ftsRows: db.prepare('SELECT COUNT(*) AS c FROM notes_fts').get().c,
  };
  const sizes = {
    dbstatTotal: db.prepare("SELECT COALESCE(SUM(pgsize),0) AS s FROM dbstat").get().s,
    ftsShadow: db.prepare("SELECT COALESCE(SUM(pgsize),0) AS s FROM dbstat WHERE name LIKE 'notes_fts%'").get().s,
    notesTable: db.prepare("SELECT COALESCE(SUM(pgsize),0) AS s FROM dbstat WHERE name = 'notes'").get().s,
  };
  db.close();
  return { counts, sizes };
}
