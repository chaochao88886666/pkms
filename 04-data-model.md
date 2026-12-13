# 阶段 4：数据模型、SQLite Schema、迁移策略与种子数据规范

> 阶段 4 完成日期：2026-12-07。本阶段只做设计：本文档给出完整 DDL 作为**设计基线**，
> 迁移器与应用代码在阶段 6/7 实现，届时 DDL 以代码内迁移为准并与本文档逐字核对。
> 上游依据：`docs/02-requirements-and-acceptance.md`、`docs/03-architecture.md`（D1/D2/D5）。

## 4.1 实体与关系总览

```
tags ──┐
       │  note_tags (多对多, 复合主键, 双向外键 CASCADE)
notes ─┘
  │
  ├── notes_fts   FTS5 外部内容表, 与 notes 1:1 (content_rowid = notes.id), 触发器同步
  └── audit_log   弱关联: (entity_type, entity_id) 多态引用, 无外键 (见 §4.5 取舍)

schema_migrations  独立: 迁移版本账本
app_meta           独立: 键值表 (应用级标记, 如 seeded 标记、安装 id)
```

实体清单：笔记 Note、标签 Tag、笔记-标签关联 NoteTag、全文索引 NoteFTS、
审计记录 AuditEntry、迁移账本 Migration、应用元数据 AppMeta。共 7 个存储对象（5 表 + 1 FTS 虚拟表 + 触发器组）。

## 4.2 通用约定

| 约定 | 规则 | 理由 |
|---|---|---|
| 主键 | `INTEGER PRIMARY KEY AUTOINCREMENT` | 与 FTS5 `content_rowid` 天然对齐；游标分页需要稳定单调的 `id`（D2）；AUTOINCREMENT 防 id 复用导致审计引用错位 |
| 时间 | 一律 `INTEGER` 存 Unix 毫秒（UTC），由应用层写入 | 可排序、可做游标、免时区解析；展示层再格式化 |
| 布尔 | `INTEGER NOT NULL DEFAULT 0 CHECK (x IN (0,1))` | SQLite 无原生布尔 |
| 文本上限 | 与阶段 3 §3.7 一致，并用 `CHECK (length(...))` 在库层兜底 | API 校验是第一道，库约束是最后一道（纵深防御） |
| 软删除 | `notes.deleted_at INTEGER NULL`，NULL = 未删除 | 回收站/恢复（AC-F3）；查询一律显式带 `deleted_at IS NULL` 条件 |
| 外键 | 连接时 `PRAGMA foreign_keys = ON`；关联表用 `ON DELETE CASCADE` | 防孤儿关联（AC-F5） |
| 命名 | 表名复数 snake_case；索引 `idx_<表>_<列>`；触发器 `trg_<表>_<时机>` | 审查一致性 |

## 4.3 完整 Schema（设计基线 DDL，迁移 v1）

```sql
-- ===== 迁移账本 =====
CREATE TABLE schema_migrations (
  version    INTEGER PRIMARY KEY,               -- 迁移序号, 从 1 递增, 不复用
  name       TEXT    NOT NULL,                  -- 如 'init'
  checksum   TEXT    NOT NULL,                  -- 该迁移 SQL 的 SHA-256 (hex)
  applied_at INTEGER NOT NULL                   -- Unix 毫秒
);

-- ===== 应用元数据 =====
CREATE TABLE app_meta (
  key        TEXT PRIMARY KEY,                  -- 如 'seeded_dev', 'install_id'
  value      TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- ===== 笔记 =====
CREATE TABLE notes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  title      TEXT    NOT NULL DEFAULT ''        CHECK (length(title) <= 200),
  body       TEXT    NOT NULL DEFAULT ''        CHECK (length(body)  <= 100000),
  pinned     INTEGER NOT NULL DEFAULT 0         CHECK (pinned   IN (0,1)),
  archived   INTEGER NOT NULL DEFAULT 0         CHECK (archived IN (0,1)),
  version    INTEGER NOT NULL DEFAULT 1         CHECK (version >= 1),   -- 乐观锁 (D2)
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER NULL,                                            -- 软删除标记
  CHECK (updated_at >= created_at)
);

-- ===== 标签 =====
CREATE TABLE tags (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT    NOT NULL                   CHECK (length(name) BETWEEN 1 AND 50),
  color      TEXT    NULL                       CHECK (color IS NULL OR color GLOB '#[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]'),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
-- 标签名唯一: 去首尾空格后、拉丁字母不分大小写唯一 (中文不受 NOCASE 影响)
CREATE UNIQUE INDEX idx_tags_name_unique ON tags (name COLLATE NOCASE);

-- ===== 笔记-标签关联 =====
CREATE TABLE note_tags (
  note_id    INTEGER NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  tag_id     INTEGER NOT NULL REFERENCES tags(id)  ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (note_id, tag_id)
);

-- ===== 审计记录 (仅元数据, 不含正文, 见阶段 3 §3.6) =====
CREATE TABLE audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ts          INTEGER NOT NULL,                       -- Unix 毫秒
  action      TEXT    NOT NULL,                       -- 枚举见 §4.5
  entity_type TEXT    NOT NULL,                       -- 'note' | 'tag' | 'data'
  entity_id   INTEGER NULL,                           -- data 类操作可为空
  meta        TEXT    NULL CHECK (meta IS NULL OR length(meta) <= 2000)  -- JSON, 白名单字段
);

-- ===== 全文索引 (FTS5 外部内容表, trigram, D5) =====
CREATE VIRTUAL TABLE notes_fts USING fts5(
  title, body,
  content = 'notes',
  content_rowid = 'id',
  tokenize = 'trigram'
);

-- FTS 同步触发器组
CREATE TRIGGER trg_notes_fts_ai AFTER INSERT ON notes BEGIN
  INSERT INTO notes_fts(rowid, title, body) VALUES (new.id, new.title, new.body);
END;
CREATE TRIGGER trg_notes_fts_ad AFTER DELETE ON notes BEGIN
  INSERT INTO notes_fts(notes_fts, rowid, title, body)
  VALUES ('delete', old.id, old.title, old.body);
END;
CREATE TRIGGER trg_notes_fts_au AFTER UPDATE OF title, body ON notes BEGIN
  INSERT INTO notes_fts(notes_fts, rowid, title, body)
  VALUES ('delete', old.id, old.title, old.body);
  INSERT INTO notes_fts(rowid, title, body) VALUES (new.id, new.title, new.body);
END;
```

### 索引清单（v1）

| 索引 | 定义 | 服务的查询 |
|---|---|---|
| `idx_notes_list` | `notes(deleted_at, pinned DESC, updated_at DESC, id DESC)` | 主列表游标分页（未删、置顶优先、时间倒序） |
| `idx_notes_trash` | `notes(deleted_at DESC, id DESC) WHERE deleted_at IS NOT NULL` | 回收站列表（部分索引） |
| `idx_note_tags_tag` | `note_tags(tag_id, note_id)` | 按标签筛选笔记（复合主键已覆盖 note→tag 方向） |
| `idx_audit_ts` | `audit_log(ts DESC, id DESC)` | 审计游标分页 |
| `idx_tags_name_unique` | 见上（唯一索引） | 标签查重 + 按名查找 |

> 刻意不建的索引：`notes(title)` 普通索引（短词回退走 `LIKE 'x%'` 前缀时可用 `idx_notes_list` 之外的全表扫描，
> 数据量级 ≤2 万可接受，阶段 11 若实测不达标再议，避免过早优化）；`audit_log(entity)` 索引（P1 审计页按时间浏览为主）。

## 4.4 关键取舍

1. **软删除不从 FTS 摘除**：软删除只改 `deleted_at`（不在 `UPDATE OF title, body` 触发范围内），
   搜索查询 JOIN `notes` 并过滤 `deleted_at IS NULL`；恢复零成本，彻底删除时由 `trg_notes_fts_ad` 同步摘除。
   代价：回收站内容仍占 FTS 索引体积，可接受。
2. **标签唯一用 `COLLATE NOCASE` 唯一索引**而非应用层查重：库层唯一性防并发竞态；
   NOCASE 只折叠 ASCII，中文名按原样比较——已在文档注明，避免误以为有中文“大小写”。
   名称的 trim/空白规范化在 API 层完成（阶段 3 分层），库层只保底长度。
3. **审计表无外键**：审计是历史账本，实体被彻底删除后审计行必须保留（AC-F4），
   故用 `(entity_type, entity_id)` 弱引用，不设 FK、不级联。
4. **不用 UUID**：单机单用户无分布式合并需求；整数 id 更小、游标与 FTS 对齐更简单。
   代价：id 可枚举——本产品威胁模型中本机已授权访问者不在防御范围（阶段 3 §3.5），可接受。
5. **时间用整数毫秒**而非 ISO 文本：排序/比较/游标编码都更稳；代价是人工查库可读性差，
   用 CLI 时以 `datetime(ts/1000,'unixepoch')` 换算，写入阶段 7 的运维说明。
6. **`version` 与 `updated_at` 分离**：乐观锁只认 version（单调递增、无时钟依赖），
   updated_at 只做展示与排序；避免同毫秒多次更新导致锁失效。

## 4.5 审计动作枚举（v1）

`note.create`、`note.update`、`note.soft_delete`、`note.restore`、`note.purge`、
`tag.create`、`tag.update`、`tag.delete`、`data.export`、`data.import`、`data.backup`、`data.restore`。
`meta` JSON 白名单字段：`title_len`、`body_len`、`tag_count`、`file_sha256`、`rows_affected` 等计数/校验类字段；
**禁止**写入标题、正文、标签名原文（阶段 3 §3.6，阶段 12 以测试+审查验证）。

## 4.6 版本化迁移策略

### 组织方式

- 迁移在代码内以有序数组定义：`{ version, name, sql, checksum }`，
  `checksum = SHA-256(sql)`，在阶段 7 实现时由测试断言与账本一致。
- 序号从 1 递增、只增不改：**已发布迁移永不修改**（改了 checksum 即与账本冲突）；
  修正一律新增迁移。v1 = 本文 §4.3 全部 DDL。

### 执行语义

1. 启动 → 打开库 → 读 `schema_migrations`（不存在则视为空库，从 v1 开始）；
2. **校验**：账本中每个已应用版本的 checksum 必须与代码内定义一致，不一致 → 启动失败，报 `DB_INTEGRITY`，不写任何数据；
3. **迁移前备份**：存在待应用迁移且库非空时，先用 SQLite Backup API 生成
   `data/backups/pre-migration-v<当前版本>-<时间戳>.db` 并校验完整性，失败则不迁移；
4. **逐个事务执行**：每个迁移独占一个事务（`BEGIN IMMEDIATE` … DDL … 插入账本 … `COMMIT`）；
   SQLite DDL 可事务化，单迁移失败只回滚该迁移；
5. 全部完成 → `PRAGMA integrity_check` 复检 → 进入正常服务。

### 失败、回滚与恢复行为

| 情形 | 行为 |
|---|---|
| 某迁移 SQL 失败 | 该迁移事务回滚，库停留在上一个成功版本；进程以明确错误退出并在日志/控制台给出：失败版本号、错误码、pre-migration 备份路径、恢复命令 |
| 迁移中途断电/被 kill | SQLite 事务保证半成品自动回滚（WAL 恢复）；下次启动从账本状态续跑未完成迁移（幂等续跑） |
| checksum 不符（代码与账本漂移/文件被篡改） | 拒绝启动，**不自动修复**；指引：从最近备份恢复或人工核查 |
| 迁移后 integrity_check 非 ok | 拒绝启动，指引从 pre-migration 备份恢复 |
| 需要降级 | **不支持自动降级**：恢复路径 = 用旧版本程序 + 对应版本的备份文件（备份命名含版本与时间戳） |
| 备份保留 | pre-migration 备份保留最近 3 份，更旧的由用户手动清理（程序不自动删用户备份） |

### 迁移测试要求（阶段 10 执行，此处先定标准）

- 空库 → 最新版本全量迁移成功且可重复启动（第二次零迁移、零报错）；
- v1 库放入虚构数据 → 升到最新后数据逐行不变（后续有 v2 时适用）；
- 故障注入：在迁移中人为抛错 → 库停留在旧版本且可正常被旧版本程序打开；
- checksum 篡改用例 → 启动被拒绝。

## 4.7 种子数据规范（仅虚构数据）

### 总原则

- 种子数据**只能由代码内生成器产生**，禁止从任何文件、数据库、网络导入真实或来历不明的内容（AC-D5）；
- 内容一眼可辨为虚构：人名用「示例·甲/乙/丙」式占位，地名用「虚构市」，
  正文用预置的无意义示例句模板拼接（如读书笔记模板、会议纪要模板的空白样例），不含真实事件、真实联系方式、真实地址；
- 生成器用**固定种子的确定性 PRNG**（如 mulberry32，种子常量写入代码），
  同版本生成结果逐字节可复现，便于测试断言。

### 分级

| 级别 | 规模 | 用途 | 入口 |
|---|---|---|---|
| dev 种子 | 30 篇笔记、8 个标签、约 60 条关联、含 2 篇已软删除、1 篇置顶、1 篇归档 | 本地开发与手工验收（覆盖各状态） | `npm run seed`（阶段 7） |
| test 夹具 | 每测试文件按需生成的最小集（1–5 篇） | 单元/集成测试，互不共享状态 | 测试代码内调用生成器 |
| perf 数据集 | 20,000 篇（标题/正文长度分布：正文 100–5,000 字） | 阶段 11 性能测试 | 独立脚本生成到临时库，不进仓库、不进 dev 库 |

### 安全护栏

- `seed` 只允许对**空库**（notes/tags 均为空）执行；非空直接拒绝；
  强制重种需显式 `--force` 且走两阶段确认（与 D6 同语义），执行后写审计 `data.import` 同级记录并在 `app_meta` 置 `seeded_dev=1`；
- perf 数据集只写入临时目录的独立数据库文件，阶段 11 报告后可删除；
- 种子生成器与词表文件纳入代码审查范围（阶段 12 检查无真实数据混入）。

## 4.8 与验收标准的对应

- AC-D1（迁移幂等/回滚）→ §4.6；AC-D2（WAL/事务原子性）→ §4.3 关联与服务层事务（阶段 3）；
- AC-F3（恢复后逐字段一致）→ 软删除设计 §4.4-1（正文与关联从不物理删除，恢复即清标记）；
- AC-F5（无孤儿关联）→ 外键 CASCADE + 唯一索引 §4.3；
- AC-F7（分页稳定）→ `idx_notes_list` 与 D2 游标键 `(pinned, updated_at, id)` 对齐；
- AC-P1（搜索性能）→ trigram FTS + 外部内容表，阶段 11 实测；
- AC-D5（数据虚构）→ §4.7。

## 4.10 设计验证记录（2026-12-07，实测）

将 §4.3 的 DDL 原文提取后在 `sqlite3 :memory:` 中实际执行验证（设计验证，非实现）：

| 验证项 | 结果 |
|---|---|
| 全部 DDL 建表/建索引/建触发器 | ✅ 无错误 |
| FTS 插入同步 + 3 字符中文词 `MATCH` 命中 | ✅ |
| 更新触发器：新正文 3 字符词可检出、旧词消失 | ✅ |
| 硬删除触发器：删除后 FTS 无残留 | ✅ |
| 标签名 NOCASE 唯一索引（`EXAMPLE` 与 `example` 冲突被拒） | ✅ |
| 正文 100,001 字符触发 CHECK 拒绝 | ✅ |
| 关联表外键（引用不存在 id 被拒） | ✅ |
| 2 字符中文词（如「园艺」）FTS 无结果 | ✅ 符合预期——实证 D5 的 trigram ≥3 字符限制与短词回退的必要性 |

## 4.9 未决事项与下一阶段

- 未决：无新增未决项。U3（Markdown 范围）仍留阶段 5。
- 已知留待实现阶段验证的点：trigram 索引体积与 <3 字符回退的实际覆盖（阶段 11 实测）；
  `length()` CHECK 对 10 万字符正文的写入开销（阶段 11 顺带观察，不达标再议，不预先移除约束）。
- **下一阶段（阶段 5）**：信息架构、页面状态、键盘交互、无障碍与错误恢复流程设计，
  产出 `docs/05-ux-design.md`，并落定 U3。
