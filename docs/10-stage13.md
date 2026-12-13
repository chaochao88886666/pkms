# 10 — 阶段 13：编辑器时序补测、测试临时资源统一清理、备份保留策略

日期：2026-12-07。开工前已核实阶段 1–12 文档、git HEAD（59b066b）、工作树（干净）
与最新覆盖率报告，未假定旧报告状态仍最新；核实结论见 §10.1。

## 10.1 先行核查结论

- **Editor.tsx 未覆盖分支（实测基线）**：branches 72.77%（131/180），49 个未覆盖分支臂
  （if 34 / cond-expr 9 / binary-expr 6），集中在：加载错误与卸载竞态（L65/78/87）、
  卸载落草稿（L92–103）、冲突后拉取失败（L154–156）、保存中继续输入（L193）、
  覆盖失败（L244–257）、载入服务器版本后续（L263–274）、草稿恢复/丢弃（L282–292）、
  标签错误与 CONFLICT 恢复（L299–345）、删除撤销回调与失败（L360–373）、
  Ctrl+S/快捷键、失败重试按钮、待定标签 chip、退格删标签等。与阶段 12 报告一致。
- **/tmp 残留（实测）**：开工时 /tmp 下共有 140 个 `pkms-*` 目录（data 66、fault 各类、
  db/e2e/mig/sec/web/proc 等），全部生成于 2026-12-07 10:21–10:24 UTC
  （阶段 12 收尾全量复验时段），内容逐一核验均为本项目测试的虚构产物
  （测试库 main.db/test.db/e2e.db、假时钟 2023-11-14 命名的备份文件、index.html），
  无任何真实用户数据。成因：`tests/data.test.ts` beforeEach 建目录、afterEach 只关库不删；
  `tests/db.test.ts` 用例内建目录从不删；`tests/e2e|security|api.test.ts` beforeAll 建目录、
  afterAll 只关服务不删；fault 系列与 coverage-routes/process-main 有清理但不覆盖全部路径。
- **计划修改文件**：见 §10.6 清单（开工时已限定范围，实际变更与之一致，仅多出
  `src/db/auditRepo.ts` 一行审计动作枚举——实现清理审计时才发现类型缺失，属范围内必要改动）。

## 10.2 编辑器时序与分支测试

新增 `tests/web/stage13-editor-timing.test.tsx`（34 例），全部行为断言
（状态行文案、草稿箱内容、API 调用参数与次数、对话框 open 状态、通知参数），
未测实现细节、未改 docs/05 既定 UX 语义。覆盖的时序路径：

- 加载/卸载竞态：加载失败错误卡；卸载后加载才返回/才失败均不更新已卸载组件；
  卸载时 dirty → 草稿落盘（标题/正文/baseVersion 齐全）、clean → 不落草稿；
  新笔记 dirty 卸载（无 id）不落草稿。
- 保存引擎：NETWORK 失败一次退避后重试成功（2 次调用、已保存、无草稿残留）；
  非 NETWORK 失败不重试（足量等待后仍 1 次调用）、落草稿并发错误通知；
  状态行「重试保存」按钮恢复保存；保存在途继续输入保持「保存中」且串行不并发、
  完成后以最新内容与新 version 补存；Ctrl+S 跳过防抖立即保存；
  新建保存失败（非 NETWORK）→ 失败态、无草稿、通知。
- 409 冲突：未解决时 Ctrl+S 被阻断（无新请求），取消后再次编辑清除阻断并可再存；
  冲突后拉取服务器版本失败 → 保存失败态且无对话框（含卸载后才返回/失败两变体）；
  覆盖提交失败 → 错误通知且对话框保持打开。
- 草稿与远端：baseVersion 落后（savedAt 不更新）仍提示、恢复后以草稿 version 为基线
  自动保存；同版本且不更新的草稿不提示；丢弃清草稿且提示消失。
- 标签：createTag 非冲突失败行内报错；createTag 409 后经 listTags 找回并应用、
  找回不到则不应用；setNoteTags 失败行内报错；非 ApiError 回退文案两处；
  全空白 Enter 零调用；新笔记待定标签大小写去重、创建时随 tagNames 提交、chip 可移除。
- 其他：置顶失败通知、删除失败通知且不回调、删除成功通知的「撤销」动作触发
  restoreNote 并回调 onSaved；Ctrl+Shift+Backspace 打开删除框；归档 Ctrl+S 不保存；
  归档阅读模式按 E 不回编辑；无标题回退占位。

结果：Editor.tsx branches **72.77% → 92.77%**（167/180），statements 96.85%、lines 100%。
仍未覆盖 13 个分支臂（行 87、117、193、215、233、244、250、274、299、306、311、334、390），
归因为：冲突解析函数的防御性守卫（conflict/id 为 null 时提前返回——对话框按钮只在
conflict 非空时可达，UI 路径不可达）、加载中 note 为 null 的守卫、草稿提示条件的
双真组合臂、保存状态文本的个别组合臂。继续强行覆盖只能测实现细节或构造不可达状态，
按本阶段原则保留并在此明示。

## 10.3 测试临时资源统一清理（登记制）

- 新增 `tests/temp-registry.ts`：`makeTempDir(prefix)` 创建即登记（并断言路径在系统
  临时目录内）；`cleanupTempDirs()` 只删除登记表中的确切路径，**不按前缀/通配扫描**；
  `process.on('exit')` 同步兜底（worker 被杀/硬超时、afterAll 无法执行时）。
- 新增 `tests/setup-temp.ts` 并在 `vitest.config.ts` 设为全局 setupFiles：
  每个测试文件 afterAll 清理本文件登记项（用例失败/超时时 afterAll 仍执行）。
- 改用登记制的既有文件：tests/{data,db,e2e,security,api,coverage-routes,process-main}.test.ts
  与 tests/fault-helpers.ts（全部裸 `mkdtempSync` 调用点已替换；各文件原有显式清理保留，
  与登记清理幂等共存）。process-main 原有同名本地函数改为别名导入，消除遮蔽。
- 自测 `tests/temp-registry.test.ts`（2 例）：登记项被删、**未登记的同前缀目录不被删**
  （反通配证据）、重复清理幂等。
- 清理证据：历史残留 140 个目录经逐一核验（全为本项目虚构测试产物）后按确切清单
  一次性清除（此为人工善后，与登记制逻辑分开记录）；此后全量运行前后清单对比：
  运行前 `/tmp/pkms-*` = 0，`npm test`（343 例）运行后 = 0，覆盖率运行后 = 0。
  本阶段结束时残留为 0，无未归属残留。

## 10.4 备份保留策略（实现）

依据 docs/09 §9.5 建议值落定保留上限（常量 `BACKUP_RETENTION`，dataService.ts）：
**手动 backup 保留最近 10 份、pre-restore 保留最近 5 份**；pre-migration 由迁移
运行器自带保留 3 份，**不纳入本策略、永不被本功能删除**（计划中计为 unmanaged）。
排序按 (createdAt, name) 降序，同毫秒并列以名字降序保证计划确定性。单份备份 ≈ 当前
库大小（日常 MB 级、性能库约 50 MB），上限后手动+安全备份占用封顶 ≈ 15 份 × 库大小。

具体行为（红线：无任何静默/定时/后台删除路径；删除只发生在用户确认的 apply 内）：

- `POST /api/v1/backups/prune/preview`：零副作用，只读计算计划
  （delete/keep 清单、freedBytes、unmanaged 数）并签发 D6 令牌
  （op=`prune-backups`，绑定计划指纹 = delete/keep 名单 + unmanaged 数的哈希，
  10 分钟过期、单次使用）。
- `POST /api/v1/backups/prune/apply`：先以**当前**目录状态重算计划并校验令牌绑定——
  预览后备份集合有任何变化（新增备份、外部删除、恢复产生新 pre-restore）→ 409
  整批拒绝、零删除；无令牌 428、过期/重放/他类令牌 410。删除前逐个以
  `resolveBackupPath` 复核目标仍在目录清单内（任一缺失整批拒绝），然后逐个删除，
  最后写审计 `data.backup-prune`（meta 只记计数、文件名与释放字节）。
- 前端（DataView 备份区）：保留策略说明文案 + 「预览清理旧备份」入口；预览卡列明
  将删除清单与释放空间、将保留份数、迁移备份不受影响数；「取消清理」零副作用并
  明示「未删除任何备份」；409/410 进入过期态明示未删除并可重新预览；无超限时
  预览显示无可清理且确认按钮禁用。
- **本阶段未实现备份加密**：加密方案（docs/09 方案 B）仍待用户单独决定，本阶段
  代码与文档均未引入任何加密格式或密钥管理。

测试（虚构备份，断言以目录清单/文件存在性/审计为准）：
`tests/backup-prune.test.ts` 14 例（计划计算 4：未超限、手动超限恰删最旧、
pre-restore 独立计数、pre-migration 永不纳入；两阶段 8：预览零副作用、执行只删
计划内 + 审计、无令牌 428 语义、过期、重放、他类令牌、预览后新增 → 409 零删除、
预览后外部删除 → 409 零删除、真实 createBackup 产物混合管理；HTTP 端到端 1：
428 → preview → apply 全流程）；`tests/web/stage13-dataview-prune.test.tsx` 5 例
（预览清单、取消、确认提交与刷新、409 过期态、无超限禁用确认）。

## 10.5 明确延期的验收项（待目标机/人工验收）

以下三项沿用阶段 12 的未验证原始记录（docs/08 §12.1，不覆盖、不改写），
本阶段未尝试以共享 VM、模拟或静态检查宣称通过，统一标注为
**待目标机/人工验收**：

1. 桌面真实 Chrome 中单可聚焦元素 `<dialog>` 的 Tab 焦点循环行为
   （headless-shell 实测为按钮与 BODY 交替，疑似实现差异）；
2. 桌面浏览器级 `Ctrl+N` 保留键拦截（headless 内页面可收到事件，
   浏览器外壳层拦截无法在 headless 模拟）；
3. 实际读屏器与浏览器组合（NVDA/JAWS/VoiceOver 等）的完整走查。

## 10.6 变更文件

新增：tests/temp-registry.ts、tests/setup-temp.ts、tests/temp-registry.test.ts、
tests/web/stage13-editor-timing.test.tsx、tests/backup-prune.test.ts、
tests/web/stage13-dataview-prune.test.tsx、docs/10-stage13.md。
修改：vitest.config.ts（setupFiles）；tests/{api,coverage-routes,data,db,e2e,fault-helpers,
process-main,security}（改用登记制）；src/services/dataService.ts（保留策略 + 两阶段清理）、
src/services/previewTokens.ts（PreviewOp 增加 'prune-backups'）、src/api/schemas.ts
（parsePruneApply）、src/api/routes.ts（两条 prune 路由）、src/db/auditRepo.ts
（AuditAction 增加 'data.backup-prune'）；web/src/api.ts（PrunePlanDto + 两方法）、
web/src/components/DataView.tsx（清理预览/确认/取消 UI）；README.md、PROGRESS.md。

过程问题（均已修复并复验）：① process-main 本地同名函数与登记制导入冲突致递归
（改别名导入）；② 审计动作枚举与 meta 类型不匹配致 build:server 失败
（补枚举、meta 改计数+文件名串）；③ 前端预览断言因备份名两处出现改 getAllByText
（断言更严）。无既有测试被弱化、删除或跳过。

## 10.7 命令与真实结果（2026-12-07，共享 VM：Ubuntu 24.04.5 / Node v24.22.1）

| 命令 | 退出码 | 结果 |
|---|---|---|
| `npm test` | 0 | **343/343 通过（38 文件）**（阶段 12 为 288，+55） |
| `npx vitest run --coverage` | 0 | statements 91.02% / **branches 87.83%** / lines 92.81% / functions 89.9% |
| `npm run typecheck` | 0 | 通过 |
| `npm run lint` | 0 | 0 error |
| `npm run build` | 0 | 通过（bundle 269.08 kB / gzip 82.85 kB） |

覆盖率前后：整体 branches 85.48% → **87.83%**（+2.35pp；冲刺目标 88% 差 0.17pp，
未达线如实记录——剩余池以 NoteList.tsx 72.94%、http.ts 73.91%、App.tsx 84.46%
的长尾分支为主，非本阶段范围）；statements 89.08% → 91.02%；lines 91.37% → 92.81%；
functions 87.67% → 89.9%。Editor.tsx branches 72.77% → 92.77%。
未排除任何文件、未忽略分支、未降阈值、未跳过/弱化测试。

## 10.8 剩余风险与下一阶段计划

- 覆盖率 branches 差 88% 0.17pp：下一阶段可补 NoteList/http/App 长尾分支冲刺 88%+。
- 备份仍未加密（待用户单独决定，docs/09 方案 B 待批）；保留清理已上线两阶段确认版。
- §10.5 三项待目标机/人工验收，未验证状态不变。
- 全部指标为共享 VM 数据，目标机复测仍未执行（清单见 docs/08 §12.5）。
- 建议下一阶段：① 目标机复测（含 §10.5 三项人工验收）；② 长尾分支补强；
  ③ 备份加密决策落地（待用户拍板）。
