# 阶段 11：测试覆盖率补强与故障注入演练

> 开始日期：2026-12-07。基线 HEAD：89ff943（阶段 10）。
> 本阶段所有故障注入只作用于每次运行新建的临时目录中的虚构数据；
> 项目种子库、bench/results 原始结果与任何既有数据库一律只读、不做破坏性操作。

## 11.0 路径清单（开工前声明）

- **读取**：`docs/`（01–06，重点 06 §10.3 的更正记录）、`src/`、`web/src/`、`tests/`、
  `package.json`、`vitest.config.ts`、`bench/results/`（只读保留，绝不修改）。
- **修改/新增**：
  - `tests/`：新增故障注入与覆盖补强测试（`tests/fault-*.test.ts`、`tests/coverage-*.test.ts`、必要夹具）；
  - `src/`：仅在测试先复现缺陷后做最小必要修复（每处先在本文件记录问题与影响）；
  - `drills/`：进程级故障演练脚本与结果日志（本阶段新建，bench/ 之外）；
  - `docs/07-test-hardening.md`（本文件）、`PROGRESS.md`（追加本阶段条目）；
  - `package.json` / `package-lock.json`：仅新增覆盖率 devDependency（项目内安装）。
- **生成**：`coverage/`（覆盖率报告输出，git 忽略）、`drills/results/*.json`（演练结果）。
- **临时隔离**：系统 tmp 下每次运行新建的专用目录（前缀 `pkms-fault-` / `pkms-drill-`），
  含临时数据库副本与虚构数据；用后清理并核对。每个测试进程以显式路径打开库，
  并在测试内断言库路径位于本次临时目录内；断言失败即停。

### 阶段 10 更正的落实（防复发）

- 环境变量名以 `PKMS_DB_PATH` 为准（`src/server/main.ts`）；阶段 10 曾误用 `PKMS_DB`
  导致压测实际跑在项目 30 篇种子库上，该轮结果（bench-1796627135523.json）已作废，
  **不作为本阶段任何基线**；项目种子库（`data/pkms.db`）在本阶段全程只读，
  不描述为临时库、不对它做任何注入。

## 11.1 覆盖率阈值（测量前预先声明）

| 指标 | 阈值 |
|---|---|
| 整体 statements | ≥ 85% |
| 整体 lines | ≥ 85% |
| 整体 branches | ≥ 80% |
| 关键数据完整性路径 branches（migrations、dataService/dataRepo、previewTokens、auditRepo/auditService、dbErrors/errors 映射） | 目标 ≥ 90% |

规则：不得通过排除文件、忽略注释、降低阈值、跳过/弱化测试制造达标；
达不到的项在本文件如实记录差距与原因。覆盖率数字必须来自真实运行的报告。

## 11.2 覆盖率基线（阶段 10 结束状态，补测前）

命令：`npm install -D @vitest/coverage-v8@5.1.2`（项目内 devDependency）后
`npx vitest run --coverage`，退出码 0，**152/152 通过**（18 文件）。

| 指标 | 基线 | 阈值 | 差距 |
|---|---|---|---|
| statements | 68.54%（1626/2372） | ≥85% | −16.46pp |
| lines | 71.46%（1500/2099） | ≥85% | −13.54pp |
| branches | 57.78%（868/1502） | ≥80% | −22.22pp |
| functions | 62.42%（319/511） | （参考） | — |

关键模块基线（branches）：migrations 92% ✅ / dataService 84.61% / dataRepo 66.66% /
previewTokens 100% ✅ / auditRepo 83.33% / auditService 60% / dbErrors 40% / errors 100% ✅。
关键路径合计未达 90% 目标，主要缺口在 dbErrors、auditService、dataRepo 的 replaceAllData 分支。

0% 文件（补测主攻）：`src/server/main.ts`（63 条语句，进程入口）、`src/server/seedMain.ts`、
`src/db/probe.ts`、`web/src/App.tsx`（154 条语句/103 分支）、`web/src/components/{Sidebar,AuditView,Toasts}.tsx`。
低覆盖：routes.ts branches 39.53%、schemas.ts 59%、cursor.ts 61.76%、searchService branches 57.14%、
tagsService branches 47.36%、notesRepo 66.26%、dataFormat.ts 77.04%、web Editor.tsx 59.79%。

补测计划：①故障注入四组（fault-*.test.ts，同时覆盖 tx 回滚、replaceAllData、错误映射、
迁移失败分支）；②后端分支补强（coverage-backend.test.ts：probe/dbErrors/cursor/schemas/
search/tags/notesRepo/dataFormat/audit）；③前端外壳与组件（coverage-app.test.tsx：
App 路由/快捷键/横幅、Sidebar 标签管理、AuditView、Toasts、Editor 标签 chip 分支）。

## 11.3 故障注入设计

- 入口仅存在于测试/演练代码（tests/、drills/），生产代码不引入任何故障开关，
  生产构建无法触发测试故障模式。
- “磁盘满”一律受控模拟，禁止真实填满共享磁盘：
  (a) `PRAGMA max_page_count` 配额使临时库写入得到真实 `SQLITE_FULL`；
  (b) 备份目录改为只读/被普通文件占用，使临时文件写入得到真实 fs 错误；
  (c) 损坏注入只改临时副本字节。
- 每个关键断言用数据证据：前后快照哈希（canonical content hash）、行数、schema 版本、
  `PRAGMA integrity_check`、`PRAGMA foreign_key_check`、FTS `integrity-check`。

## 11.4 覆盖率结果（补测后）

命令：`npx vitest run --coverage`，退出码 0，**240/240 通过**（29 文件；基线 152 → 新增 88）。

| 指标 | 基线 | 结果 | 阈值 | 判定 |
|---|---|---|---|---|
| statements | 68.54% | **86.38%** | ≥85% | ✅ |
| lines | 71.46% | **88.94%** | ≥85% | ✅ |
| branches | 57.78% | **81.35%** | ≥80% | ✅ |
| functions | 62.42% | 86.49% | （参考） | — |

关键数据完整性路径 branches（目标 ≥90%）：聚合 **95.20%（119/125）** ✅——
migrations 96%、dataRepo 91.66%、previewTokens 100%、auditRepo 100%、auditService 100%、
dbErrors 100%、errors 100%、dataService 89.74%（单项差 0.26pp，聚合达标，如实标注）。

仍未覆盖的主要分支（不隐藏）：
- `src/server/main.ts` / `seedMain.ts`、`web/src/main.tsx`：进程入口（0%），
  其行为由进程级演练与阶段 6–10 冒烟在覆盖率统计外验证（见 11.6）；
- `src/services/dataFormat.ts` branches 78.47%：剩余为字段长度/计数上限等校验分支；
- `web/src/components/DataView.tsx` 74.1% statements：导入文件大小守卫、恢复过期分支等；
- `src/db/probe.ts` 的 fts5 失败 catch 分支：本机 FTS5 可用，无法自然触发。

## 11.5 故障注入演练结果（五组）

通用证据口径：每组均以快照 canonical 哈希、行数、schema 版本、integrity_check、
foreign_key_check、FTS integrity-check 前后对比为准（tests/fault-helpers.ts）。

### 组 1 磁盘写入失败/空间耗尽（tests/fault-disk.test.ts，7 项）

- SQLITE_FULL（max_page_count 配额，真实驱动错误）：大正文写入被拒，快照哈希不变、
  integrity/fk/FTS 全 ok；解除配额后重试成功。
- 导入 apply 中途 FULL：整事务回滚（哈希与导入前一致），令牌已消费、重放 → 410；
  重新预览后成功且 added+overwritten+skipped = 文档总数，无重复。
- 备份写入失败（ENOTDIR 注入：备份路径被普通文件阻断；注：本机测试进程为 root，
  chmod 只读注入无效，已改用 ENOTDIR 并在此注明）：createBackup 抛错、无新备份条目、
  无 `.tmp-` 残留、原库哈希不变；修复后备份成功且 sha256 与文件实测一致。
- 恢复预览时备份目录不可用：抛错、原备份字节不变、无 `.read-` 残留、当前库不变。
- 导出失败映射：连接关闭后 exportDocument 抛错，toAppError → INTERNAL，
  message 不含临时路径与 SQL 字样。tx 内显式抛错 → 零部分写入。

### 组 2 数据库损坏（tests/fault-corruption.test.ts，7 项）

- 文件头损坏副本：openDatabase 在 WAL pragma 处即抛 “file is not a database”（失败关闭），
  或 integrity 非 ok——两种路径均未误报正常；检查过程不改写文件（哈希不变）。
- 截断副本：integrity 非 ok / 读取抛错，未误报正常。
- 备份中段字节损坏 → previewRestore 以 VALIDATION_ERROR 拒绝，当前库哈希不变，
  损坏备份未被自动覆盖（哈希仍为损坏后值）。
- 非 PKMS 库（无迁移账本）/纯文本冒充备份 → 均 VALIDATION_ERROR 拒绝。
- 文档恢复路径实测：主库损坏后以完好备份整文件替换 → 重开 integrity ok、fk 0、
  FTS integrity ok、FTS 行数 = notes 行数、快照哈希与备份时逐值一致。

### 组 3 迁移中断（tests/fault-migration.test.ts 5 项 + 进程级演练）

- 进程内三位置注入：开始（非法 SQL）/ DDL 中段（第三条失败）/ 提交边界
  （版本记录主键冲突）→ 均 MigrationError、版本停在上一成功版本、半成品表/列不存在、
  数据哈希不变；修复后同版本重试成功。多迁移（v2 成功+v3 失败）停在 v2，修复后只补 v3。
- 升级前备份：从有数据 v1 升级生成 pre-migration 备份，只读打开验证为 v1 且计数一致。
- **进程级 SIGKILL 实测**（drills/kill-migration.mjs + migration-child.mjs，使用生产构建
  dist 的真实迁移运行器；慢迁移回填 120 万行中途强杀）：退出码 0，6/6 断言通过——
  子进程被 SIGKILL、重开后版本仍 v1、big_table 不存在、原笔记 1 篇完好、
  integrity ok、fk 0。结果日志 drills/results/kill-migration-*.json（4 次运行均通过，
  含 2 次复跑）。临时目录用后清理并核对不存在。

### 组 4 恢复与重试（tests/fault-recovery.test.ts 前 3 项）

- 恢复幂等：同令牌重放 410；重新预览再恢复，计数/哈希与首次恢复逐值一致；
  每次恢复生成 pre-restore 安全备份（2 次恢复 = 2 份）；审计账本保留且含 2 条 data.restore。
- 导入幂等：同一文档二次导入全部 skip，快照哈希不变。
- 漂移令牌：预览后库变化 → apply 以 409 CONFLICT 拒绝，数据不变，令牌未被误消费。

### 组 5 并发与清理（tests/fault-recovery.test.ts 后 5 项）

- 双预览竞态：先提交者生效，后提交者 409，最终状态恰为备份状态（哈希一致）。
- WAL 并发：写事务未提交时第二连接读到旧快照计数；回滚后两连接一致。
- 双连接迁移：重复运行零待应用；一连接抢先完成 v2 后，另一连接识别已应用不重复执行。
- 清理：错误路径后备份目录 `.tmp-`/`.read-` 残留为 0；全部故障测试的临时目录在
  afterEach 删除并以 existsSync 断言核对（全量运行后 /tmp 下本阶段前缀残留为 0；
  另有 2 个非本阶段命名模式的 /tmp 目录，未触碰）。

### 独立复跑（可重复性）

- 故障四文件连续复跑 2 次：均 27/27 通过，退出码 0。
- SIGKILL 演练累计运行 4 次（含复跑）：均退出码 0、全断言通过。

## 11.6 缺陷与修复

- **实现缺陷：无**。五组演练中生产代码行为均符合 docs/03/04 的设计
  （原子性、令牌一次性、失败关闭、错误映射）；本阶段未改动 `src/` 任何文件。
- **测试基建缺陷（已修复）**：fault-disk.test.ts 的 afterEach 一度丢失 cleanupDir 调用
  （编辑事故），被本阶段的“结束后核对清理”检查发现——/tmp 残留 65 个 fault-disk
  临时目录；已修复并清零残留，复跑验证为 0。此事说明清理核对步骤本身有效。
- **观察项（未改，记录备查）**：DataService.readBackup 中临时副本 writeFileSync 与
  resolveBackupPath 的 readdirSync 位于 AppError 收敛之外，备份目录不可用时服务层抛
  原始 fs 错误；HTTP 层经 toAppError 统一映射为 INTERNAL（无路径/SQL 泄露），
  与 D4「未知异常 → INTERNAL」一致，故未做改动；若阶段 12 要求服务层错误码更细，
  可将这两处收敛为 VALIDATION_ERROR。

## 11.7 未验证 / 模拟验证清单

- 「磁盘满」为**模拟验证**：SQLITE_FULL 由 max_page_count 配额在临时库上真实触发
  （驱动级错误，非 mock），fs 失败由 ENOTDIR 真实触发；未真实填满共享磁盘
  （按本阶段安全规则禁止），未使用 tmpfs 小容量挂载（未申请权限）。
- 迁移「提交边界」进程内用例为**模拟验证**：以版本记录主键冲突模拟提交前最后一步
  失败；真实进程级中断以 SIGKILL 演练实测覆盖（组 3）。
- 并发恢复/迁移为**顺序等价验证**：单进程同步驱动下无真并行，竞态以双令牌/双连接
  交错调用模拟；WAL 读隔离为真实双连接实测。
- `main.ts`/`seedMain.ts`/`web/src/main.tsx` 进程入口未计入单元覆盖率（在报告中如实
  以 0% 呈现、未做配置排除）；其启动失败路径（迁移失败退出、完整性失败退出）
  由阶段 6–10 冒烟与本阶段 SIGKILL 演练在覆盖率外验证。
- 覆盖率与演练均在本 VM（共享 CPU、root 测试进程）完成，未在用户目标机复测；
  chmod 类权限注入在 root 下无效应，已用 ENOTDIR 替代并注明。

## 11.8 验收汇总

| 命令 | 结果 |
|---|---|
| `npm test` | **240/240 通过**（29 文件），退出码 0 |
| `npx vitest run --coverage` | stmts 86.38% / branches 81.35% / funcs 86.49% / lines 88.94%，退出码 0 |
| `npm run typecheck` | 通过，退出码 0 |
| `npm run lint` | 0 error，退出码 0 |
| `npm run build` | 通过，退出码 0 |
| `node drills/kill-migration.mjs` | 退出码 0（6/6 断言） |

隔离确认：本阶段所有故障注入只作用于 /tmp 下每次新建的 `pkms-fault-*` / `pkms-drill-*`
临时目录中的虚构数据；每个测试进程显式传入临时库路径并在助手中断言归属；
项目种子库 `data/pkms.db`、`bench/results/` 原始文件全程只读未改；
未触碰项目目录外的任何应用数据。`coverage/` 输出已加入 .gitignore。

## 11.9 阶段 12 建议计划

1. 真机/真实浏览器验收：CSP 实际影响、对比度精确值、`<dialog>` 焦点陷阱与返回、
   Ctrl+N 冲突、200% 缩放（阶段 5/8 遗留未验证项）。
2. 进程入口覆盖：为 main.ts 增加子进程级冒烟套件（临时库 + PKMS_DB_PATH 显式指定，
   断言实际库路径），把启动失败/完整性失败退出码纳入常规回归。
3. dataFormat 剩余校验分支与 DataView 剩余状态分支补测，冲刺 branches 85%。
4. 备份加密与自动轮换策略评估（阶段 9 遗留：备份未加密、无自动清理）。
5. 目标机复测性能基线与覆盖率（消除共享 VM 噪声与 root 环境差异）。
