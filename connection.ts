/**
 * SQLite 连接管理（架构 D1：node:sqlite；阶段 4 §4.6 的连接约定）。
 * 单连接、同步 API；生命周期由调用方持有并显式 close。
 * PRAGMA：WAL、外键开启、busy_timeout=5000、synchronous=NORMAL。
 */
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type Db = DatabaseSync;

export interface OpenOptions {
  /** 数据库文件路径；':memory:' 用于测试。 */
  path: string;
}

/** 打开（或新建）数据库并应用连接级 PRAGMA。文件库同时收紧目录/文件权限。 */
export function openDatabase(opts: OpenOptions): Db {
  const isFile = opts.path !== ':memory:';
  if (isFile) {
    const dir = dirname(opts.path);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(opts.path);
  try {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA synchronous = NORMAL');
    if (isFile) {
      try {
        chmodSync(opts.path, 0o600);
      } catch {
        // 权限收紧失败不阻断启动（个别文件系统不支持），属已知降级
      }
    }
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

/**
 * 事务边界（架构分层规则 4：事务由服务层编排）。
 * fn 内任何异常 → ROLLBACK 并原样抛出；成功 → COMMIT。
 * node:sqlite 为同步 API，fn 必须同步。
 */
export function tx<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // 已回滚或连接异常时忽略二次错误，保留原始异常
    }
    throw err;
  }
}

/**
 * 只读打开已有数据库文件（用于读取备份做恢复预览/校验）。
 * 不应用任何会写盘的 PRAGMA；文件不存在或非 SQLite 文件时抛错。
 */
export function openReadOnly(path: string): Db {
  return new DatabaseSync(path, { readOnly: true });
}

/** 完整性自检；返回 'ok' 或 SQLite 给出的异常描述（仅供日志，不进 API 响应）。 */
export function integrityCheck(db: Db): string {
  const row = db.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
  return row.integrity_check;
}
