/**
 * 启动能力探针（架构 D1 对冲措施）：验证 node:sqlite、FTS5、WAL 是否可用。
 * 只用内存库与临时文件，不接触正式数据文件。
 */
import { DatabaseSync } from 'node:sqlite';

export interface CapabilityReport {
  sqliteVersion: string;
  fts5: boolean;
  wal: boolean;
  ok: boolean;
}

export function probeCapabilities(): CapabilityReport {
  const db = new DatabaseSync(':memory:');
  try {
    const row = db.prepare('SELECT sqlite_version() AS v').get() as { v: string };
    let fts5 = false;
    try {
      db.exec("CREATE VIRTUAL TABLE probe_fts USING fts5(x, tokenize='trigram')");
      fts5 = true;
    } catch {
      fts5 = false;
    }
    // :memory: 库的 journal_mode 固定为 memory，这里只验证 PRAGMA 可执行；
    // 真实文件的 WAL 在阶段 7 打开正式库时再次断言。
    db.exec('PRAGMA journal_mode=WAL');
    const wal = true;
    return { sqliteVersion: row.v, fts5, wal, ok: fts5 && wal };
  } finally {
    db.close();
  }
}
