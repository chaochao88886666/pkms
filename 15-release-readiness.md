# 15 — 阶段 15：发布准备跨阶段整体审查

审查性质三分，严格区分：**已实测**（本阶段真实运行/复现的结论）、
**静态审查**（读代码与文档得出的结论，附文件位置）、**未验证**
（待目标机/人工执行，不因本审查改变状态）。
本阶段不覆盖任何既有验收记录；备份加密仍只待用户决定（§15.8）。

执行环境（本阶段全部实测均在此）：共享 VM，Ubuntu 24.04.5 / Node v24.22.1 /
SQLite 3.53.4 / 4 共享 vCPU。**该 VM 不是用户目标机。**

## 15.0 先行核对与审查计划

开工实测复核：HEAD `bf15bf8`、工作树干净、docs 01–11 齐全；
基线 `npm test` **385/385（43 文件）**、覆盖率 **92.08 / 91.72 / 90.09 / 93.59**、
Editor.tsx branches 92.77%，与阶段 14 报告逐项一致；全量运行前后
`/tmp/pkms-*`（排除本阶段自有目录）均为 0，阶段 13 登记制清理在位。
阶段报告结论与当前代码未发现不一致（已修缺陷 listTags 解包、parseHashString
noteId 修复均在代码中复核在位）。

审查计划（开工时拟定）：
1. 路径追踪：7 条用户路径逐层核对（界面 → API → 服务 → 仓储 → SQLite）；
2. 契约漂移：docs/02 验收、docs/05 UX、API schema、DB 约束、迁移、前端错误
   处理、备份格式互相对照；
3. 只读安全审查：绑定/Host/Origin/CSRF、SQL 参数化、脱敏、导入处理、
   令牌、备份恢复失败路径——只有可复现缺陷才修复（先写失败回归测试）；
4. 干净安装与离线复现：/tmp 新目录 npm ci → 构建/测试/seed/启动/冒烟，
   记录安装期与运行期外网行为、端口冲突、进程退出、强杀残留。

拟改文件清单（计划）：新增 `docs/15-release-readiness.md`、修改
`PROGRESS.md`、`README.md` 阶段行；代码仅在发现可复现缺陷时最小修改。
实际变更（与计划差异仅因 F-01/F-02 修复）：另改
`src/services/dataFormat.ts`（三处校验对齐）、新增
`tests/stage15-review.test.ts`（3 例回归）、改
`tests/coverage-dataformat.test.ts`（3 处断言按修正后契约更新，理由见 F-01/F-02）。

## 15.1 端到端路径追踪（已实测 + 静态审查）

| # | 路径 | 界面 | API 端点 | 服务层 | 仓储/SQLite | 错误行为 | 对应测试 |
|---|---|---|---|---|---|---|---|
| 1 | 笔记编辑/冲突 | Editor.tsx：800ms 防抖自动保存、串行队列、草稿箱 | `PATCH /api/v1/notes/:id`（须带 version） | NotesService.update → 乐观锁 | notesRepo.updateNoteWithVersion（`WHERE id=? AND version=? AND deleted_at IS NULL`） | 0 行时查状态区分：不存在/已删 → 404；版本不符 → 409 CONFLICT（details.serverVersion）→ Editor 三分支对话框（覆盖/载入/取消，均不丢内容，Editor.tsx:150,191） | editor.test、stage13-editor-timing（34）、services、e2e |
| 2 | 标签路由 | App.tsx parseHashString 解析 `#/tag/<tagId>/<noteId>`（阶段 14 修复在位，App.tsx:29-35） | `GET /api/v1/notes?tagId=`；`GET /api/v1/tags` 返回 `{items}`，前端 api.ts:223 解包（阶段 12 修复在位） | NotesService.list / TagsService | listNotes 的 EXISTS(note_tags) 子查询；tags 唯一索引 NOCASE | 标签重名 → 409；tagId 非法 → 400 | stage14-app、stage14-notelist、stage14-sidebar、coverage-api |
| 3 | 搜索分页 | NoteList 搜索态（序号防竞态、短词提示） | `GET /api/v1/search?q=&cursor=&limit=` | routes.peekCursorKind 按 kind 分发 fts/list 游标；SearchService：长词 FTS 短语转义 AND + 短词 LIKE 行内过滤；全短词走 LIKE 路径 | searchFts（rank 游标）/ searchLikeMulti / searchTitleLike，全部参数化、-LIKE 通配符转义 | 游标 kind 非法/篡改 → 400 VALIDATION_ERROR(field=cursor)；特殊字符不产生 500 | search-pagination、services、stage14-service-edges |
| 4 | 回收站 | TrashView（预览→确认两阶段 UI） | `GET /api/v1/trash`；`POST /api/v1/trash/:id/restore`；`DELETE /api/v1/trash/:id`（须 `{confirm:true}`） | NotesService.restore/purge（deleted_at 条件更新） | listTrash（deleted_at 游标）；FTS 触发器随硬删同步 | 缺 confirm → 428 PREVIEW_REQUIRED；不在回收站 → 404 | list-trash、data、e2e |
| 5 | 导入/导出 | DataView（选文件→预览→确认；1MB 客户端守卫） | `POST /api/v1/export`；`POST /api/v1/import/preview`；`POST /api/v1/import/apply` | parseExportDocument 严格校验 → DataService.computeImportPlan（同 id 同内容 skip / 异内容 overwrite / 缺失 add；标签按名复用）→ 令牌绑 doc.checksum + 计划指纹 | dataRepo 快照读写；apply 单事务 | 校验失败 → 400（details.errors，不含正文）；无令牌 428；过期/重放 410；预览后漂移 409。**校验与 DB 约束曾不一致 → F-01/F-02（已修复）** | data、coverage-dataformat、stage15-review（新）、fault-recovery |
| 6 | 备份/恢复 | DataView（备份列表、恢复预览→二次确认） | `POST /api/v1/backup`（201）；`GET /api/v1/backups`；`POST /api/v1/restore/preview`；`POST /api/v1/restore/apply` | DataService：VACUUM INTO 临时文件+原子改名；readBackup 整文件哈希→临时副本只读打开→integrity_check + schema 版本校验；令牌绑 fileHash + 当前快照哈希 | replaceAllData 单事务替换（审计账本保留） | 备份名不命中清单 → 404；名称非法 → 400；版本不一致/完整性失败 → 400；恢复前先写 pre-restore 安全备份 | data、fault-corruption、fault-disk、fault-recovery、backup-prune |
| 7 | 备份保留清理 | DataView prune 预览卡（删除/保留清单、取消零副作用） | `POST /api/v1/backups/prune/preview`；`POST /api/v1/backups/prune/apply` | computePrunePlan（手动 10 / pre-restore 5 / pre-migration 不管辖）→ 令牌绑计划指纹；apply 重算比对后逐个复核清单再删 | 文件系统删除 + 审计 data.backup-prune（只记名/计数/字节） | 漂移 → 409 整批零删除；无令牌 428；过期/重放 410 | backup-prune（14）、stage13-dataview-prune（5） |

路径追踪结论：7 条路径的端点、数据结构、错误码与前端处理互相对应，
未发现新的路径级缺陷；导入路径的校验层问题见 F-01/F-02。

## 15.2 跨阶段契约漂移清单（静态审查）

| 编号 | 漂移 | 位置 | 严重度 | 处置 |
|---|---|---|---|---|
| D-1 | 导入上限（5000 条 + HTTP 1MB）与 docs/02 画像规模（数千至两万条）及 AC-F8 往返承诺冲突 | dataFormat.ts IMPORT_*_MAX；http.ts LIMITS.bodyBytes；docs/02 §2.1/AC-F8 | 中高 | → F-03，待用户决策 |
| D-2 | 导入校验器与创建 API/DB CHECK/UX 的字段契约不一致（标题下限、color 格式、时间戳单调性） | dataFormat.ts vs schemas.ts、migrations.ts V1 CHECK、docs/05 空标题设计 | 中 | → F-01/F-02，已修复 |
| D-3 | docs/03 §3.2 API 轮廓未回填阶段 9/13 新增端点（`GET /backups`、prune preview/apply） | docs/03-architecture.md | 低 | 文档滞后；实现与阶段 9/13 文档一致，建议阶段 16 顺带回填 |
| D-4 | docs/03 称 health「仅版本号与库完整性状态」，实际返回 status/sqliteVersion/fts5/wal/port（完整性在启动时检查、不经 health 暴露） | docs/03 vs src/server/main.ts health | 低 | 文档表述与实现小异，建议回填时对齐 |
| D-5 | docs/03 D2 称列表游标为 (updated_at, id) 二元组，实现为 (pinned, updated_at, id) 三元组（docs/04 与实现一致） | docs/03 vs shared/cursor.ts | 低 | docs/03 表述简化，建议对齐 |
| D-6 | docs/03 D5 未含阶段 7 落定的「长短词混合查询」补充策略（长词 FTS + 短词 LIKE 过滤），仅存于 searchService.ts 注释与 PROGRESS 阶段 7 条目 | docs/03 vs src/services/searchService.ts | 低 | 行为有测试锁定，建议回填 docs/03 |
| D-7 | Markdown 目录导出（docs/02 P1-4）未实现，且无任何阶段记录延期/取消决策 | docs/02 §2.3 vs 全仓实现 | 低 | → F-04 |
| D-8 | docs/02 卷首与 AC-Q1 称「阶段 13 按验收表逐项给出证据」，阶段 13/14 均未产出逐项 AC 证据表 | docs/02 vs docs/10、docs/11 | 低 | → F-05 |
| D-9 | 服务层直写 SQL 两处（computeImportPlan 的标签 id 查询、applyImport 的标签 INSERT），与 docs/03 分层表「services 不负责 SQL」表述不符 | src/services/dataService.ts | 低 | → F-07（参数化无安全问题，仅分层） |

核对一致（无漂移）的关键契约：统一错误模型 D4（errors.ts ↔ 前端 ApiError
映射 ↔ docs/05 错误状态）；迁移 checksum 防漂移/逐迁移单事务/迁移前备份
保留 3 份（migrations.ts ↔ docs/04 §4.6）；备份命名
`backup-<stamp>-<4hex>-v<schema>.db` 与 BACKUP_NAME_RE、prune 管辖划分一致；
两阶段令牌语义 428/410/409（previewTokens.ts ↔ docs/03 D6）；
导出格式 pkms-export v1 的 checksum 覆盖范围（dataFormat ↔ 阶段 9 记录）。

## 15.3 只读安全审查

| 范围 | 方法 | 结论 |
|---|---|---|
| 本地绑定与 Host/Origin/CSRF | 静态审查 http.ts 管线（Host 白名单 → 限流 → 写请求 Origin 同源 + X-PKMS-Request + JSON 类型 → 1MB 限长）+ 阶段 10 负向测试 + 本阶段冒烟实测（无 CSRF 头 POST → 403） | 与 docs/03 威胁模型一致。Origin 仅比对 hostname 不比对端口：跨源页面仍需自定义头（触发预检且无 CORS 放行），属既定设计现状，记录在案 |
| SQL 参数化 | 全仓储抽查（notesRepo/tagsRepo/dataRepo/auditRepo/searchFts 等） | 全部 `?` 绑定；动态片段仅固定列名集合（updateNoteWithVersion 的 SET 子句）；VACUUM INTO 路径为服务端生成并做单引号转义；FTS MATCH 表达式由服务层短语转义后作参数传入。未发现拼接注入面 |
| 错误与日志脱敏 | 静态审查 errors.ts/http.ts/auditRepo + 阶段 10 测试断言 | 响应侧：toAppError 收敛，未知异常一律 INTERNAL 且不透传原文（AC-S6 有测试）。审计 meta 只记长度/计数/文件名，无正文（代码复核 + 阶段 7 测试）。观察：http.ts 对 INTERNAL 把 err.message 写本地 stdout 日志（不进响应）——本地单机场景可接受，记录为观察项 |
| 导入文件处理 | 静态审查 dataFormat + 测试 | 大小（HTTP 1MB）/条数（500/5000）/未知字段拒绝/重复 id/悬空引用/counts 一致/checksum 均校验，details.errors 不含正文。F-02 修复后字段校验与 DB CHECK 对齐，不再出现「过预览、apply 变 500」 |
| 两阶段令牌 | 静态审查 previewTokens.ts + 阶段 9/11/13 测试 | 32B 随机、服务端只存 SHA-256、绑 op+内容哈希+目标、10 分钟、一次性消费；重放/过期 → 410、缺失 → 428、内容漂移 → 409；并发双预览先提交者胜（阶段 11 实测）。未发现问题 |
| 备份与恢复失败路径 | 静态审查 dataService + fault 系列实测 | 备份名逐字命中目录清单（穿越构造上不可能）；读备份先整文件哈希再临时副本只读打开；版本不一致拒绝；恢复前安全备份；prune apply 前全量复核、漂移整批拒绝。未发现问题 |
| 静态托管 | 静态审查 http.serveStatic + 阶段 10 三变体负向测试 | URL 解析先行规范化点段、编码点段不解码，穿越不可达。观察：`startsWith(normalize(webDir))` 前缀判断对「同名前缀兄弟目录」理论上不严谨（当前 dist 布局无此目录、且路径由 join(webDir, rel) 构造），低/信息级，未改 |

## 15.4 发现清单（严重度 / 证据 / 复现 / 影响 / 修复）

### F-01 空标题笔记无法再导入（中）—— 已修复 ✅
- 证据（已实测）：创建 API 允许空标题（schemas.reqString min=0）、DB CHECK
  仅上限、docs/05 设计空标题状态（Editor 显示「（无标题）」）；但
  parseExportDocument 要求标题长度 1–200。
- 复现：tests/stage15-review.test.ts 用例 1 修复前失败
  （`AppError: 导入文档校验失败`，自家导出含空标题笔记即被拒）。
- 影响：含空标题笔记的库导出后无法导入，AC-F8 往返在该设计状态下断裂。
- 修复：dataFormat 标题校验改为 0–200（与其余三层对齐）；
  阶段 12 coverage-dataformat 中锁定旧契约的断言同步更新（超长拒绝不变，
  新增空标题无 title 错误 + 真实 checksum 可解析断言）。

### F-02 导入校验弱于 DB CHECK，非法文档过预览后在 apply 变 500（中）—— 已修复 ✅
- 证据（已实测）：标签 color 仅查长度 ≤50、笔记时间戳不查单调性；
  而 DB CHECK 要求 color 为 #RRGGBB GLOB、notes.updated_at ≥ created_at。
- 复现：用 dist 构建产物脚本实测——color='red' 的文档 parse 通过、
  previewImport 成功，applyImport 抛原始
  `CHECK constraint failed: color IS NULL OR color GLOB …`（非 AppError，
  HTTP 层映射为 500 INTERNAL）；且令牌已消费、文档永久无法导入并误报服务器错误。
- 影响：用户自备/被篡改的导出文档可触发 500 而非 400，错误语义错误；
  AC-S6 的「统一错误」在该路径被绕过（响应不泄漏原文，但状态码与语义错误）。
- 修复：dataFormat 增加 color #RRGGBB 格式校验与 notes updatedAt ≥ createdAt
  校验，均以 VALIDATION_ERROR 在预览阶段拒绝；回归测试
  tests/stage15-review.test.ts 用例 2/3（修复前失败、修复后通过）；
  阶段 12 color 断言的错误文案同步更新（拒绝行为不变）。

### F-03 导入规模上限与画像/AC-F8 冲突（中高）—— 未修复，待用户决策（发布阻塞项 B-1）
- 证据（已实测，dist 产物脚本）：① 5001 篇文档被 parse 拒绝
  （「笔记条目超过上限 5000」）；② 条数上限内亦不可达：5000 篇 × 300 字正文
  的合法导出 JSON = 5,277,970 字节 > HTTP 请求体上限 1,048,576 →
  import/preview 在解析前即 413；③ 画像上限 20,000 篇被拒。
  docs/06 另载 20k 全量导出 JSON 约 20MB 级。
- 影响：docs/02 主画像 P1（数千至两万条）的库无法完整导出→导入往返；
  AC-F8 仅在「≤5000 条且 JSON ≤1MB」的小库成立。S6 场景在大库下不成立。
- 未修复理由：上限是 docs/03 威胁模型的导入处理控制（条目/大小上限防
  内存与解析滥用），单方面放宽即削弱安全控制；可选方案（提高上限并加
  解析内存评估 / 分片导入 / 流式解析 / 修订 AC-F8 适用范围并在发布说明
  明示上限）属产品决策，须用户拍板。决策前发布说明必须明示该上限。

### F-04 Markdown 目录导出（P1）未实现且无延期记录（低）—— 未修复
- docs/02 §2.3 P1-4「导出为 Markdown 目录结构」、S6 表述含
  「JSON/Markdown 压缩包」；实现仅 JSON 导出。P1 为「时间允许纳入」，
  未实现本身不违反 P0，但全程无阶段记录延期/取消，属需求台账漂移。
  建议阶段 16 明确：补实现、或正式记录延期并修订 docs/02 表述。

### F-05 docs/02 承诺的逐项 AC 证据表未产出（低）—— 未修复（文档）
- docs/02 卷首「阶段 13 按本表逐项给出证据」与 AC-Q1「阶段 13 洁净验收」
  未在阶段 13/14 兑现。本阶段 §15.1 路径表 + §15.5 干净复现部分补足
  （AC-Q1 已由 §15.5 实测覆盖），但 24 条 AC 的逐项证据表仍缺，
  建议阶段 16 作为发布附件补齐。

### F-06 测试进程被 SIGKILL 强杀时留下在途临时目录（低）—— 已复现，已知限制，未改代码
- 证据（已实测）：§15.5 定向复现——在途目录 ≥3 时强杀测试进程组，
  残留 4 个（pkms-data-×2、pkms-fault-disk-、pkms-fault-recovery-），
  已按确切名单清除。正常/失败/超时路径由 afterAll + exit 钩子清理
  （全量运行前后计数 0 已多次实测）。
- 影响：仅测试基建；残留为 /tmp 内虚构数据目录，无真实数据、无产品影响。
  SIGKILL 下任何退出钩子都无法执行，属机制固有限制；阶段 13 既定规则
  禁止按通配符清扫未登记目录，故不做自动补救。建议：文档注明人工清理法
  （按 `pkms-*` 前缀 + 时间核对后手动删），或阶段 16 评估「启动时提示
  存在旧残留」而不自动删。

### F-07 服务层直写 SQL 与分层表述不符（低）—— 静态观察，未改
- dataService.computeImportPlan 与 applyImport 各一处 `db.prepare(...)`
  （均为参数化，无注入面）。与 docs/03「db 层是唯一写 SQL 的层」的
  架构表述不符，属可维护性漂移；建议阶段 16 顺带下沉到 dataRepo，
  或修订 docs/03 表述为「仓储层与数据服务快照路径」。

### F-08 经 npm start 启动时，杀包装进程会遗留 node 子进程（低）—— 已实测，操作观察
- 证据：干净复现中对 `npm start` 的包装 pid 发 SIGTERM 后，node 子进程
  （pid 12349）仍监听 8911；改对 node 进程直接 SIGTERM 后优雅关闭
  （日志「收到 SIGTERM，正在关闭…」、端口释放、退出正常）。
- 影响：脚本化运维若只杀包装进程会误判已停机；终端前台 Ctrl+C 发送
  进程组信号不受影响。属 npm 通用行为而非产品缺陷；建议 README 启动
  说明中注明「停止请对终端进程组或 node 进程发信号」。

## 15.5 干净安装与离线复现（已实测）

环境：/tmp/pkms-s15-clean（`git archive bf15bf8` 解出 + 同步本阶段
dataFormat/测试改动）、/tmp/pkms-s15-run（运行期临时库），均为本阶段新建，
结束时整体删除。

| 步骤 | 命令/方法 | 真实结果 |
|---|---|---|
| 依赖安装 | `npm ci` | 192 包，约 2.9s，退出码 0。**安装阶段访问 npm registry 外网**（预期行为；离线约束针对运行期，见下） |
| 构建 | `npm run build` | 通过（vite built in 361ms） |
| 全量测试（干净副本） | `npm test` | **388/388 通过（44 文件）**，退出码 0（AC-Q1 在本阶段口径下达成；首轮曾因 F-01/F-02 修复与阶段 12 旧断言冲突出现 3 例失败，定位为旧契约断言后按 §15.4 更新复跑通过，过程如实记录） |
| 类型/lint（干净副本） | typecheck / lint | 均退出码 0 |
| 迁移+种子 | `PKMS_DB_PATH=<临时>/app.db npm run seed` | 30 篇虚构笔记 / 8 标签 / 55 关联，退出码 0 |
| 启动 | `PKMS_PORT=8911 npm start` | 监听 127.0.0.1:8911，日志明示数据库路径为临时库路径（路径隔离 ✅） |
| 核心 API 冒烟 | curl：health / 首页 / 建笔记 / 列表 / 搜索（FTS 与短词各一）/ 无 CSRF 头建笔记 / 备份 / 导出 | 全部符合预期：health 200、首页 200、无 CSRF 头 403、备份创建成功（响应体含 sha256 与命名 `backup-…-v1.db`）、导出 counts {notes:31, tags:9}。注：一次搜索空白系 curl 未做 URL 编码的客户端假象，编码后复测正常，非服务端问题 |
| 运行期外网行为 | 服务运行中 `ss -tnp` 观测 node 进程 + 构建产物外部 URL 审计 | node 进程仅有 127.0.0.1:8911 监听 socket，**未观测到任何对外连接**；dist 全量 grep 仅得 `http://www.w3.org`（SVG 命名空间标识）与 `https://react.dev`（React 库错误提示文案）两个字符串常量，均非运行期请求。结论表述：运行期离线为**实测观测结论**（观测窗口内无外连），非仅凭配置宣称 |
| 端口冲突（exact） | 第二实例 `PKMS_PORT=8911` | 退出码 1，日志「PKMS 启动失败：端口 8911 已被占用」 |
| 端口顺延（scan） | 占位 8765 后无 PKMS_PORT 启动 | 顺延 8766 并打印提示行，health 口径一致 |
| 优雅退出 | 对 node 进程 SIGTERM | 日志确认关闭、端口释放（经 npm 包装 pid 发送的情形见 F-08） |
| 测试残留（正常路径） | 全量运行前后计数 | `/tmp/pkms-*`（排除本阶段自有目录）前后均为 0 |
| 测试残留（强杀路径） | 在途目录出现时 SIGKILL 进程组 | 残留 4 个在途目录 → F-06；已按名单清除 |

数据库路径隔离：seed/启动/冒烟全程显式 PKMS_DB_PATH 指向 /tmp 临时库；
项目种子库 data/pkms.db 未被干净复现触碰（本阶段未对其做任何写操作）。

## 15.6 发布阻塞项与剩余风险

**发布阻塞项（发布前须处理或明确接受）**：
- B-1（= F-03）：导入规模上限与 AC-F8/画像冲突——须用户决策方案；
  决策前发布说明必须明示「导入上限：≤5000 条且文档 ≤1MB」。
- B-2：目标机性能复测**未执行**（共享 VM 非目标机；材料见 docs/11 §14.2）。
- B-3：三项人工验收**未验证**（桌面 Chrome dialog 焦点循环、浏览器级
  Ctrl+N、实际读屏器组合；规程见 docs/11 §14.3，记录表见 §15.7）。

**非阻塞剩余风险**：F-04（Markdown 导出台账）、F-05（AC 证据表）、
F-06（强杀残留）、F-07（分层漂移）、F-08（npm 包装进程信号）；
进程入口进程内覆盖率口径为 0%（行为由子进程套件验证，口径如前）；
备份明文未加密（§15.8 待决策，非缺陷）；node:sqlite 实验性 API 风险 R1
（已接受，靠 db 层收敛 + 启动探针 + Node 版本锁定对冲）。

## 15.7 目标机 / 人工验收清单（可填写，未执行）

规程正文见 docs/11 §14.3（A/B/C）与 §14.2（目标机复测）；本表为执行记录栏，
**当前全部为空白未执行**，不得预填结论。

| 项目 | 目标机/环境（型号、OS、Chrome 版本） | 执行人/日期 | 关键步骤结果 | 证据文件（截图/录屏/记录表） | 判定（通过/失败/阻塞） |
|---|---|---|---|---|---|
| 目标机性能复测（docs/11 §14.2 模板 12 套件） | （填） | （填） | （填） | （填） | （填） |
| 规程 A：桌面 Chrome 单焦点 `<dialog>` 焦点循环 | （填） | （填） | （填） | （填） | （填） |
| 规程 B：浏览器级 Ctrl+N 行为 | （填） | （填） | （填） | （填） | （填） |
| 规程 C：实际读屏器 + 浏览器组合 | （填，含读屏器及版本） | （填） | （填） | （填） | （填） |

## 15.8 备份加密待决策清单（只整理，不实现）

承 docs/11 §14.4.5 六问；本阶段未新增加密格式、密钥流程、自动删除或
轮换行为，未改写任何现存备份。每问的选择后果：

| # | 决策问题 | 选项与后果 |
|---|---|---|
| 1 | 是否存在备份外带/同步盘场景？ | 有 → 建议按 B1 实现加密（见 docs/11 §14.4.4 设计）；无 → 维持现状并可关闭议题，避免为不存在的威胁面增加不可恢复风险 |
| 2 | 密钥来源？ | 用户口令（推荐）：不落盘、跨机可用，但遗忘即永久不可恢复；密钥文件：免记忆，但与备份同机/同盘存放时保护归零，分开放置增加管理负担与丢失面 |
| 3 | 加密范围？ | 仅手动备份（推荐）：pre-restore/pre-migration 保持明文，紧急恢复通道不被口令锁死；含 pre-restore：保护更全，但恢复链每一步都要口令，紧急场景可能被自己的加密挡住 |
| 4 | 存量明文备份处置？ | 双读保留：兼容最好，但明文长期存在、外带风险不消除；一次性转换（两阶段确认）：彻底，但转换期间需双份空间且须校验后才替换；直接删除存量：最干净，但丢失历史恢复点 |
| 5 | 是否接受「口令遗忘 = 备份永久不可恢复」？ | 接受（须 UI 强提示 + 建议离线抄存口令）→ 口令方案可落地；不接受 → 不应选口令方案，改走密钥文件托管或放弃加密 |
| 6 | KDF 选型？ | scrypt 单轨（推荐）：Node 内建、兼容面最稳；argon2id + scrypt 回退双轨：抗 GPU 爆破更强，但需能力探针与双轨维护，目标机 Node 版本低时可能缺失 |

## 15.9 命令与真实结果（2026-12-07，共享 VM，项目目录）

| 命令 | 结果 | 退出码 |
|---|---|---|
| 基线 `npm test`（开工复核） | 385/385（43 文件），与阶段 14 报告一致 | 0 |
| 基线 `npx vitest run --coverage` | 92.08 / 91.72 / 90.09 / 93.59，与阶段 14 一致 | 0 |
| `npx vitest run tests/stage15-review.test.ts`（修复前） | **3/3 失败**（F-01/F-02 复现证据） | 1 |
| 同上（修复后） | 3/3 通过 | 0 |
| 干净副本全量（§15.5） | 388/388（44 文件）；typecheck/lint 退出码 0 | 0 |
| `npm test`（项目，最终） | **388/388 通过（44 文件）**（阶段 14 为 385，+3 回归） | 0 |
| `npx vitest run --coverage`（最终） | stmt 92.09 / branch 91.74 / func 90.09 / lines 93.60（仅报告，不追数字） | 0 |
| `npm run typecheck` / `lint` / `build`（最终） | 通过 / 0 error / 通过 | 0 / 0 / 0 |
| 干净复现系列（npm ci / seed / start / 冒烟 / 端口 / 退出） | 见 §15.5 逐项记录 | 0（exact 端口冲突按设计为 1） |

## 15.10 阶段 16 建议

1. **F-03 决策落地**：用户拍板后实现（上限调整 + 解析资源评估，或分片
   导入），并补对应安全与往返测试；未决前发布说明明示上限。
2. **目标机执行**：按 docs/11 §14.2 复测性能、按 §14.3 执行三项人工
   验收，结果回填 §15.7 记录表。
3. **备份加密**：按 §15.8 六问决策落地 B1，或明确关闭议题并修订 docs/09。
4. **文档回填小修**（低优先，随其他改动顺带）：docs/03 补 stage 9/13
   端点、D5 混合策略、health 描述、D2 游标三元组表述（D-3~D-6）；
   F-07 的 SQL 下沉或表述修订；F-04 的 Markdown 导出补实现或正式延期。
5. **AC 逐项证据表**：按 docs/02 的 24 条 AC 补齐证据映射，作为发布附件（F-05）。
6. 未覆盖分支维持现状：剩余未覆盖项（进程入口计量口径、Editor 防御臂、
   不可达兜底）均不对应真实用户风险，**不建议**为数字继续补测。
