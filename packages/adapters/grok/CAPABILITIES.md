# Grok 能力清单

## 基本信息

- Harness ID：`grok`；原生 ACP stdio + `x.ai/*` 扩展，每个 Host Session 使用独立 `--no-leader` 进程。
- 原生会话存储双布局兼容：同时支持 Grok `1.0.x`（`~/.grok/sessions/<encodeURIComponent(cwd)>/<sessionId>/{summary.json,updates.jsonl,signals.json}` 与 `active_sessions.json`）及 Grok `2.0.x [unified]`（`~/.grok/agent-host/sessions/<sessionId>/{meta.json,session.sqlite,usage.json,pending_rewind.json}` 与 `agent-host/session-leases/<sessionId>.lock`）。
- 增量原生验证：Grok unified `2.0.21`（`87734434fd21, public 1.0.112`），2026-12-14，macOS，隔离 `GROK_HOME` 与本地自定义模型端点；覆盖回合结算、冷恢复 resume、同目录/跨目录 fork、rewind、会话导入、用量统计与 subagent 快照。
- 增量原生验证：Grok unified `2.0.9`（`a43f92cc35ed`），2026-12-04，Windows，临时 GROK_HOME 与项目；模型选择、权限切换与恢复不调用模型。
- 原生验证：Grok `1.0.67`（`2fe064390d07`），2026-10-23，macOS，本机登录，隔离 GROK_HOME 与项目；权限探针未调用模型。
- 交付范围：现有预装插件的 ACP 原生提问接入；权限等其余能力保留既有验证记录。
- 原生提问依据：本机 grokgod 的 grok-build 源码 `ask_user_question/types.rs`、`exit_plan_mode/types.rs`、`session/acp_session_impl/spawn.rs`、`session/acp_session_impl/session_mode.rs`，以及 grokgod 补丁 `0011`、`0025`、`0026`、`0027`、`0028`。
- 参考实现：Grok MCP elicitation 的原生请求生命周期；公共 Host Question 校验与投影。

## 能力

| # | 功能 | 必做 | 优先级 | 结论 | 实现位置 | 证据 | 备注 |
|---|---|---|---|---|---|---|---|
| A1 | Manifest | 必做 | P0 | 支持 | manifest.json | test/account-presentation.test.ts |  |
| A2 | 工厂 | 必做 | P0 | 支持 | src/plugin.ts | packages/host-runtime/test/installed-harness-plugins.test.ts |  |
| A3 | 检查 | 必做 | P0 | 支持 | src/grok-adapter.ts、src/acp-transport.ts | test/grok-adapter.test.ts、test/grok-acp-models.test.ts | 启动后读取原生 Model 目录；检查缓存 30 秒后过期 |
| A4 | 创建 Session | 必做 | P0 | 支持 | src/grok-adapter.ts、src/acp-transport.ts | test/grok-adapter.test.ts |  |
| A5 | 执行 Turn | 必做 | P0 | 支持 | src/grok-adapter.ts | test/grok-adapter.test.ts |  |
| A6 | 取消 | 必做 | P0 | 支持 | src/grok-adapter.ts、src/acp-transport.ts | test/grok-adapter.test.ts |  |
| A7 | 只读快照 | 必做 | P0 | 支持 | src/grok-history.ts、src/native-storage.ts | test/grok-history.test.ts、test/grok-adapter.test.ts | Indexed hidden responses require fresh terminal identity plus native execution evidence; real task/subagent completion responses are retained, notification-only/reused no-output groups are ephemeral; zero-Item cancelled native goal workers are retained; 兼容 1.0.x `updates.jsonl` 与 2.0.x unified `session.sqlite` |
| A8 | 持久身份 + resume | 必做 | P0 | 支持 | src/grok-adapter.ts、src/acp-transport.ts、src/native-storage.ts | test/grok-adapter.test.ts |  |
| A9 | 错误与并发 | 必做 | P0 | 支持 | src/grok-adapter.ts | test/grok-adapter.test.ts |  |
| A10 | 关闭 | 必做 | P0 | 支持 | src/grok-adapter.ts、src/acp-transport.ts | test/grok-adapter.test.ts |  |
| B1 | 切换 Model | 原生有则必做 | P1 | 支持 | src/grok-adapter.ts、src/grok-models.ts | test/grok-adapter.test.ts |  |
| B2 | 切换 Thinking | 原生有则必做 | P1 | 支持 | src/grok-adapter.ts、src/grok-models.ts | test/grok-adapter.test.ts |  |
| B3 | 权限模式 | 原生有则必做 | P1 | 受限 | src/permission-modes.ts、src/acp-transport.ts、src/grok-adapter.ts、src/grok-plan-approval.ts | test/grok-acp-permissions.test.ts、test/grok-permission-confirmation.test.ts、test/grok-permission-live.test.ts、test/grok-plan-approval.test.ts、test/grok-acp-plan-mode.test.ts、test/grok-adapter.test.ts | 空闲时可切换 Ask/Auto/Always approve（依赖原生实际状态信号）与 Plan（ACP `session/set_mode`）；`exit_plan_mode` 投影为 Review plan |
| B4 | 无人值守执行 | 必做（支持或明确拒绝） | P1 | 支持 | src/grok-adapter.ts | test/grok-adapter.test.ts | unattended-full-access 映射为 always-approve |
| B5 | Fork | 原生有则必做 | P1 | 支持 | src/grok-fork.ts、src/grok-adapter.ts | test/grok-fork.test.ts、test/grok-adapter.test.ts |  |
| B6 | 跨目录 Fork | 原生有则必做 | P2 | 支持 | src/grok-fork.ts、src/grok-adapter.ts | test/grok-adapter.test.ts |  |
| B7 | 回滚最后一轮 / checkpoint | 原生有则必做 | P1 | 受限 | src/grok-rewind.ts、src/grok-adapter.ts | test/grok-rewind.test.ts、test/grok-adapter.test.ts |  |
| B8 | 工具、命令、文件内容 | 原生有则必做 | P0 | 支持 | src/grok-tool-output.ts、src/grok-file-change.ts、src/grok-adapter.ts | test/grok-tool-output.test.ts、test/grok-file-change.test.ts |  |
| B9 | 审批 | 原生有则必做 | P0 | 支持 | src/grok-adapter.ts、src/acp-transport.ts | test/grok-adapter.test.ts | ACP request_permission |
| B10 | 提问 | 原生有则必做 | P0 | 受限 | src/acp-transport.ts、src/grok-questions.ts、src/grok-adapter.ts、src/grok-history.ts、src/grok-question-record.ts、src/grok-plan-approval.ts | test/grok-questions.test.ts、test/grok-question-record.test.ts、test/grok-history.test.ts、test/grok-acp-elicitation.test.ts、test/grok-acp-questions.test.ts、test/grok-plan-approval.test.ts、test/grok-adapter.test.ts；原生 AskUserQuestionExtRequest / AskUserQuestionExtResponse | 单选、Other、预览文本与取消；多选由共享 Renderer 卡片承载，真机已回传 Alpha + Beta，用户认可卡片样式；对话内默认放置与只读记录依赖 Host/Renderer 公共路径，历史回放映射 native AskUserQuestion `UserAnswered`；倒计时另需 0027 原生元数据；活动重置与倒计时同步需 0028 及原生配置开启；Plan 面试 Chat about this / Skip interview 不投影；`exit_plan_mode` 由独立 Review plan 卡片处理；真实 Desktop 已验收单选与文本；安装版对话内放置与重启后只读记录已验收 |
| B11 | 原生 Subagent | 原生有则必做 | P2 | 支持 | src/grok-subagent.ts、src/grok-subagent-lifecycle.ts、src/grok-goal-helpers.ts | test/grok-subagent.test.ts、test/grok-adapter.test.ts、test/grok-goal-helpers.test.ts | Five completed goal helper histories readable through installed Host after restart; attended Reveal/header checks remain; streaming unclaimed |
| B12 | 自主 Turn | 原生有则必做 | P1 | 受限 | src/grok-adapter.ts | test/grok-adapter.test.ts、test/grok-goal-history.test.ts | Installed goal completion and restart history verified; full pause/resume/Stop/budget matrix pending |
| B13 | 会话用量 | 原生有则必做 | P1 | 支持 | src/grok-usage.ts、src/grok-adapter.ts | test/grok-usage.test.ts、test/grok-acp-usage.test.ts、test/grok-generation-timing.test.ts | 已观测思考或原生确认零思考的请求按全部输出计速；隐藏思考且首个输出为正文时，以正文至响应完成计非思考 Token；思考数未知或整块工具参数不补造计时，Token 和原生费用保留 |
| B14 | 请求级计量 | 原生有则必做 | P2 | 受限 | src/grok-usage.ts、src/grok-adapter.ts | test/grok-adapter.test.ts | 当前发布原生费用快照，不发布 usage.request / usage.history |
| B15 | 接收委派 | 必做（验证项） | P1 | 受限 | src/grok-adapter.ts | test/grok-adapter.test.ts | 执行策略与环境有测试；真实完整委派未验收 |
| B16 | 向下委派 | 原生有则必做 | P2 | 待验证 | — | 本次未进行真实向下委派 |  |
| B17 | Same-turn interjection | Required when native | P1 | Supported | src/grok-interject.ts, src/acp-transport.ts, src/grok-adapter.ts | test/grok-interject.test.ts, test/grok-adapter.test.ts, test/grok-acp-interject.test.ts | `x.ai/interject` on an active user Turn; queue delivery waits for a tool/model boundary; explicit same-turn refusal never cancels |
| B18 | Shared background activity | Optional native capability | P1 | Partial | src/grok-activity.ts, src/grok-background.ts, src/grok-background-items.ts, src/grok-scheduled-origin.ts | test/grok-activity.test.ts, test/grok-adapter.test.ts, test/grok-acp-background.test.ts, test/grok-activity-live.test.ts; shared-panel browser fixtures | Native processes/children avoid duplicate rows; Loop schedules share the summary panel. Settled scheduled-run children are tagged `origin: "scheduled"` and omitted from scoped `thread/list`. Shown appearance accepted; installed navigation, UI controls and broader stability remain unqualified |
| C1 | 展示元数据 | 必做 | P1 | 支持 | manifest.json、src/permission-modes.ts | test/account-presentation.test.ts、test/grok-permission-modes.test.ts |  |
| C2 | 手动安装指引 | 必做 | P1 | 支持 | manifest.json | test/installation.test.ts |  |
| C3 | 版本检查与更新 | 必做 | P1 | 支持 | src/installation.ts | test/installation.test.ts |  |
| C4 | 首次安装 | 可选 | P2 | 支持 | src/plugin.ts | packages/host-runtime/test/installed-harness-plugins.test.ts |  |
| C5 | 自定义启动路径 | 条件必做 | P1 | 支持 | src/command.ts、src/plugin.ts | test/grok-command.test.ts | CODEXHOST_GROK_COMMAND |
| C6 | 会话导入 | 可选 | P2 | 支持 | src/session-import.ts、src/native-storage.ts | test/session-import.test.ts | 扫描 1.0.x 与 2.0.x unified 双存储并合并运行租约 |
| C7 | 全局用量统计 | 可选 | P2 | 支持 | src/usage-statistics.ts、src/native-storage.ts | test/usage-statistics.test.ts | 读取 1.0.x `updates.jsonl` 与 2.0.x unified `usage.json` |
| C8 | 账号额度 | 可选 | P2 | 支持 | src/grok-credits.ts、src/grok-adapter.ts | test/grok-credits.test.ts |  |
| D1 | Workspace / 构建 | 预装时必做 | P1 | 支持 | tsconfig.json、package-lock.json | 既有 Workspace 注册 |  |
| D2 | 预装清单 | 预装时必做 | P1 | 支持 | scripts/release/harness-plugins.json | 既有预装清单 |  |
| D3 | 加载测试 | 预装时必做 | P1 | 支持 | src/plugin.ts | packages/host-runtime/test/installed-harness-plugins.test.ts |  |
| D4 | 文档 | 预装时必做 | P1 | 支持 | docs/harnesses/grok/ | docs/index.md |  |
| D5 | 其他 | 可选 | P2 | 不适用 | — | 无需新增插件或展示分支 |  |

## Model 目录检查

检查先完成 ACP 初始化与原生 `session/list`（如支持），再通过 `_x.ai/models/list` 读取当前目录；不创建 Session、不发送 Prompt，也不补造 Model。该扩展返回 Method not found 时兼容使用初始化目录；其他错误或无效目录按现有检查错误返回。

检查结果按 cwd 缓存 30 秒，显式 `refresh` 绕过缓存。初始化可能早于认证后的目录恢复，原生目录再次变化后由后续检查取得；缓存过期本身不会轮询或主动刷新已经打开的 Picker。

## 受限与已知缺口

- Checkpoint rollback: implemented through optional `history.rollbackToCheckpoint` and native conversation-only rewind; validates exact retained Turn identities and supports an empty prefix. Isolated 1.0.45 real-model history trial passed; installed Desktop acceptance is pending. Legacy unmarked goal-control history is rejected before mutation.
- `/grok-goal`: implemented native objective / optional trailing budget / status / pause / resume / clear routing. Local no-goal controls and same-ID reopen passed on 1.0.45 with zero model calls. Independent background continuation, installed completion and restart history are verified. The full installed active-control/budget matrix remains unqualified; B12 remains limited. Host owns no goal scheduler or goal state.
- Installed Desktop 26.1027.30824 completion and restart-history acceptance passed after Karl's manual restart. Further installation/restart remains user-controlled; running sessions must not be stopped automatically.

- B1、B2：模型设置兼容旧版 `_meta.model.Ok` 与 unified `_meta.modelState.currentModelId` 回执；显式错误与空值仍拒绝。
- B3：Grok 的权限扩展没有 RPC 回执，`session/info` 和 `configOptions` 不包含权限。旧版读取实际权限开关，unified 读取匹配 Session 的明确模式变更结果；`Unchanged` 无法证明更宽松模式已生效，需要先确认 `ask` 再重新请求目标模式。生效确认必须取自原生权限管理器的实际状态，不能由发送结果推断。仅在无活动 Turn 或压缩操作时切换；通知作用于独立进程内的匹配会话。原生受管策略和 Auto 功能开关始终生效。Plan 使用 ACP `session/set_mode`，与 YOLO/auto 独立；`exit_plan_mode` 投影为 Review plan（Stay / Approve and implement / Exit without implementing）。Picker 跟随 `current_mode_update`。面试题 Chat about this / Skip interview 仍不投影。
- B10：`_x.ai/ask_user_question` 和 `_x.ai/exit_plan_mode` 经 extMethod 接入；Grok 插件负责原生答案格式和生命周期。多选复用 Host multiple 与答案数组，通过共享 Renderer 卡片承载（默认对话内，Appearance 可改回 Composer 上方）；纯单选/文本保留原生 Desktop 提问。Grok 自行决定超时，Host 不合成计时器或自动作答；倒计时与 Desktop 活动转发仅在共享提问卡片上提供，纯文本问题组仍走原生 Desktop 卡片，矩阵对这两项标为部分支持。Plan 面试专属按钮不投影。活动重置通过可选 questionActivity 与原生确认同步，需补丁 0028 及原生配置开启。安装版对话内放置与重启后只读记录已验收。详见 `docs/harnesses/grok/questions.md`。
- B12、B14、B15、B16：范围见表中备注；自主 Turn 与委派能力保留既有边界。

## 插件外改动

- `docs/harnesses/grok/permission-modes.md`、`docs/harnesses/grok/plan-mode.md`、`docs/index.md`：权限接线、Plan picker、`exit_plan_mode` 批准卡片与验证范围。
- `docs/architecture/harness-plugin-architecture.md`：更新 Grok 当前权限语义。
- `openspec/specs/harness-permission-mode-control/spec.md`、`openspec/specs/grok-cli-acp-session/spec.md`：会话内切换与原生确认要求。
- `.agents/skills/codexhost-add-harness/references/implementations.md`、`spec-session-core.md`：移除过期的 Grok 创建时固定权限示例。
- `packages/host-runtime/test/external-thread-runtime.test.ts`：Grok 恢复夹具使用 live 能力，验证保存的权限仍经 open 传入。
- 原生提问文档：`docs/harnesses/grok/questions.md`、能力边界、三种语言 README、MCP/Computer Use 依赖说明及 `docs/index.md`。
- 公共产品扩展：浏览器安全的待答问题/回复/活动 RPC、Host 多选路由及 Renderer 复选框卡片；不按 Harness ID 分支。Harness Question 契约已具备 multiple；活动同步新增可选 HarnessSession.questionActivity，旧插件保留兼容。

## 验证记录

| 层次 | 命令或方式 | 结果 |
|---|---|---|
| unified 2.0.21 存储兼容 | `npx tsc -b packages/adapters/grok`、`node tools/check-boundaries.mjs`、`npx vitest run --config tests/vitest.config.js packages/adapters/grok/test/` 及隔离 `grok 2.0.21 [unified]` 全链路验证 | 通过；1.0.x / 2.0.x 双布局回合结算、冷恢复、同目录/跨目录 fork、rewind、会话导入、用量统计与 subagent 快照均验证通过 |
| unified 增量 | 2.0.9 Windows；115 项聚焦测试，含 3 项真实 CLI 验证；打包后经真实 Host Loader 加载 | 通过；Auto / Grok 4.7 模型选择、权限重复切换、同 ID Resume、策略拒绝；modelCalls=0；插件入口创建、模型与权限切换、关闭通过。未做真实 Desktop 或完整委派验收 |
| 原生边界 | 1.0.67 隔离协议探针 | 带 `_` 前缀的通知实际改变权限管理器；无前缀被拒绝；modelCalls=0 |
| Adapter 与 Transport | Grok 包测试；关闭与并发改动后增量复验 | 通过：首次全包 251 项；随后含 Host / Renderer 的 118 项及 ACP 增量 10 项均通过 |
| 类型 / 格式 | npm run typecheck；改动 TS 文件 ESLint 与 Prettier 检查；git diff --check | 通过 |
| 真实原生验收 | CODEXHOST_GROK_PERMISSION_LIVE=1 的原生测试；macOS，1.0.67，本机登录，grok-4.7，local | 切换、重复选择、同 ID Resume 均通过；modelCalls=0 |
| 插件加载 / Host | buildHarnessPlugin + 临时根 loadHarnessPlugins；external-thread-runtime.test.ts | 通过；未修改 Host / Renderer 生产代码 |
| 原生提问：Adapter / ACP | Grok 包与 installed-harness-plugins.test.ts | 342 项通过、2 项跳过；覆盖真实 SDK stdio 派发、先权限解决后提问的问题回传与清理；对端为协议夹具 |
| 原生提问：构建 / 类型 / 静态检查 | npm run build:typescript；npm run typecheck；改动 TS 的 ESLint / Prettier；node tools/check-boundaries.mjs；git diff --check | 通过；Markdown 在仓库默认 Prettier 忽略范围内，新提问文档另以空 ignore 文件检查 |
| 原生提问：真实模型 / Adapter | grokgod、grok-4.6、隔离目录；通过真实 GrokAdapter 自动回复 Alpha | Host Question 已发出并接受回复，原生 AskUserQuestion.UserAnswered 记录 Alpha；不代表 Desktop 界面验收 |
| 原生提问：Desktop | 2026-10-26，更新应用并重启后的新 Grok 会话；人工单选与文本回复 | 通过：Alpha（40.096 秒）、Other + notes hello（16.467 秒）；原生 UserAnswered，均早于 120 秒超时；未验收预览或 Plan 专属控件，未运行 SSH / Windows 或完整委派 |
| Plan session mode / Review plan | grok-plan-approval、grok-acp-plan-mode、grok-adapter、grok-permission-modes、grok-acp-session-rules | Adapter/ACP 夹具覆盖 picker、`set_mode`、空计划批准与 fail-closed 取消。安装版 Desktop Plan 卡片未验收 |

多选实现验证：440 项聚焦测试通过、2 项 opt-in 原生测试跳过；真实 grokgod / grok-4.6 经 GrokAdapter 自动选择 Alpha + Gamma，原生 UserAnswered 保留两项。共享卡片、Host 边界及多选 ACP 回传均有测试。安装版 Desktop 人工多选已在 117.012 秒后回传 Alpha + Beta，用户确认功能正常；用户已认可 Grok 卡片样式；允许 Other 的单选组也使用共享卡片以保留聊天输入框。只读倒计时需 grokgod 0027，用户已确认显示并递减；活动重置及同步需 0028 与原生配置开启，22:34 JST 手动重启后，用户确认交互会重置倒计时；该次最终由原生超时选择推荐 Alpha，未提交多选答案，未测量最后交互至超时的精确时长。

## Goal and checkpoint implementation evidence (2026-10-30)

- Current native trial version: Grok `1.0.45 (2bdd1d6a6369)` at `/Users/karlchow/.grokgod/bin/grok`; the earlier 1.0.67 permission result above is separate evidence.
- Implementation: `src/grok-commands.ts`, `src/grok-rewind.ts`, `src/acp-transport.ts`, `src/grok-adapter.ts`. Transport preserves update-level host-Turn metadata and waits for matching persisted prompt/rewind terminal records.
- Public extension: optional browser-safe `history.rollbackToCheckpoint`, `RollbackToCheckpointSessionInput`, generic Host dispatch and Mapping Store expected-revision prefix replacement. Unsupported adapters reject the new open kind. No Harness-specific Host or Renderer branch was added.
- Regression evidence: `test/grok-commands.test.ts`, `test/grok-rewind.test.ts`, `test/grok-acp-history-settlement.test.ts`, Adapter tests, Host multi-Turn rollback tests, Mapping Store conflict tests and legacy capability-schema coverage.
- Native opt-in test: `CODEXHOST_GROK_GOAL_HISTORY_LIVE=1` verifies local controls/reopen without inference; `CODEXHOST_GROK_MODEL_HISTORY_LIVE=1` verifies real model-backed checkpoint rewind. Both isolate GROK_HOME/project, preserve workspace sentinel contents and close only their own processes.
- User-facing limitations and matrix criteria: `docs/harnesses/grok/goals-and-history.md`. The isolated native trials left installed sessions untouched; installed acceptance used Karl's subsequent manual restart.

## Shared native goals

Desktop Goal-mode entry: curated `/goal` admits the new-chat opening Turn; the matching `thread/goal/set` shares in-flight creation or acknowledges the same confirmed native ID/objective/budget/active state. The isolated native alias + duplicate-set + worker + pause/reopen/clear trial passed. Installed completion and restart-history presentation also passed; the broader control matrix remains pending. Model-created goals from ordinary natural language require a missing native creation tool; native `update_goal` only updates progress/completion of an existing goal.

The Adapter emits `turn.autonomous.started` followed by `turn.started` before worker Items; full Host regression covers projection and native identity persistence. The real-executable full Host trial passed worker projection, pause with a cancelled native terminal/mapping, and clear (`CODEXHOST_GROK_GOAL_HOST_LIVE=1`). Installed Desktop completion and post-restart reads also preserve the worker identity. Native-only tests do not qualify untested Desktop control behavior.

P1: optional public goals capability, native goal accounting and autonomous worker observation are implemented. Native hidden goal input is hydrated from persisted Prompt Index boundaries; real terminal IDs remain required. Focused regressions: `test/grok-goals.test.ts`, autonomous worker test in `test/grok-adapter.test.ts`, Host goal routing/unknown-plugin test. Native 1.0.45 active-control acceptance passed creation, worker observation, cancelled terminal identity, pause, same-ID paused reopen and clear (`CODEXHOST_GROK_GOAL_CONTROL_LIVE=1`). The disposable full-Host completion trial passed with an explicit Always approve policy and 150,000-token test budget: completed parent, clear, at least five readable helper histories and correct file (`CODEXHOST_GROK_GOAL_HOST_COMPLETE_LIVE=1`). A separate native TUI run reached budget_limited; installed shared-panel budget and full control behavior remain unqualified. Native goal scheduler stays in Grok; no Host-managed fallback.

## Background responses and goal helpers

- One native history classifier supplies replay, background settlement and usage. Completion-name prefixes are not origin markers. Real response backfill preserves existing Host mappings and native rewind checkpoints; reused IDs with execution fail explicitly.
- Completed-goal clear waits for worker/summarizer completion within the existing operation deadline, with no delayed clear after timeout or replacement. Active/paused-goal clear and pause keep native cancellation.
- Standalone helpers retain child/session/attempt/parent identity. Live publication waits for the worker terminal key; replay places pre-input planners and post-terminal summaries by that key. Unknown ownership creates no guessed parent. Native descriptions/models survive; generic type is not a role.
- Natural-language goal creation is unsupported pending a model-facing native creation tool. Desktop `/goal` and `/grok-goal` are the qualified entry points.
- Regression coverage: Grok history/usage/Adapter/transport/lifecycle and full Host goal-worker/child-transcript fixtures. Installed completion and restart-history acceptance passed on Desktop 26.1027.30824; broader lifecycle and edit/rewind checks remain separate.

- Pre-worker planning approvals: the shared interaction contract needs an active Turn. A planner approval before worker admission cannot be presented as a parent interaction; native planning can pause. Native permission policy must be selected deliberately; the Adapter does not elevate it.

Goal presentation: Desktop `/goal` creation omits the static status reply; explicit `/grok-goal` controls retain it. Successful autonomous settlement publishes native persisted closing messages before the Turn completes and assigns the final-answer phase. Persisted summarizer splitting matches the full raw native output rather than its bounded display summary. Full-Host regressions cover streamed and PersistOnly answers with helper bookkeeping; installed live completion presentation passed attended acceptance.

Goal history restoration: the first durable worker displays the native `goal_created` objective as `/goal <objective>` without adding a Turn or checkpoint. Native user/terminal timestamps retain worker and child elapsed time. The optional generic `goals.readLastCompleted()` capability returns validated native completion accounting after clear; Host replays completion display with current goal null and discards restoration on concurrent goal changes. Focused disk-reader and Host regressions cover original request, timing, no native mutation and concurrent reads. Opened idle helper recency uses native Turn times; unhydrated list recency remains Mapping Store based. Installed restart/reopen presentation passed attended acceptance.

Installed evidence (2026-10-31, macOS, Desktop 26.1027.30824): user-confirmed live completion and restart history, plus read-only Host verification of one original request, one final answer, stable worker/checkpoint identity and five completed nonempty helper transcripts. Native timing retained 205,383 ms worker duration and 275 seconds goal elapsed with current goal null. Focused implementation checks: 500 passed, six opt-in skipped; TypeScript/plugin build, typecheck, changed-file lint/format and boundaries passed. This qualifies the shared completion/restart row, while full installed controls, budget, edit/rewind and attended helper Reveal/header checks remain open.

## Background activity presentation

The optional generic Session `backgroundActivity` capability exposes native Run/Monitor process snapshots, Loop registrations and genuine child agents. Native-associated processes use Desktop's **Background processes** and terminal output. Genuine children use native **Subagents**, including active rows and completed counts. Loop schedules and restored processes without native associations appear in **Background activity** inside the native thread-summary panel. There is no additional composer entry, duplicate process/child row or standalone activity pane. Goal and Plan retain independent state.

The section follows native summary typography, density and collapse behavior. Expanded Loop rows separate the first prompt line as a heading and preserve the remaining exact prompt lines under a collapsed **Schedule instructions** disclosure. **Open latest run** resolves a real child and uses the current parent's guarded native child callback, without requiring a sidebar row. Missing or ambiguous ownership fails explicitly.

Native controls: `x.ai/task/list`, `x.ai/task/kill`, `x.ai/scheduler/delete`, `x.ai/subagent/get`; retry underscore-prefixed ACP forms only after explicit method-not-found. Native scheduler persistence supplies the registry and next-run restoration; no scheduler-list RPC is assumed. Native scheduling stays in Grok, and `/loop` forwards to its native handler. Detached command Items retain native identities, output, exit evidence and truncation. Running and pending Loop children are materialized at Session scope through public Host contracts. Settled runs appear in a bounded activity list and receive a Thread link on read or indexed lookup, without guessed parent Turns or dependence on a mounted custom section.

Verification: isolated native Monitor and recurring Loop trials cover actual output, restoration, concurrent parent input, stop/delete and cleanup. The installed Renderer generation has 31 browser checks and 13 focused Renderer unit tests covering shared-panel ownership, context switches, stale replies, native content, typography/disclosure and child navigation. User screenshots after the 2026-11-02 manual restart accept the shown shared-panel appearance, heading/instructions, countdown, native completed-child counts and visible composer. Installed **Open latest run** success, native UI stop/delete, Loop-only initial access and broader stability remain unqualified; the earlier flashing and missing-composer reports have no established root cause. The feature remains partial. See the [verification matrix](../../../docs/harnesses/grok/background-activity.md#validation-and-limits).
