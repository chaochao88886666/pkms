/**
 * 进程入口：能力探针 → 打开数据库 → 迁移 → 完整性检查 → 构建路由 →
 * 端口策略 → 监听 127.0.0.1 → 优雅停机。
 * 数据库路径：环境变量 PKMS_DB_PATH 覆盖，默认 <项目根>/data/pkms.db（仅本项目数据）。
 * 最终绑定地址与端口输出到 stdout（T1：顺延必须告知，不静默）。
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildRouter } from '../api/routes.js';
import { integrityCheck, openDatabase } from '../db/connection.js';
import { MigrationError, runMigrations } from '../db/migrations.js';
import { probeCapabilities } from '../db/probe.js';
import { AuditService } from '../services/auditService.js';
import { DataService } from '../services/dataService.js';
import { PreviewTokens } from '../services/previewTokens.js';
import { NotesService } from '../services/notesService.js';
import { SearchService } from '../services/searchService.js';
import { TagsService } from '../services/tagsService.js';
import { BIND_HOST, DEFAULT_PORT } from '../shared/constants.js';
import { createHttpApp } from './http.js';
import { parseEnvPort, PortConfigError, PortInUseError, resolvePort } from './port.js';
import { RateLimiter } from './rateLimit.js';

/** 限流阈值可用环境变量调高（压测/特殊部署）；不设或非法 → 默认阈值，不提供关闭开关。 */
function rateLimiterFromEnv(): RateLimiter {
  const pos = (raw: string | undefined): number | undefined => {
    if (raw === undefined) return undefined;
    const n = Number(raw);
    return Number.isInteger(n) && n > 0 ? n : undefined;
  };
  const mutationLimit = pos(process.env['PKMS_RATE_MUTATION_LIMIT']);
  const totalLimit = pos(process.env['PKMS_RATE_TOTAL_LIMIT']);
  return new RateLimiter({
    ...(mutationLimit !== undefined ? { mutationLimit } : {}),
    ...(totalLimit !== undefined ? { totalLimit } : {}),
  });
}

async function main(): Promise<void> {
  const caps = probeCapabilities();
  if (!caps.ok) {
    console.error(
      `PKMS 启动失败：SQLite 能力探针未通过（version=${caps.sqliteVersion}, fts5=${caps.fts5}, wal=${caps.wal}）`,
    );
    process.exit(1);
  }

  const here = dirname(fileURLToPath(import.meta.url));
  const projectRoot = join(here, '..', '..', '..');
  const webDir = join(projectRoot, 'dist', 'web');
  const dbPath = process.env['PKMS_DB_PATH'] ?? join(projectRoot, 'data', 'pkms.db');

  const db = openDatabase({ path: dbPath });
  try {
    const migration = runMigrations(db, { dbPath });
    if (migration.applied.length > 0) {
      console.log(`PKMS 已应用迁移：${migration.applied.join(', ')}（当前 schema v${migration.currentVersion}）`);
      if (migration.backupPath !== null) {
        console.log(`PKMS 迁移前备份：${migration.backupPath}`);
      }
    }
    const integrity = integrityCheck(db);
    if (integrity !== 'ok') {
      console.error('PKMS 启动失败：数据库完整性检查未通过，请从备份恢复');
      process.exit(1);
    }
  } catch (err) {
    if (err instanceof MigrationError) {
      console.error(`PKMS 启动失败：${err.message}`);
      db.close();
      process.exit(1);
    }
    throw err;
  }

  const state = { boundPort: 0 };
  const router = buildRouter({
    notes: new NotesService(db),
    tags: new TagsService(db),
    search: new SearchService(db),
    audit: new AuditService(db),
    data: new DataService(db, {
      backupsDir: join(dirname(dbPath), 'backups'),
      tokens: new PreviewTokens(),
    }),
    health: () => ({
      status: 'ok',
      sqliteVersion: caps.sqliteVersion,
      fts5: caps.fts5,
      wal: caps.wal,
      port: state.boundPort,
    }),
  });

  const envPort = parseEnvPort(process.env['PKMS_PORT']);
  const resolved = await resolvePort(envPort ?? DEFAULT_PORT, envPort === null ? 'scan' : 'exact');
  state.boundPort = resolved.port;

  const server = createHttpApp({ router, webDir, rateLimiter: rateLimiterFromEnv() });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(resolved.port, BIND_HOST, () => resolve());
  });

  if (resolved.shifted) {
    console.log(`PKMS 提示：默认端口 ${DEFAULT_PORT} 被占用，已顺延到 ${resolved.port}`);
  }
  console.log(`PKMS listening on http://${BIND_HOST}:${resolved.port}（数据库：${dbPath}）`);

  const shutdown = (signal: string): void => {
    console.log(`PKMS 收到 ${signal}，正在关闭…`);
    server.close(() => {
      db.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err: unknown) => {
  if (err instanceof PortInUseError || err instanceof PortConfigError) {
    console.error(`PKMS 启动失败：${err.message}`);
    process.exit(1);
  }
  console.error('PKMS 启动失败：未知错误');
  process.exit(1);
});
