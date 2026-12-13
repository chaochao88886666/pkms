# 08 — 阶段 12：真浏览器验收 / 进程入口冒烟 / 分支补强 / 备份评估 / 目标机复测状态

环境（本阶段全部实测所在）：Ubuntu 24.04.5 LTS（共享 VM，**非用户目标机**）、
Node v24.22.1、node:sqlite（SQLite 3.53.4）、Vitest 5.1.2。
所有新增测试只用 /tmp 新建临时目录与虚构数据；项目种子库 data/pkms.db 全程未触碰
（子进程套件以指纹比对断言）。

## 12.0 先行核查结论（计划事项 vs 当前真实状态）

| 计划事项（阶段 11 报告口径） | 核查结果（阶段 12 开工时） |
|---|---|
| 进程入口 main.ts / seedMain.ts / web main.tsx 覆盖率 0% | ✅ 仍存在（coverage-summary.json 三者均为 0%） |
| dataFormat branches 78.47% | ✅ 仍存在（78.47%） |
| DataView statements 74.1% | ✅ 仍存在（74.1%） |
| 备份未加密、无自动轮换 | ✅ 仍存在（见 docs/09 §9.1 代码核实） |
| CSP 仅响应头级验证、对比度未精确实测、dialog 焦点/Ctrl+N/200% 未在真浏览器验证 | ✅ 开工时仍存在；本阶段已补跑真浏览器验收，见 §12.1（个别子项保留未验证） |

## 12.1 真浏览器验收 —— ✅ 已实测（2026-12-07 补跑，用户批准下载官方 headless Chrome 后）

**状态：已执行。** 首次受阻记录保留在案：本机定制 Muse Browser
158.0.8127.123 被其自身策略拒绝 puppeteer-core 直连启动（退出码 13，
`Hatch WebGL domain policy is required for browser startup`；首次运行记录
`drills/results/browser-acceptance-2026-12-07T093941-269Z.json`）。用户批准后，
经 `@puppeteer/browsers` 3.3.1 下载官方 **chrome-headless-shell
158.0.8127.107**（Google Chrome for Testing）到 /tmp 专用目录，以
`PKMS_CHROME` 指定路径运行 `node drills/browser-acceptance.mjs`，退出码 0，
七个阶段全部完成。环境：Ubuntu 24.04.5、Node v24.22.1、生产构建（dist）、
实例为 127.0.0.1 随机端口 + /tmp 新建临时库（显式 PKMS_DB_PATH）+ 虚构种子；
验收后实例关闭、临时目录已删除（结果 JSON 记录 cleanup），项目种子库
`data/pkms.db` sha256 前后一致未被触碰。完整结果：
`drills/results/browser-acceptance-2026-12-07T101931-618Z.json`；截图：
`browser-list-100pct-2026-12-07T101931-618Z.png`、
`browser-zoom200-dialog-2026-12-07T101931-618Z.png`。

**验收发现并修复 1 个真实产品缺陷**（首跑退出码 1、列表页 15s 超时）：
页面报错 `TypeError: e.tags.map is not a function`——后端
`GET /api/v1/tags` 返回 `{ items: TagDto[] }`（src/api/routes.ts），前端
`api.listTags()` 却按裸数组声明并直接使用（web/src/api.ts），App 将对象写入
tags 状态后 Sidebar 渲染崩溃、列表页整体不可用。此前各阶段测试因 web 层
mock api、后端层单独测路由而未捕获，与阶段 9 发现的前后端参数不一致同类。
最小修复：`listTags` 解包 `.items`（后端契约不变）；新增回归测试
（tests/web/coverage-api.test.ts，stub 后端真实形状断言解包结果）。修复后
重跑验收全绿，全量测试 288/288（原 287 + 新增 1）。

逐项实测结果：

- **核心交互**：列表加载 20 篇、打开编辑器、按 E 编辑、正文追加后自动保存
  状态达「已保存」、Ctrl+K 搜索命中高亮 `<mark>` 3 处、回收站/审计/数据管理
  三页可达且文案正确、数据页创建备份并打开恢复二次确认框——全部通过；
  应用阶段控制台 **CSP 错误 0 条、pageerror 0 条**。
- **CSP 探针（预期拦截，实测拦截）**：内联脚本未执行、外源脚本与外源图片
  均被拦截，控制台逐条记录 `script-src 'self'` 与 `img-src 'self' data:`
  违规（原文见结果 JSON console.probePhaseCspErrors）。CSP 对实际功能
  无负面影响（核心交互全程无 CSP 报错）。
- **对比度（computed style 实测，WCAG 阈值：文字 4.5、UI 3）**：9/9 通过——
  正文 rgb(26,26,26)/白 17.4；视图标题 17.4；主按钮 白/rgb(11,92,173) 6.67；
  提示文字 rgb(77,77,77)/白 8.45；危险色 rgb(163,0,20)/白 8.18（css-var 口径）；
  焦点轮廓 rgb(11,92,173)/白 6.67（UI）；边框 rgb(138,138,138)/白 3.45（UI）；
  搜索高亮 rgb(26,26,26)/rgb(255,229,138) 13.95；列表元信息 8.45。
- **`<dialog>`**：帮助框打开时焦点在框内、Escape 关闭、关闭后焦点返回触发
  元素（「全部笔记」）✅；恢复确认框焦点在内、Escape 取消且仍停留预览态 ✅。
  **焦点限制为部分通过**：帮助框为原生 `:modal`（实测 matches(':modal')=true、
  背景惰性），但框内仅 1 个可聚焦元素（「关闭」）时，Tab 焦点在该按钮与
  BODY 间交替（专项复测 5 次 Tab 序列一致），Shift+Tab 后焦点亦不在框内。
  该现象在 chrome-headless-shell（旧 headless）下稳定复现，疑似其顺序焦点
  导航实现差异；模态性本身成立（背景不可交互），但「焦点始终限制在框内」
  未在真实桌面 Chrome 复核，**此子项标为部分通过、待目标机真实 Chrome 复核**，
  不标全通过。
- **Ctrl+N**：headless 内页面收到 Ctrl+N 且应用快捷键生效（hash → #/new、
  新建编辑器可见），未新开窗口/标签（2→2）。但桌面 Chrome 对 Ctrl+N 的
  浏览器级保留拦截发生在页面收到事件之前，headless-shell 无法模拟该层，
  **桌面浏览器实际冲突表现未验证**；docs/05 设计的 Alt+N 兜底实测有效
  （hash → #/new、编辑器可见），应用未劫持保留键，无需改快捷键。
- **200% 缩放（等效法：视口 CSS 宽度 1280→640）**：列表、编辑器、数据页、
  弹窗四视图 scrollWidth 均 = clientWidth（640），**无横向溢出**；截图留档。
  等效法不等同于真实浏览器缩放（不含浏览器 UI 与字体缩放差异），如实标注。

未验证（保留）：真实桌面 Chrome/读屏器组合、桌面浏览器 Ctrl+N 保留键拦截、
单可聚焦元素 dialog 的桌面焦点循环行为——均需目标机或人工参与。

**验收后清理（用户指令）**：验收完成并留档后，本次下载的
chrome-headless-shell 二进制与为验收新增的 puppeteer 相关 devDependency
（puppeteer-core、@puppeteer/browsers）已删除/卸载，package.json 与 lockfile
已移除上述条目（lockfile 中 puppeteer 引用归零；删除前已核查 tests/、src/、
web/ 均不依赖 puppeteer，仅验收脚本引用）。删除后复验：`npm test`
288/288、typecheck/lint/build 均退出码 0。验收脚本 `drills/browser-acceptance.mjs` 本身
保留；**未来重跑需先重装 puppeteer-core 并重新下载浏览器**
（`npm i -D puppeteer-core @puppeteer/browsers` →
`npx @puppeteer/browsers install chrome-headless-shell@stable --path <目录>`
→ `PKMS_CHROME=<二进制路径> node drills/browser-acceptance.mjs`）。

## 12.2 进程入口 main.ts 子进程冒烟套件 —— ✅ 已实测通过

新增 `tests/process-main.test.ts`（纳入 `npm test` 常规回归）：每例新建
/tmp 专用目录、显式 PKMS_DB_PATH、启动生产构建产物 `dist/server/server/main.js`。
**路径断言（失败关闭）**：启动日志回显的数据库路径须与临时路径逐字一致，
且库文件须实际落盘于临时目录；另以 sha256 指纹断言项目种子库前后未变。

| 用例 | 结果 |
|---|---|
| 正常启动（health.port 一致、首页 200、SIGTERM 退出码 0） | ✅ |
| exact 模式端口占用 → 退出码 1 + 明确报错、不顺延 | ✅ |
| PKMS_PORT 非法值 → 退出码 1 + 配置错误信息 | ✅ |
| scan 模式默认端口被占 → 顺延、日志明示、health 端口一致 | ✅ |
| 数据库文件损坏（全 0xAB 填充）→ 启动失败、退出码非 0、不监听、损坏文件字节未被改写 | ✅ |

5/5 通过（独立运行与全量运行各一次）。说明：子进程执行不计入 Vitest 进程内
覆盖率，main.ts 在覆盖率报告中仍显示 0%——这是计量口径，不是未测；
其行为由本套件在进程级验证。seedMain.ts 与 web/src/main.tsx 仍无专门套件
（seedMain 由本阶段浏览器脚本流程与历次冒烟间接使用，main.tsx 为 3 行装配代码）。

## 12.3 分支覆盖补强 —— ✅ 达标（branches 85.48% ≥ 85%）

先从阶段 11 覆盖率报告（coverage-final.json 分支图）定位，再写有意义的测试；
未排除文件、未忽略分支、未降阈值、未跳过/弱化任何测试。

新增测试（+47）：tests/coverage-dataformat.test.ts（16）、
tests/web/coverage-dataview.test.tsx（13）、tests/web/coverage-markdown.test.tsx（6）、
tests/web/coverage-trashview.test.tsx（7）、tests/process-main.test.ts（5）。

| 指标 | 阶段 11 | 阶段 12 | 变化 |
|---|---|---|---|
| statements | 86.38% | **89.08%** | +2.70pp |
| branches | 81.35% | **85.48%** | +4.13pp |
| lines | 88.94% | **91.37%** | +2.43pp |
| functions | 86.49% | **87.67%** | +1.18pp |
| dataFormat branches | 78.47% | **97.22%** | +18.75pp |
| DataView statements / branches | 74.1% / — | **98.21% / 95.94%** | — |
| markdown.tsx branches | — | **98.18%** | — |
| TrashView branches | — | **96.96%** | — |

dataFormat 补测覆盖：根节点形态、文档级多错误同报与 10 条上限、counts 一致性、
checksum 篡改、标签/笔记条目上限（500/5000）、标签字段级校验全分支、
笔记字段级校验与 tagIds 全分支、合法变体保真。
DataView 补测覆盖：errText 双分支、备份列表失败/空态、导出成功/失败、
文件过大、预览失败双分支、导入/恢复 CONFLICT 与 PREVIEW_EXPIRED 过期卡及
「知道了」回 idle、一般错误兜底文案、applying 态禁用、titles 为空不渲染清单。
过程修正（均为测试侧问题，实现未改）：有序列表用例数据漏空格与实现正则不符；
行内错误断言需带 ⚠ 前缀正则匹配；purge 确认按钮文案定位修正。

**仍未覆盖的重要分支及原因**：
- src/server/main.ts（32/32 分支）：进程入口，进程内覆盖率口径下不可测，
  已由 §12.2 子进程套件验证行为；seedMain.ts、web/src/main.tsx 同理仍 0%。
- web/src/components/Editor.tsx（49/180 分支未覆盖，branches 72.77%）：
  当前最大剩余池，集中在自动保存重试/草稿恢复/冲突流的时序分支，需要
  fake-timer 与在途请求夹具系统性补测，列入阶段 13。
- NoteList.tsx（23/85）、http.ts（18/69）、App.tsx（16/103）：键盘导航、
  静态文件条件请求、路由边界等长尾分支，列入阶段 13 顺带清理。
- dataFormat 剩余 4 个 cond-expr：已推送对象的防御性字段兜底
  （id/name/color/时间戳的非法回退），在其它校验先行报错的路径下难以自然到达，
  属防御代码，保留并在此明示。

## 12.4 备份加密与自动轮换评估 —— ✅ 评估完成（未实现）

全文见 `docs/09-backup-encryption-evaluation.md`。结论摘要：
- 风险定级：**轮换缺失是确定性问题**（手动备份与 pre-restore 无保留上限，
  随备份/恢复次数单调增长）；**未加密是条件性问题**（备份默认不出本机，
  风险由「拷出本机」触发；同机进程与整盘丢失场景下单加密备份收益有限）。
- 建议顺序：先做保留策略（计数上限 + D6 两阶段确认清理，绝不静默自动删除），
  加密列为待用户决策的可选后续（推荐方案为文件级 AEAD + 用户口令派生，
  否决 SQLCipher 以免推翻 D1/D3）；兼容与回滚方案见 docs/09 §9.6。
- 本阶段未引入任何加密格式、密钥管理或自动删除行为。

## 12.5 目标机复测 —— 未执行

当前执行环境是共享 VM（Ubuntu 24.04.5、4 个共享 vCPU），**不是用户目标机**；
无法访问目标机，故目标机性能/覆盖率复测 **未执行**，不以本 VM 数据冒称。
目标机复现清单（在目标机项目目录执行）：
1. 环境采集：`cat /etc/os-release`、`node --version`、`node -e "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(':memory:');console.log(d.prepare('select sqlite_version() v').get())"`、`nproc`、`free -m`、当前用户与家目录权限。
2. 覆盖率：`npm ci && npx vitest run --coverage`（对照本文件 §12.3 表）。
3. 性能基线：按 docs/06 方法 `node bench/gen-perf-db.mjs && node bench/run-bench.mjs`
   （注意使用 PKMS_DB_PATH，勿用旧名 PKMS_DB，见 docs/06 更正）。
4. 浏览器验收：`PKMS_CHROME=<本机 Chromium 路径> node drills/browser-acceptance.mjs`。

## 12.6 命令与真实结果

| 命令 | 结果 | 退出码 |
|---|---|---|
| `npx vitest run tests/process-main.test.ts` | 5/5 通过 | 0 |
| `npx vitest run tests/coverage-dataformat.test.ts` | 16/16 通过 | 0 |
| `npx vitest run tests/web/coverage-dataview.test.tsx` | 13/13 通过 | 0 |
| `npx vitest run tests/web/coverage-markdown.test.tsx tests/web/coverage-trashview.test.tsx` | 13/13 通过 | 0 |
| `npm test`（全量） | **287/287 通过（34 文件）**（阶段 11 为 240） | 0 |
| `npx vitest run --coverage` | stmt 89.08 / branch 85.48 / lines 91.37 / func 87.67 | 0 |
| `npm run typecheck` | 通过 | 0 |
| `npm run lint` | 0 error（中途为验收脚本补 globals 声明并删 1 处未用变量后达标） | 0 |
| `npm run build` | 通过 | 0 |
| `node drills/browser-acceptance.mjs`（首次） | 浏览器启动被定制构建策略拒绝（退出码 13），结果 JSON 已留档 | 1（见 §12.1） |
| `PKMS_CHROME=<官方 headless-shell> node drills/browser-acceptance.mjs`（补跑，首跑） | 列表页超时，暴露 listTags 前后端形状不一致缺陷（§12.1） | 1 |
| 同上（修复后重跑） | 七阶段全部完成，结果 JSON + 2 张截图留档 | 0 |
| `npx @puppeteer/browsers install chrome-headless-shell` | 下载未完成（网络失败/批准超时），未重试 | 非 0 |

临时资源清理核对：本阶段新增套件（process-main、browser-acceptance）的临时目录
均在用例后删除并断言不存在（pkms-proc-* / pkms-browser-* 残留为 0）。
注：全量运行后发现**既有**测试套件（data/fault/security 等）在 /tmp 留下 28 个
pkms-* 临时目录（虚构数据），系阶段 12 之前既有的清理不彻底现象，非本阶段引入；
已在本次运行后统一删除（残留归零），建议阶段 13 给 helpers 增加统一清理。

## 12.7 剩余风险与阶段 13 计划

剩余风险：
1. 真浏览器验收已补跑完成（§12.1），但三处保留未验证：桌面 Chrome 的
   dialog 单元素焦点循环、Ctrl+N 浏览器级保留拦截、读屏器组合——需目标机
   或人工复核；且验收依赖的浏览器与 puppeteer 已按用户指令在验收后删除
   （见 §12.1 末与 PROGRESS 补记），重跑需先重装。
2. Editor.tsx 时序分支覆盖偏低（72.77%），自动保存/草稿/冲突路径的回归保护
   主要靠现有 9+ 项编辑器测试与人工路径。
3. 备份明文与无轮换（docs/09），等用户决策。
4. 全部指标在共享 VM 测得，目标机未复测。

阶段 13 建议：
1. 在目标机真实桌面 Chrome 复核 §12.1 的三处保留项（需先重装
   puppeteer-core 并重新下载浏览器，命令见 §12.5/§12.6）；
2. Editor.tsx 时序分支系统性补测（fake timers + 在途请求夹具），目标 branches ≥88%；
3. 备份轮换实现（待用户确认保留数与是否自动）；
4. 目标机复测（按 §12.5 清单）。
