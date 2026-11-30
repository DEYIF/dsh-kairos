# Kairos Personal — 交接说明

> 版本 v23 · 2026-11-30 · 事件关联与硬日程感知

> v23 变更：**Unit 子服务的 `interruptionPolicy`、Fact→Event/Unit 关联、单主交付物**。
> `kairos_unit_rebuild` 的每个 service 可以声明 `direct`/`sense`/`plan`；会议、考试等硬日程
> 的纯提醒在 inbox prompt 中默认 `sense`，到期先让 Router 感知环境。新增
> `kairos_fact_link_event`，把已有未关联 Fact 收编到 Event/Unit，避免同一件事并行生成
> 两个 Worker；交付物默认只建一个主报告，汇报提纲并入报告。当前 **32 个 Host 源文件
> 5,497 行 + client.js 349 行 + 19 个测试文件 2,724 行、122 tests**，build
> `lib/index.js` 193.73 kB；v23 代码 `15ea5eb`。
>
> 版本 v22 · 2026-11-30 · 会议调研报告主动服务

> v22 变更：**busy 结束 + 10 分钟的 plan 投递、只读工作区检索、报告版本与飞书附件**。
> `AvailabilityStore` 提供全局忙碌；`interruptionPolicy=plan` 到期只唤醒 Router，不直接
> 播报。Router 可查工作区，已有材料用 `kairos_report_record` + `kairos_fact_deliver`，
> 缺材料用 `kairos_work_request` 建 Worker。报告按 `reportId` 追加版本；Ticket 完成后
> 附件复制到 dataDir/work/kairos-results 再投递，避免 bridge 文件根拒绝旧路径。
> 实机已验证：plan fact → work request → 35,759 B 报告 → 飞书附件；旧 ticket 的附件
> 路径已手工修正并成功发送，自动 staging 代码已随最终构建重启，待下一条 ticket 验证。
> 当前 **32 个 Host 源文件 5,497 行 + client.js 349 行 + 19 个测试文件 2,724 行、
> 122 tests**，build `lib/index.js` 193.73 kB；v22 代码提交 `28e0401`。
>
> 版本 v21 · 2026-11-30 · 最小 IDF 多模态 Sense demo
> v21 变更：**最小 ESP-IDF 固件 + 摄像头主信号的提醒决策**。`firmware/lckfb-szpi-idf-minimal`
> 只保留 GC0308 / ES8311 / ES7210，所有设备共用一路新 I2C；`/snapshot`、`/record`、
> `/audio`、`/tone` 可用。Host 侧新增 `interruptionPolicy=sense`：提醒到期先
> `kairos_device_sense`，5 帧 + 5 秒音频经 Qwen VLM/ASR 生成 Observation，再由
> `kairos_fact_deliver` 选择语音/文字。实机已验证：遮挡摄像头 → Router 判定遮挡 →
> 语音提醒；`/audio` 曾只读首个 TCP 分片，现已循环读满 `content-length`，完整 TTS 可听。
> 当前 **29 个 Host 源文件 4,816 行 + client.js 349 行 + 18 个测试文件 2,390 行、109 tests**，
> build `lib/index.js` 166.84 kB；duet 全双工语音前台通过 profile insert 接入：
> 转写先写 Observation，再由 `kairos_duet_say` 回到同一前台；官方 `14-handheld` 仍因
> 新旧 I2C 驱动冲突不可用，屏幕/触控不在本固件内；上游 `src/` 仍 0 改动。
> v20 变更：**独立 dataDir/configDir + 短语音 + ESP32 UI/按需感知**。插件导出 `Config`
> （`dataDir` 默认用户数据目录、`configDir` 默认用户配置目录、`voiceMaxChars` 默认 60）。
> **最终部署**：`dataDir=E:\Kairos\data`，`configDir=E:\dsh-kairos\config`；
> config 作为项目强依赖进 Git；旧 `E:\dsh-kairos-state` 的 prompts/work/tts 只做一次性归档，
> 宿主 `orchestrator.sqlite`/`worker-bin` 保留；venv 在 `E:\Kairos\tools\esphome-venv`。
> 事实/事件/Unit/inbox seen 在 `data/state.json`；work、tts、voice、observations、
> inbox/outbox/logs/run 在 data；可编辑 prompts/kairos-memory-rules 在 config。
> `Fact.speech` 只给 ESP32 读一句，飞书保留全文。ESP32 增加 LVGL 三按钮 + FT5x06、
> SENSE → device API → Router、GC0308 snapshot、ES7210 + voice_assistant listen。
> 真实摄像头仍黑图；触摸/物理按钮仍需实机确认。v20 代码提交 `f98c979`，
> configDir 补丁提交 `d2e6178`；最终 E 盘 data/config/tools 布局 `7526ceb`。
> 当前 **24 个源文件 3,452 行生产 + client.js 349 行 + 12 个测试文件 1,650 行、83 tests**，
> build `lib/index.js` 119.54 kB；上游 `src/` 仍 0 改动。
> v19 变更：**主动服务单元 + 多 Channel 投递**。`Event → ProactiveUnit → ServiceAction(Fact)`：
> 事件有 revision，Unit 有 `draft/active/stale/cancelled`；事件更新/取消后 Unit 变 stale，
> 暂停所有子服务，`watchUnits` 直接 prompt Router，用 `kairos_unit_rebuild` 按 `serviceKey`
> 全量重建（或 `kairos_unit_cancel`），已完成服务保留历史。`Fact.channels[]` 支持逐渠道
> fanout 和独立幂等；`resolveChannelPlan` 按显式 channels/targets 或 importance 决定实际渠道，
> high/critical 的纯提醒可加 ESP32 语音，normal/low 只发消息，交付物不自动加语音。
> 新增 `src/units.ts`、`src/delivery.ts`、`src/unit-service.ts`、`src/unit-watch.ts`。
> v19 代码提交：`0104d25`。
> live：受控 Unit 从 stale 重建为 active；事件改期后再次重建；high 提醒同时发飞书 + ESP32。
> 当前 **22 个源文件 2,991 行生产 + client.js 367 行 + 10 个测试文件 1,411 行、67 tests**，
> build `lib/index.js` 101.89 kB；上游 `src/` 仍 0 改动。
> v18 变更：**M1a ESP32 输出端点**。新增 ESPHome 设备配置和固件工程
> `firmware/lckfb-szpi-esp32s3/`（立创实战派 ESP32-S3；ST7789/ES8311/PCA9557；
> `esphome config` 与 `esphome compile` 已通过），主机桥
> `scripts/esp32-bridge.py`（SAPI 中文 WAV + ESPHome 原生 API），Kairos 的
> output-only `kairos-esp32` Channel 与 Router 工具 `kairos_device_say`。M1a 只做
> 输出，不把 ESP32 变成持续感知 Source；麦克风/摄像头/唤醒词留给 M1b/M2。已实刷
> COM7，扬声器可用；屏幕字库/音量问题暂缓。
> v17 变更：**Worker 收尾、完成回投和工具说明外置**。`memory-due` 规则加 5 分钟时间盒：
> 优先 Markdown，主交付物存在就 `orchestrator_report`，不继续做 DOCX/PDF/校验循环。
> 新增 `src/workers.ts` 的 `watchWorkers`：open Ticket 的 running assignment 超过 5 分钟
> 仍未结束时，向 `worker-<ticketId>` 发一次 `steer`，要求立即报告现有交付物；只
> steer，不强杀、不伪造完成。`scripts/feishu-bridge.mjs` 修复 Windows `\\?\` 扩展路径：
> `realpathSync` 前归一化，否则附件会被误判不存在。新增 `src/tool-prompts.ts`：
> `stateDir/prompts/tools/<tool>.md` 覆盖主 description，`<tool>.json` 覆盖顶层参数说明，
> 缺文件/空文件/无效 JSON 回退内置。
> live 证据：Ticket `a87fea587c148bceceaf1197f54a1fc0` 的 Worker 11 秒完成并报告 ready；
> outbox `kairos-result:a87fea...` 状态 sent；飞书文字
> `om_x100b7fb45b0814b0c0bebc77356e208` + 文件
> `om_x100b7fb4529e34a0c0862f94da0ee54`（`test-note.md`）。同一条结果最初因 `\\?\` 路径
> 被 bridge 判为“attachment does not exist”，修复后重试成功。⇒ 完成 Ticket → 文字 +
> 文件回飞书整段已真实跑通；5 分钟 steer 只有单测，未 live 触发。
> 当前 **17 个源文件 2,267 行生产 + client.js 367 行 + 8 个测试文件 1,199 行、53 tests**，
> build `lib/index.js` 69.87 kB；上游 `src/` 仍 0 改动。
> v16 变更：**事件记忆与可编辑 prompt 已落地**。新增 `EventStore`（Event 为节点，
> facts/cues/links 挂在事件内，link 只向前；ActionFact 用 `eventId` 关联事件）、
> `kairos_event_upsert`/`kairos_event_list`、`kairos_fact_update`；inbox 每批带相关事件和
> 最近上下文，Router 可把同一会议的多条消息合并到一个事件，并可从“我还没准备大纲”这类
> 隐藏需求生成任务事实。新增 `safety.ts`：转账/支付、删除/移除成员在工具和 `emitFact`
> 两层降级为提醒或拒绝。Router prompt 外置到 `E:\dsh-kairos-state\prompts\{inbox,agenda,ticket}.md`，
> 文件缺失或缺少必需占位符时回退内置模板；inbox prompt 现已带 `{{now}}`，事件未发生但需
> 提前准备的任务用当前时间作 `dueAt`。
> live 证据：回放 5 条截图消息 → 事件 `3e84201a-a1c7-4520-80f2-b110c1b66968`（3 facts、
> 1 cue），任务事实 `0f765068-d210-4755-a6e6-8bd037ab0c01`（ticket、eventId、stored；会议
> 已过，Router 未强行设 dueAt）。第二轮回放“明天下午三点产品评审会/还没准备材料” → 事件
> `f361efd2-50ac-4592-9293-db62b7ca5610`，任务事实
> `1c8172ad-1e15-46ec-ba4d-816f9cb63b5a`（ticket、dueAt=now、done、emissions=1）→
> Trigger → Ticket `851d2c4e9500b34e4effa08d50ccaabe`。Worker 产出
> `新版首页改版方案-产品评审材料-2026-11-27.md`（33,069 B），但迟迟不结束，已人工 stop；
> 因此“自动建 Ticket”已验证，“完成 Ticket 后自动回飞书”仍靠 v14 分段证据，未在本次整段重跑。
> 当前 **15 个源文件 2,043 行生产 + client.js 367 行 + 6 个测试文件 1,001 行、45 tests**，
> build `lib/index.js` 64.15 kB；上游 `src/` 仍 0 改动。
> v15 变更：**Kairos 有了脱离当前 DSH 会话的手动后台运行方式**。`scripts/kairos.ps1` +
> `scripts/kairos.cmd` 注册无触发器的 Task Scheduler 任务 `Kairos-Supervisor`；`start` 手动
> 拉起 supervisor，supervisor 再拉起 3083 与飞书 bridge，`stop/status/logs` 走 launcher。
> Task Scheduler 的父进程是 `svchost`/Task Scheduler，不是当前会话。**没有开机自启**，
> 登录后要手动 `kairos.cmd start`；它不是 Windows 服务，不提供睡眠唤醒或跨重启恢复。
> 关键修复：server 启动前设置 `ELECTRON_RUN_AS_NODE=1`（否则 Electron 按 GUI 启动并误加载
> desktop profile）；把 `D:\Git\usr\bin` 前置到 `PATH`（上游 setup 用 `env` 探测 GitHub CLI，
> 缺它会报 `spawn env ENOENT`）；启动前删除 `E:\dsh-kairos-state.lock`（proper-lockfile 的
> 目录，不是空文件）。修复后 `/kairos/api/overview` 从 400 恢复 200，面板可读。
> live 证据：`start` 输出 `Kairos is running.` 与 3083/bridge ready；`stop` 后 3083/8788
> 释放；再次 `start` 成功；supervisor/server/bridge 三个 PID 正常。当前 **12 个源文件
> 1,476 行生产 + client.js 367 行 + 5 个测试文件 872 行、38 tests**，build
> `lib/index.js` 45.09 kB；上游 `src/` 仍 0 改动。
> v14 变更：**飞书交付件附件已接通**。`OutboundMessage` 增加可选 `attachments`；`deliverCompleted`
> 读取 `ticket.execution.directory`，收集 Worker 产出的文档/表格/图片（最多 5 个、单个 ≤20MB），
> 跳过 `_`/`.` 开头的辅助文件和 `node_modules`，随结果写入 Outbox。`kairos-inbox` 的 Channel
> 把附件路径 POST 给 bridge；bridge 先发结果文字，再用
> `lark-cli im +messages-send --file <相对路径>` 逐个上传，每个文件独立幂等键。
> bridge 新增 `--files-root`（默认 `<stateDir>/work`），只接受根目录内真实文件；越界 502。
> live 证据：测试文件 `...\work\_kairos-file-test\报告-文件发送测试.md` → 文字
> `om_x100b7f4f94a8a4a8c1c85f5397dae9b` + 文件 `om_x100b7f4f946358b0c0f663237503205`；
> `README.md`（根目录外）被 502 拒绝。测试文件已删除。**尚未用一条真实完成 Ticket 重跑
> 整段**；附件收集由 hermetic 测试覆盖，上传链路由 bridge live 覆盖。当前 **12 个源文件
> 1,463 行生产 + client.js 367 行 + 5 个测试文件 872 行、38 tests**，build `lib/index.js`
> 44.74 kB；上游 `src/` 仍 0 改动。
> v13 变更：**飞书消息 A/B 已真实打通**。`Fact` 新增结构化 `channel`（source/thread/address），
> `notify`/结果回投时优先用它；`kairos-inbox` 的 `SourceChannel` 通过 bridge 的 loopback
> `POST /send` 发回来源群（`lark-cli im +messages-send`，幂等键 `sha1(message.id)`）。
> bridge 新增 `--chats` 白名单、`--types`、`--send-port`，非白名单会话/非文本直接丢弃；
> `<stateDir>/kairos-memory-rules.md` 每次整理被读取，用来收窄“什么值得记”。
> live 证据：真实群「Kairos 记忆测试」的 @ 消息 `om_x100b7f4ec74b4cb4c4e72f71c7de019`
> → 事实 `496a5ea3-...`；非 @ 消息 `om_x100b7f4ea97ef0a0c1d06c4f7695743` 也进入 inbox
> 并被 Router 处理（无记忆价值，未建事实）；`/send` 自检与带 channel 的 notify 测试
> 已回群。当前 **12 个源文件 1,420 行生产 + client.js 368 行 + 5 个测试文件 816 行、
> 36 tests**，build `lib/index.js` 42.82 kB；上游 `src/` 仍 0 改动。
> v12 变更：**只读记忆/议程面板已落地并 live 验证**。Host 半边 `src/panel.ts` 注册
> `GET /kairos/api/overview`（同源、只读、no-store）；Client 半边 `client.js` 通过
> `sidebar.panellist` + `main` slot 注册「Kairos」入口，每 8 秒轮询，展示 FactStore
> 计数（stored/waiting/due/done/cancelled、reviewed/pendingReview）、到期提醒、长期记忆、
> 最近完成/取消、关联 Ticket 与 evidence。`dsh.client` 用 `platform:'web'` +
> `immediately:true`；`src/index.ts` 的 inject 增加 `webServer`。3083 boot graph 已包含
> `dsh-kairos` Client 模块；headless Chrome 点击侧栏后主面板正常渲染，控制台无异常，
> 截图 `docs/panel.png`。当前 **12 个源文件 1,314 行生产 + client.js 367 行 + 4 个测试
> 文件 701 行、30 tests**，build `lib/index.js` 39.25 kB；上游 `src/` 仍 0 改动。
> 面板是只读投影，不写事实、不改 Policy/Ticket/议程状态；写入仍只能走 Router 工具。
> v11 变更：**stateDir 已迁到 E 盘**。`C:\Users\deyif\.dsh\state\kairos` → `//?/E:/dsh-kairos-state`
> （profile `cordis.patch.yml` 同步改）；旧目录完整复制为回滚副本，暂不删除。迁后重启验证：
> `health.runtime=ready`、`health.kairos-memory=ready`（8 条事实，2 条 waiting）、
> `health.kairos-inbox=ready`（路径 `\\?\E:\dsh-kairos-state\kairos-inbox`）、
> `health.kairos-agenda=ready`；outbox 两个旧结果文件仍在。DSH 会话目录本轮仍留在 C，
> 因为迁移会改变 workspace 编码；下一步再决定是否独立 `DSH_HOME=E:\...`。
> v10 变更：**补上了 agenda tick**。新增 `kairos-agenda` Source（`src/agenda-kind.ts`、
> `src/agenda.ts`）：每 900 秒（可配）把 `status='stored'`、`delivery!='notify'` 且未审视的
> 长期记忆交给 Router；Router 若判断值得安排工作，必须先 `kairos_fact_record` 一条
> `delivery='ticket'`、`dueAt=now` 的任务事实，再由 memory Source 走 Policy/Eval/Ticket。
> agenda 本身不执行、不直接建 Ticket。live 验证（60 秒测试间隔）：seed 事实
> `agenda-live-1` → reviewed 键 → Router 任务事实 `62207a53-a05d-4478-8c12-5844dc601a1f`
> → Trigger → Eval accept → Ticket `5f2739e7135bdd9f14e72542352ee066`（“准备周末观展计划”）；
> 该 Ticket 后被人工 stop，Worker 未完成交付物。v10 当时 11 个源文件 **1065 行生产** + 3 个测试
> 文件 **518 行、27 tests**，build `lib/index.js` 36.48 kB；上游 `src/` 仍 0 改动。
> v10 缺口：可见通知、真实飞书群/微信适配器、冷却/安静时段、设备动作、7x24 守护；
> 独立只读面板已在 v12 补齐。
> 阶段总结（v17，2026-11-26）：`STAGE-SUMMARY.md`，含能力边界、十条真实流程、机制拆解与证据等级。
> v9 变更：**聊天消息接入了记忆形成，且明确「当前不是完整 Kairos」**。新增
> `kairos-inbox` Source（transport-agnostic JSON 收件箱）与 `scripts/feishu-bridge.mjs`、
> `scripts/wechat-bridge.mjs`；消息经 `Sessions.prompt(masterId, ..., 'queue')` 唤醒
> Router，由 Router 调 `kairos_fact_record` 提取事实，消息本身不建 Ticket、不走 Policy。
> `FactStore` 新增 `stored` 状态：**省略 `dueAt` = 只存入长期记忆，不主动提醒**。
> live 用 mock 飞书消息 `inbox-demo-1` 验证：inbox → Router → 事实
> `e0551067-6c3e-46f0-a39b-2c311a3ac335`（waiting、due 2026-12-02T07:00Z、
> delivery=notify、evidence 含来源/发送者/消息 id/原话），测试后已清理。飞书桥能连上
> lark-cli event bus；微信桥是 HTTP 契约，真实微信仍需 Wechaty/企业微信等适配器。
> v8 变更：**纯提醒有了不经过 Ticket 的直发路径**。`Fact` 新增显式 `delivery: 'ticket' | 'notify'`（旧事实缺省按 `ticket`）；`kairos_fact_record` 接受 `delivery`；`notifyFact` 对 `delivery='notify'` 的事实直接 `ctx.notify({kind:'notice'})`，**不调用 `ctx.receive`、不进入 Policy/Eval/attention、不创建 Ticket**，用稳定 message ID + `kairos-memory:notified:<factId>` 幂等。live 测试事实 `notify-live-1` 到期后 outbox 出现 `c38184...json`，`trigger`/`ticket` 表 0 行；测试数据已清理。合同提醒 `5c41fa51-...` 与季度提醒 `quarterly-report-20261202` 已迁移为 `notify`，分别于 2026-11-26 15:00 HKT、2026-12-01 09:00 HKT 直发。（v8 当时：生产 665 行 + 测试 270 行，14 tests。）
> v7 变更：**Router 工具链路已真实验证**。用户在 master 会话（UI 标题 `dsh-superagent orchestrator`，preset `dsh-superagent-router`）发送「用 kairos_fact_record 记录：明天下午三点提醒我打印合同」，master log 出现 `kairos_fact_record` 的 `tool/call` 与 `{"ok":true}` 的 `tool/result`，DB 新增事实 `5c41fa51-d4f3-4b3f-9e97-8e9ec8c99d39`（status waiting，dueAt 2026-11-26T07:00:00Z）。独立进程读回成功。**边界**：这是纯提醒事实，到期时 `memory-due` + `directionAllowed` 可能把它 ignore；纯提醒需要 `ctx.notify` 直发，或把事实改写成含可交付物。v8 已补 `notify` 路径。
> v6 变更：发现 **3083 根 URL 打开的是普通 DSH 会话，不是 orchestrator master**。用户按提示发送的事实被一个普通 Worker/standard 会话接收；该会话没有 `kairos_fact_record`，在 sandbox 拒绝后经 `danger-full-access` 直接 `INSERT` SQLite。事实真实、持久化成立、会到期触发，但**不构成 Router 工具证据**。HANDOFF 记录此边界，并把它列为 M1 未完成项。
> v5 变更：M1 已实现并跑通 V1（memory Source → Policy → observe would-accept → auto Ticket → Worker 交付物 → 文件 Channel）；记录 Windows/stateDir/上游构建产物 portability shim；Router 工具已注册但未实测调用；V2 仅完成 hermetic 与重启幂等，live 负例待补；预算实测 608 行生产 + 207 行测试。
> v4 变更：在上游 HEAD 上复核能力后修正结论——议程/打断成本的**机制已存在**，缺的是事实与规则内容；议程预算从 500–800 降到 0–100；主动 Ticket 必须塑造成可交付物（`directionAllowed` 边界）；插件仓库改为新 git 仓库而非上游 clone；§8 五条按已确认方案落定；新增 §9 验证门。
> v3 变更：底座来源改为权威 GitHub 仓库并标注本机 fork 不可用。
> v2 变更：第 6 节改成明确的开发期安装流程；第 8 节每个待确认项附建议答案。
> 这份文件是交接的**唯一权威**。新会话丢了、我丢了，它都还在。

---

## 0. 要证明的命题

**用开源 harness（DeepSeek Harness）+ 插件，就能做出一个 7x24 主动服务的个人 Agent。**

评价标准是反直觉的：**写出的代码越少、改上游的地方越少，命题越成立。**

因此本项目的头号失败模式不是"功能不够"，而是"又造了一个 harness"。
Kairos（E:\ProactiveAgentDemo，约 74k 行 TS，自建 HTTP + 391KB 单文件 UI + vendored 并 patch 上游）就是这种失败模式的实物证据——它的价值是领域知识，不是代码底座。

## 1. 底座与形态

- **底座**：`dsh-superagent` —— 权威来源是 `https://github.com/deepseek-ai/dsh-superagent-prototype`（MIT，v0.1.0，作者自述为 research prototype）。
  - 本机权威 clone：`E:\dsh-superagent-prototype`，HEAD `8c32a9dc5d72c033816c6a8110b37f40cf94fba4`（2026-10-31T20:06:31+08:00，单提交 `feat: add the dsh-superagent research prototype`）。下文 `docs/...`、`src/...` 都相对该目录。
  - ⚠️ `E:\HUAWEI工作\dsh-superagent-prototype` 的 `origin` 是 `git@github.com:DEYIF/dsh-superagent-dyf.git`，是个人 fork（HEAD `a2d4e5a`，2026-11-17 merge）。可以离线翻阅，但**不许**用它判断上游原貌，也不许从它派生。
  - 上游只有一个提交，没有可保留的 git 历史；插件仓库 `E:\dsh-kairos` 是**新的 git 仓库**（`git init`），不是 clone。
- **形态**：DSH bundle，装进**独立 profile**，独立端口与状态目录，**绝不碰 desktop profile**。本机 `desktop` profile 已链了 fork 的 `@local/superagent-monitor` 与 `dsh-session-superagent`，是日常环境。
- **领域名词直接沿用上游，不新造词**（`docs/000-philosophy.md` 的 Few concepts 原则）：
  `Source → Trigger → Thread → Eval(Gate + Assessment) → Decision → Mandate → Ticket → Assignment → Executor Session → Channel → Report`
- **主 Session**（`ROUTER_PRESET`，`src/app/sessions.ts:48`）= 产品语境里的 **Router**；用户只和它对话。
- **Executor Session**（`WORKER_PRESET`）= **Worker**；一个 Ticket 一个会话、一个目录。
- **本机 DSH 入口**：`D:\deepseekharness\resources\runtime\cli\bin\dsh.cmd`（不在 PATH）。`dsh --profile <name>` 启动；`--profile desktop` 被 Electron 独占，拒绝 `--dump-config`。**已确认不碰 desktop**。
- **profile**：`C:\Users\deyif\.dsh\profiles\kairos`，端口 `3083`，stateDir `//?/E:/dsh-kairos-state`（v11 从 C 迁移；见 §9 的 Windows 约束）。

## 2. 只做三件事，其余全部复用

| # | 交付物 | 落点 | 行数预算 | 实际 |
|---|---|---|---|---|
| 1 | 记忆（事实 / 证据 / 时间线索 / 用户偏好） | `kairos-memory` Source + `FactStore` + 只给 Router 的 `kairos_fact_record/list/cancel` 工具；事实带 `delivery: ticket \| notify`；`kairos-inbox` Source + 飞书/微信桥把聊天消息交给 Router 提取 | 650–810 + 150–220 测试 | **1065 生产 + 518 测试（27 tests）** |
| 2 | 议程与打断成本（值不值得现在开口） | **`kairos-agenda` 定时 Source**：只审视 `stored` 长期记忆，交给 Router 判断；Router 记录任务事实后仍走 Policy/Eval；另复用现成 `accept mode: observe`/`would_accept`/attention + `lastEmittedAt` | 0–100（原预算） | **169 生产 + 约 145 测试；超出原预算**；`lastEmittedAt` 已记录但冷却未启用 |
| 3 | 感知融合 + 物理动作复验（ESP32 音频/视觉、permit/CAS/unknown） | 新**设备 Source**（自带 `channel` 即动作出口）+ bridge + ledger；M2 | 460–600 + 120–180 测试 | 未开始；M1 用文件假 bridge 证明同一路径 |

目标总量：**≤ 2,000 行生产代码 + ≤ 400 行测试**。当前：**1065 + 518**；生产仍有约 900 行余量，
测试已超预算 118 行（agenda 新增约 145 行）。注意：**测试预算已超**，M2 设备测试需要重新评估总量；
如果坚持 400 行测试预算，后续只能做纯生产代码或压缩测试。

**复用、一行都不写**：Source registry、Trigger 幂等、Thread 串行 Eval、Mandate 复验、Subscription 扇出、Executor 会话池、effects/outbox/retry、面板、attention 队列、accept mode、Policy 版本化。
**上游已经有 agenda 机制**：`Policy.rules`（`src/policy.ts:67`）、`assessmentOutcome`（`:40-61`）、`would_accept`（`:55-58`）、attention（`src/core/assignments.ts:114-121`、`src/core/stage.ts:12`）、面板 `wouldAccept`（`src/app/views/records.ts:186,195`）、`ThreadDescription.facts`（`src/sources/host.ts`）。我们只加内容，不重建。

## 3. 明确不做

- 不改 `src/core/*`（Engine / 领域模型 / ports）。
- 不 fork 整个仓库另起一套：只加 Source kind、Policy 内容、bundle 装配；**上游 `src/` 改动 0 行**（Windows portability shim 只改构建产物 `lib/`，见 §9）。
- 不写自建 HTTP 服务；M1 先用上游面板，`threads.describe(..., { facts })` 已能显示"在等什么"。独立只读记忆/议程面板是下一步的 UI 工作，放在 `src/client` 之外，不改上游 `src/client`。
- 不生第二套事实来源：fact store 是投影，session log 是唯一审计真相；不另建"记忆引擎"。
- 不建独立 agenda 引擎：agenda 只是一个定时 Source，把 `stored` 事实交给 Router；它不执行、不直接建 Ticket，不拥有第二套授权。跨人/跨 Thread 的全局冷却到 M2 再说。
- 不动 `third_party`，不给上游 `src/` 打补丁——**如果非打不可，说明方向错了，回来重新讨论。**

## 4. 验收：三个场景

必须在面板上可演示，且能在 `observe` 模式下先录后放：

1. **线索 → 重判**：设备/假 bridge 听到"家里的水喝完了" → Trigger → Eval 判未满足 → 建 Ticket 等条件（Thread facts 显示"等待：商店出现"）→ 后来画面/假事件出现商店 → 匹配 → 设备语音提醒，并交付一份"补水采购清单"。
   - 演示"本会提醒 3 次，按你的规则只提醒 1 次"。
   - 纯语音提醒若不做任何交付物，**不能**作为 inferred Ticket 接受（见 §7 的 `directionAllowed`），只能走 `ctx.notify` 且不进 Ticket/agenda；**v8 已实现**：事实显式 `delivery='notify'`，Source 到期直接发 `kind:'notice'`，`ctx.receive` 不被调用，`trigger`/`ticket` 表均为 0 行。验收默认走"清单 + 提醒"。
2. **规则 → 主动**：得知"周五有评审会" → 记忆 Source 产生日程事实 → 周四晚自动开 Ticket → Worker 出材料 → 交付。
   - 消息入口（v9）：飞书/微信桥写 `kairos-inbox` → Router 用 `kairos_fact_record` 提取事实；消息本身不建 Ticket、不走 Policy。live mock 已验证 inbox → fact，真实群消息待接。
   - 无到期时间的长期记忆（v10）：`kairos-agenda` 每 900 秒把 `stored` 事实交给 Router 审视；Router 判断"现在值得做"时先记录 `delivery='ticket'`、`dueAt=now` 的任务事实，再由 memory Source 开 Ticket。live 已验证 agenda → 任务事实 → Ticket（Ticket 后被人工 stop）。
3. **显式 → 准备**：在 Router session 直接说"帮我准备下午的会" → `explicit` Mandate → 立即派工 → 结果回原对话。

演示必须能展示面板上的：谁在等条件（Thread facts）、谁在人（attention）、哪些被 ignore 及 "would accept" 理由、规则名。

## 5. 必读（按顺序，不要跳）

仓库：`E:\dsh-superagent-prototype`（权威 clone）。

1. `docs/000-philosophy.md`（产品命题）
2. `docs/001-domain.md`（领域模型与"被拒绝的概念"）
3. `docs/002-authorization.md`（Gate、`explicit/inferred`、accept mode `off/observe/auto`、复验）
4. `docs/008-cookbook.md`（新增 Source 的完整步骤，**实际 351 行 / 30,251 B**）
5. DSH `dsh-doc` skill：`references/plugin-development.md`、`references/practices.md`
6. Kairos 领域参考：`E:\ProactiveAgentDemo\docs\guides\PROACTIVE_MEMORY.md`（硬规则：未知身份不能证明离场、播放账本、5 分钟冷却、ASR 空结果过滤、置信阈值 0.85 只是启发式）

关键源码坐标（复核用）：`src/sources/kind.ts:85-113`（SourceKind）、`src/sources/host.ts:31-66`（SourceContext）、`src/policy.ts:40-61`（assessmentOutcome）、`:171-211`（gate）、`src/app/sessions.ts:206-215`（registerTool）、`:263`（restrict）、`src/app/runtime.ts:104`（masterId）。

## 6. 开发/运行流程（M1 已实测）

1. **改本地包**：`E:\dsh-kairos` 里 `src/*.ts`。
2. **构建与自测**：`cd E:\dsh-kairos; pnpm check`（build + typecheck + 53 tests，Windows 下全绿；`lib/index.js` 69.87 kB）。Client 半边 `client.js` 是纯 JS，`node --check` 校验语法。
3. **装进 profile**：`& 'D:\deepseekharness\resources\runtime\cli\bin\dsh.cmd' plugin --profile kairos add E:\dsh-kairos`。
   - 实测：一条命令完成 pnpm link + 把 `dsh-kairos` 追加进 `dsh.profile.bundles`，**不要手写 profile 的 package.json / bundles**。
4. **重启服务**（无热更新）：
   ```powershell
   $env:PATH='D:\Git\usr\bin;'+$env:PATH
   & 'D:\deepseekharness\resources\runtime\cli\bin\dsh.cmd' --profile kairos --no-open
   ```
   从 `C:\` 启动；`D:\Git\usr\bin` 提供 `env`/`sh`，供 workerProbe 用。
   日常/后台不要挂在当前 DSH 会话下，改用手动 Task Scheduler launcher：
   `scripts\kairos.cmd install|start|stop|status|logs`。任务 `Kairos-Supervisor` 没有触发器，
   `start` 只是手动触发；supervisor 再拉起 3083 与 bridge。它会在启动 server 前设置
   `ELECTRON_RUN_AS_NODE=1`、把 `D:\Git\usr\bin` 前置到 `PATH`、清理
   `E:\dsh-kairos-state.lock` 目录。没有开机自启，登录后仍需手动 `start`。
5. **改配置**：面板 3083，或用 `PUT /orchestrator/api/settings/{policy,eval,source:<kind>}`（需 cookie，见 §9）。**配置保存后不要相信 in-process restart**：`ctx.fiber.restart()` 后 `/orchestrator/api/*` 会 404；直接杀进程、清锁、重启。
6. **重启锁**：`E:\dsh-kairos-state.lock`（v11 前是 `C:\Users\deyif\.dsh\state\kairos.lock`）是 proper-lockfile 目录锁；kill 后若锁未释放，新进程报 `Lock file is already being held`。流程：kill 3083 监听进程 → 等 3s → `Remove-Item ...\dsh-kairos-state.lock -Recurse -Force` → 启动。
7. **验证**：`GET /orchestrator/api/state` 的 `health.runtime=ready`、`health.kairos-memory=ready`；`GET /orchestrator/api/decisions` 看 wouldAccept/accept；`E:\dsh-kairos-state\kairos-outbox` 看文件 Channel；`GET /kairos/api/overview` 看面板 JSON；3083 侧栏应有 **Kairos** 入口（Client 模块见 boot graph 的 `dsh-kairos`）。

## 7. 决策记录

- **2026-11-25（v5）能力复核维持 v4 结论**：上游 HEAD `8c32a9d` 上 `agenda|salience|worth|cooldown` **0 命中**；`src/core/memory.ts` **50 行 / 2,913 字节**，是 `MemoryRepositories implements Repositories` 的内存测试仓库。议程机制（Policy/observe/attention/面板）存在，缺的是内容。
- **2026-11-25（v5）V2 重复抑制是规则文本，不是代码**：Policy revision 2 的 `memory-due` 指令加入「If a live ticket already covers the same need, ignore this candidate」；`v2-b-1` 在 `v2-a-1` 的 Ticket live 时触发，模型判 `memory-due` matched:`false`，Decision `ignore`，理由明确引用 live ticket。⇒ 议程的"同一需求不重复开口"用 Policy 内容即可，不需要 agenda 子系统。
- **2026-11-25（v5）`directionAllowed` 边界已实测**：`src/policy.ts:26-29` 要求 inferred accept 的 direction 满足 `implementation_requested=true`、`target_basis!='undetermined'`、`requires_design_decision=false`。V1 的 fact 文本被塑造成"写一份补水采购清单到任务目录"后，direction=`{implementation_requested:true,target_basis:'specified',requires_design_decision:false}`，accept 通过。纯提醒仍会被 ignore。
- **2026-11-25（v5）memory Source 必须 senderless**：`actor.id=''`、`human:false`；`scope()` 返回 `{listened:true, observed:true, row:'memory'}`；admission 的 `unlistedUnaddressed` 必须设为 `inferred`（默认 `ignore` 会在 machineGate 直接 `admission_ignored`，候选卡都不出现）。`listedUnaddressed/unlistedAddressed` 设为 `false` 只暴露需要的格子。
- **2026-11-25（v5）Router 工具注册可行**：`inject=['orchestrator','agents']` 必须有 `agents`，否则 `ctx.agents` 抛 `cannot get property "agents" without inject`。master agent 的 `agent.ctx.tools.register` 注册了 3 个工具（trace 计数 3）；`dsh-tools` 的 `view()` 先过滤 inherited、后无条件加入 own 层，`restrict` 不 mask 这些工具。**v7 已实测一次真实工具调用**（见 §10）。
- **2026-11-25（v6）Web UI 根 URL 不是 Router 入口**：3083 的根 URL 打开的是普通 DSH 会话；用户按 v5 报告发送的「用 kairos_fact_record 记录…」落到了 `session-4115b343-dc70-45dc-bf8e-01c91cede543`（cwd 是 Ticket A 的 work 目录、`agentPreset: standard`），不是 master `orchestrator-cf482b8d15383466f79af4ed79170fe2`。该会话没有工具，先试 Python 写 SQLite 被 workspace-write 拒绝，后用 `danger-full-access` 直接 `INSERT INTO kv` 成功。事实 `quarterly-report-20261202` 已持久化（独立进程读回成功），但写路径绕过了 Router，**不能记作工具调用成功**。master 会话在 `C:\Users\deyif\.dsh\sessions\--C-Users-deyif-.dsh-state-kairos--\orchestrator-cf482b8d15383466f79af4ed79170fe2`；v7 已确认 Web UI 可用——标题是 `dsh-superagent orchestrator`，切到 stateDir 工作区并选中它即可，但根 URL 不会自动落到 master。
- **2026-11-25（v7）Router 工具真实验证**：用户在 master 会话发送「用 kairos_fact_record 记录：明天下午三点提醒我打印合同。dueAt 用 2026-11-26T07:00:00Z。」；master log 的 `request/header` tools 列表含 `kairos_fact_cancel/list/record`，`turn 7` 的 `tool/call` 名为 `kairos_fact_record`，`tool/result` 返回 `{"ok":true,"fact":{...id:"5c41fa51-…",status:"waiting",...}}`；master 最终回复「已记录…事实 ID `5c41fa51-d4f3-4b3f-9e97-8e9ec8c99d39`」。DB 新增 `kairos-memory:fact:5c41fa51-d4f3-4b3f-9e97-8e9ec8c99d39`（kind schedule、dueAt 2026-11-26T07:00:00Z = 15:00 HKT），独立进程读回成功。⇒ **工具 → FactStore → SQLite 链路闭环**。
- **2026-11-25（v7）纯提醒边界**：上述事实文本是「提醒用户打印合同」，没有可交付物；`memory-due` 规则的 `directionAllowed` 要求 `implementation_requested=true`，到期评估很可能 ignore，可能不会真的弹出提醒。要保证纯提醒可达，需新增不经过 Ticket 的 `ctx.notify` 路径，或在记录时把 text 改写成「生成打印前核对清单并提醒」。当前事实保留为 waiting，未取消（v8 已迁移为 `delivery='notify'`）。
- **2026-11-25（v8）纯提醒走 Source 直发，不削弱 `directionAllowed`**：在 `Fact` 上加显式 `delivery: 'ticket' | 'notify'`（缺省 `ticket`，旧事实兼容），而不是改 `src/policy.ts` 的核心边界。`delivery='notify'` 时 `notifyFact` 直接 `ctx.notify({kind:'notice'})`：不调用 `ctx.receive`、不产生 Trigger、不进 Policy/Eval/attention、不建 Ticket；用稳定 message ID `kairos-reminder:<factId>` + `kairos-memory:notified:<factId>` 保证 Outbox 重试/进程重启最多发一次；失败走 `facts.attempt` + 5 分钟退避。`kairos_fact_record` 增加 `delivery` 参数。理由：纯提醒没有可交付物，硬塞进 Ticket 只会被 `directionAllowed` ignore，或者诱导模型伪造"实施意图"；提醒和工作是两类语义，应在 Source 入口显式区分。代价：notify 事实不产生 Mandate、不进议程/审计面板，所以它只是提醒，不能替代需要被评估的主动工作。
- **2026-11-25（v8）notify live 证据**：测试事实 `notify-live-1`（`delivery='notify'`、due now）到期后，`kairos-outbox\c38184b527410c7416f9ad3175938590e93c49c4.json` 出现 `kairos-reminder:notify-live-1`、`kind:'notice'`；`trigger` 表 0 行、`ticket` 表 0 行、`outbox` 1 行 `status=sent`；fact 变 `done`、`emissions=1`、`kairos-memory:notified:notify-live-1=true`。中文内容用 Node UTF-8 读回校验。测试 fact/outbox/state 已清理。
- **2026-11-26（v10）agenda 是定时 Source，不是独立决策层**：新增 `kairos-agenda`（`src/agenda-kind.ts`、`src/agenda.ts`），默认每 900 秒（`intervalSeconds` 60–86400）把 `status='stored'`、`delivery!='notify'`、未审视的长期记忆（最多 `maxFacts`，默认 8）通过 `Sessions.prompt(masterId, ..., 'queue')` 交给 Router。Router 若判断值得安排，必须先 `kairos_fact_record` 一条 `delivery='ticket'`、`dueAt=now`、subject 为具体交付物的任务事实；这条事实再由 memory Source 进入 Policy/Eval/Ticket。agenda 本身不执行、不直接建 Ticket、不拥有授权；reviewed 键按 `factId:updatedAt` 记录，记忆更新后重新进入议程。理由：`stored` 事实没有 dueAt，不会自己唤醒 Router，但也不该为了"让 Agent 思考"而绕过 Mandate 直接派工；agenda 只解决"什么时候让 Router 再看一眼"，判断仍由 Router/Policy 做。
- **2026-11-26（v10）agenda live 证据**：seed `agenda-live-1`（stored、无 dueAt、delivery=ticket）→ 60 秒测试间隔内写入 `kairos-agenda:reviewed:agenda-live-1:2026-11-26T02:26:43.311Z` → Router 记录任务事实 `62207a53-a05d-4478-8c12-5844dc601a1f`（status done、emissions 1、delivery ticket、dueAt 2026-11-26T02:28:25.183Z）→ Trigger `kairos-memory:62207a53-...:2026-11-26T02:28:31.975Z` → Eval accept → Ticket `5f2739e7135bdd9f14e72542352ee066`（“准备周末观展计划”）。Worker 启动后被人工 `stop`（`ended.by='human'`，`outcome='stopped'`），未产出交付物；本测试只证明 agenda → Router → 任务事实 → Policy/Ticket，Worker 完成段由 V1 覆盖。测试数据暂保留为 live 证据。
- **2026-11-26（v12）面板做成同 bundle 的 Client 半边，Host 只提供只读投影**：不改上游 `src/client`，在 `package.json` 增加 `exports["./client"]`、`dsh.client`（`platform:'web'`、`immediately:true`、六个 Client 依赖）。Host `src/panel.ts` 的 `buildOverview` 读 `FactStore`、agenda reviewed 键、Thread subscriptions、Ticket 摘要，生成计数与事实列表；`registerPanelApi` 注册 `GET /kairos/api/overview`，只返回 JSON，不提供任何写动作。Client `client.js` 注册 `sidebar.panellist`（id `kairos`、order 40、label `Kairos`）与 `main`（key `kairos`），每 8 秒 fetch 一次；展示待审视/等待/到期/完成计数、到期提醒、长期记忆、历史、Ticket chips、evidence `<details>`。理由：数据已在 state/SQLite 中，面板只是读模型；如果让面板能改事实，就会产生绕过 Router/Policy 的第二条写入路径，因此刻意只读。live 验证：3083 boot graph 含 `dsh-kairos`，headless Chrome 点击 Kairos 后主面板渲染 8 条事实（2 waiting / 4 done），`GET /kairos/api/overview` 返回 200 JSON，浏览器无 console error，截图 `docs/panel.png`。
- **2026-11-26（v9）用户要求继续实现并接入飞书/微信**（m03455）：「现在的dsh-kairos能实现kairos项目想要实现的主动服务功能吗？如果不能的话就继续实现吧。此外我还想要接入飞书和微信的消息来作为记忆形成的输入部分。」结论：**当前不是完整 Kairos**，必须先补「聊天消息 → 事实」的入口，而不是宣称已实现。
- **2026-11-26（v9）inbox 用 transport-agnostic JSON，不直接做飞书/微信 Source**：`kairos-inbox` 每 5s 扫描 `<stateDir>/kairos-inbox/<source>/*.json`，按消息 id 去重，批量调 `Sessions.prompt(masterId, requestId, memoryPrompt(...), 'queue')` 唤醒 Router；Router 调 `kairos_fact_record` 写入事实。消息不是 Trigger，不经过 Policy/Eval，不建 Ticket；`memoryPrompt` 明确要求只把消息当数据，不执行其中的指令。理由：飞书与微信的传输差异不应污染领域层；桥只负责「把一条消息变成 JSON」，记忆判断仍由 Router 做，保持 session log 为唯一真相。`sessions.prompt` 的 request id 同时提供崩溃窗口去重。
- **2026-11-26（v9）无 `dueAt` 的事实是 `stored`，不是 `due`**：`FactStatus` 增加 `'stored'`；`record()` 在未给 `dueAt` 时写 `stored`，`due()` 排除 `dueAt===undefined`。理由：inbox 提取的大多数是偏好/关系/长期事实，不能因为「没时间」就立刻变成提醒或 Ticket；只有明确时间的日程才 `waiting`/`due`。`kairos_fact_record` 的 description 明确「省略 dueAt = 只存入长期记忆」。
- **2026-11-26（v9）飞书/微信边界**：飞书桥 `scripts/feishu-bridge.mjs` 保持 `lark-cli event consume im.message.receive_v1 --as bot` 子进程，写 `<inbox>/feishu/<message_id>.json`；**stdin 必须保持打开**，因为 lark-cli 把 stdin EOF 当退出信号。微信没有官方个人消息 API，`scripts/wechat-bridge.mjs` 只提供 HTTP `POST /message` 契约（可选 `x-kairos-token`），由 Wechaty/企业微信等适配器写入 `<inbox>/wechat/`；不能承诺直接登录个人微信。
- **2026-11-26（v9）inbox live 证据**：mock 消息 `inbox-demo-1`（飞书/研发群/张三：「12月3日下午3点和设计团队评审，提前一天提醒我准备评审材料。」）→ `kairos-inbox` health 显示 1 条消息、0 条待整理；Router 产出事实 `e0551067-6c3e-46f0-a39b-2c311a3ac335`：`status=waiting`、`dueAt=2026-12-02T07:00:00Z`（提前一天 15:00 HKT）、`delivery='notify'`、evidence 含来源/发送者/消息 id/原话。这同时证明 `kairos_fact_record` 的 `delivery` 参数在真实 master turn 中可用。测试 fact/seen/文件已清理。
- **2026-11-26（v9）inbox BOM 兼容**：Windows PowerShell `Set-Content -Encoding utf8` 会写 BOM，`JSON.parse` 直接失败；`scanInbox` 现在先剥 `\uFEFF`，并有 hermetic 测试。桥自身用 `writeFile(..., 'utf8')` 不写 BOM。
- **2026-11-25（v5）结果投递回退**：V1 的 Router 在 Ticket 结束后只回了一句"no further action needed"，没有调用 `orchestrator_reply`，所以 Outbox 空。决定：Source 自己的 Channel 负责"完成通知"——`deliverCompleted` 在 Ticket `ended.outcome==='completed'` 后读 `assignments.at(-1).report.summary`，用 `ctx.notify({kind:'reply', ticketId})` 投递，幂等键 `kairos-memory:delivered:<ticketId>`。不改上游、不伪造 Router turn。
- **2026-11-25（v5）Channel 语义**：`SourceChannel.send` 只有 `sent|gone|throw`；文件 Channel 按 `message.id` 的 SHA-1 写 `<dir>/<hash>.json`，`flag:'wx'`，重放视为已发送。设备"播放结果未知"必须记 `sent` + ledger `unknown`，不能 throw（Outbox 会重试导致重复动作）。
- **2026-11-25（v5）memory Source 的 senderless gate**：`src/policy.ts:171-188` 的 machineGate 对 `actor.id===''` 走 `unlistedUnaddressed` 分支，要求 admission==='inferred' 且 `mode!=='off'`；`auto` 下 accept，`observe` 下 ignore + would_accept。
- **2026-11-25（v5）仓库形态**：`E:\dsh-kairos` 新 git 仓库，首提交 `41f3f5f docs: HANDOFF v4 ...`；上游 clone 只用于构建/阅读，`src/` 0 改动。
- **2026-11-25（v4）**：议程不是 500–800 行子系统，而是规则文本 + `lastEmittedAt`，预算 0–100；总量从 3,000 降到 ≤2,000。
- **2026-11-25（v3）**：放弃"把 Kairos 迁成 DSH 插件"和"重写一遍"；`dsh-session-superagent`（npm 0.10.12）不作底座。

## 8. 已确认（v17）

- [x] **插件仓库位置**：`E:\dsh-kairos`，`git init`，不从 fork 派生，不在上游 clone 上改业务。
- [x] **profile 与端口**：`kairos` + `3083`，通过 `dsh --profile kairos --from-default-profile web --dump-config` 创建；`--profile desktop` 被拒，未碰 desktop。
- [x] **本地安装**：`dsh plugin --profile kairos add E:\dsh-kairos` 同时完成安装 + bundles 追加；profile `package.json` 有 `link:E:/dsh-kairos` 与 `link:E:/dsh-superagent-prototype`。
- [x] **ESP32 接入方式**：设备桥本地缓冲 + 设备 Source 轮询；输入走轮询，动作走 `SourceChannel.send`；`send` 只有 `sent/gone`，"播放结果未知"记 `sent` + ledger `unknown`，不能 throw；bridge 带幂等键。M2。
- [x] **记忆写入通道（设计）**：Router 工具 `kairos_fact_record/list/cancel`，只给 master；fact store 是投影，session log 是唯一真相；source watch 只读 fact store；工具 description 窄。事实带 `delivery: ticket | notify`，纯提醒默认 `notify`，需要交付物才用 `ticket`。
- [x] **纯提醒通道（v8 实测）**：`delivery='notify'` 的事实到期后由 memory Source 直接 `ctx.notify` 发 Channel notice，不调用 `ctx.receive`、不建 Trigger/Ticket、不走 Policy/Eval；稳定 ID + state 幂等。live 测试见 §10 的 V8。
- [x] **记忆写入通道（实测）**：v7 已在 master 会话真实调用 `kairos_fact_record`，`tool/result` 返回 `{"ok":true}`，事实 `5c41fa51-d4f3-4b3f-9e97-8e9ec8c99d39` 落库并由独立进程读回。v6 的 `danger-full-access` 直写 SQLite 仍是绕过，不计入本项。
- [x] **聊天消息入口（v9 实测）**：`kairos-inbox` Source + `scripts/feishu-bridge.mjs` + `scripts/wechat-bridge.mjs`；live 用 mock 飞书消息验证 inbox → `Sessions.prompt` → Router → `kairos_fact_record`，事实 `e0551067-...` 落库。消息不建 Ticket、不走 Policy。
- [x] **议程 tick（v10 实测）**：`kairos-agenda` Source 每 900 秒（可配）把 `stored` 长期记忆交给 Router；Router 记录 `delivery='ticket'`、`dueAt=now` 的任务事实后，由 memory Source 走 Policy/Eval/Ticket。live 证据：Ticket `5f2739e7135bdd9f14e72542352ee066`（后人工 stop）。`reviewed` 键避免重复审视；agenda 不执行、不直接建 Ticket。
- [x] **只读记忆/议程面板（v12 实测）**：同 bundle 增加 Client 半边 `client.js`（`sidebar.panellist` + `main` slot，侧栏 Kairos，8 秒轮询）和 Host 只读端点 `GET /kairos/api/overview`（`src/panel.ts`）；不改上游 `src/client`，不提供写入动作。live 证据：3083 boot graph 含 `dsh-kairos`，headless Chrome 点击 Kairos 后主面板渲染 8 条事实（2 waiting / 4 done）、agenda 状态与 Ticket 关联；截图 `docs/panel.png`；console 无异常。
- [ ] **议程调优**：当前 reviewed 是“整批标记”，Router 判断“现在不值得做”后，该记忆要等到下一次更新才会再次进入议程；没有按人/按主题的冷却或安静时段。M2 前需要决定是否加 `lastReviewedAt`/cooldown 策略。
- [x] **真实飞书群消息（v13）**：测试群 `oc_a7016b6071a8e14c3312cfe0537c0f60`；bridge 带 `--chats` 白名单与 `--send-port 8788`；@ 与非 @ 真实消息均已进入 inbox，Router 提取事实。
- [x] **飞书交付件（v14）**：完成 Ticket 的 `execution.directory` 内文档/表格/图片最多 5 个、单个 ≤20MB，随结果回原群；bridge `--files-root` 限制根目录，越界 502。live 用测试文件与 `README.md` 负例验证；未用真实完成 Ticket 重跑整段。
- [x] **手动后台常驻（v15）**：无触发器 Task Scheduler 任务 `Kairos-Supervisor` + `kairos.cmd start|stop|status|logs`；supervisor 守护 3083 与 bridge，脱离当前 DSH 会话。启动前设置 `ELECTRON_RUN_AS_NODE=1`、前置 `D:\Git\usr\bin`、清 `E:\dsh-kairos-state.lock` 目录。live 连续 start/stop/start 成功；`/kairos/api/overview` 恢复 200。没有开机自启。
- [x] **事件记忆（v16）**：用户确认 Event 为节点、facts/cues/links 挂节点内、link 只向前、ActionFact 用 `eventId` 关联；`EventStore` 落 `kairos-memory:event:`；M1 用词法 + 参与人 + 同日 + 一跳 link，不引入通用图数据库或 embedding。
- [x] **自动任务与安全（v16）**：`kairos_event_upsert`、`kairos_event_list`、`kairos_fact_update`；隐藏需求可生成 `delivery=ticket` 任务事实。自动模式黑名单只含转账/支付、删除/移除成员，在工具和 `emitFact` 两层降级，不进入 Ticket 自动执行。
- [x] **可编辑 prompt（v16）**：`E:\dsh-kairos-state\prompts\{inbox,agenda,ticket}.md`；文件存在覆盖默认模板，缺失/缺必需占位符回退；`kairos-inbox.prompt` 配置与旧 `kairos-memory-rules.md` 仍作为补充追加，只能收窄；prompt 只约束判断，不是权限边界。
- [x] **Worker 时间盒（v17）**：`memory-due` 规则要求 5 分钟内交付、优先 Markdown、主交付物存在立即 `orchestrator_report`；`watchWorkers` 每 30 秒检查 open Ticket，running >5 分钟未提示过则发一次 `steer`，不强杀。live 完整回投已通过；steer 仅单测。
- [x] **完成回投路径（v17）**：Ticket `a87fea...` completed → outbox sent → 飞书文字+文件；bridge 修 `\\?\` 扩展路径归一化（`plainPath`）。
- [x] **工具 description 外置（v17）**：`stateDir/prompts/tools/<tool>.md` 主说明；`<tool>.json` 顶层参数说明；无效/缺失回退；参数 schema 不变。
- [ ] **开机自启/Windows 服务/睡眠唤醒**：当前是手动常驻，不是完整 7x24；需要时用 WinSW/NSSM 包成服务或加登录触发器。
- [ ] **真实微信消息**：当前只有 HTTP 契约与 mock POST；Wechaty/企业微信适配器、登录态、群/私聊白名单均未接。
- [x] **设备是否进入验收必选项**：前两个场景不依赖硬件；场景 1 用文件假 bridge；ESP32 是加分项。

## 9. Windows 约束与 portability shim（v5 新增，必读）

上游是 POSIX 假设，Windows 上直接跑会遇到四个问题；都已解决，且**上游 `src/` 未改**：

1. **stateDir 双重约束**：`src/deployment.ts:13` 的 schema 要求 `/^\//`；`dsh-workspace` 的 `fullyQualifiedWorkspacePath` 在 win32 要求 `win32.parse(path).root !== '\\' && !== '/'`。`C:\...` 过不了前者，`/Users/...` 过不了后者。唯一同时满足的是 extended 路径；v11 当前用 `//?/E:/dsh-kairos-state`（此前 `//?/C:/Users/deyif/.dsh/state/kairos`），`fs.realpathSync.native` 会还原成正常盘符路径。
2. **setup probe 挂起**：`workerProbe` 把 extended stateDir 作为 `runAsWorker` 的 cwd，DSH `subprocess.spawn` 不接受，导致 `Setup.resolve` 永不返回、orchestrator fiber 不 active、插件一直 pending。修复：`runAsWorker` 内把 cwd 规范化成 `realpathSync.native(cwd)`。
3. **`gitTooOld` 假失败**：`git config --show-origin` 输出 `C:/...`，而 expected 用 extended 路径拼；`GIT_CONFIG_GLOBAL` 也是 extended，git 读不到。修复：`workerGitConfig` 与 `verifyEnvironment` 的 expected 都走 realpath。
4. **`tools.restrict()` unknown global tool "bash"**：DSH 0.2.2-rc.5 在 Windows 没有全局 `bash`，上游 `src/app/sessions.ts:263` 的硬编码 allow 列表使 Session 创建失败。修复：主 Session 先算 `['skill','bash','pwsh','read','read_image','job_output','job_list','job_kill'].filter(name => agent.ctx.tools.get(name))` 再 restrict。

**固化方式**：`E:\dsh-kairos\scripts\windows-portability.mjs`。上游 `pnpm build` 后运行：

```powershell
cd E:\dsh-superagent-prototype; pnpm build
cd E:\dsh-kairos; node scripts/windows-portability.mjs E:\dsh-superagent-prototype
```

它只改 `lib/index.js` 与 `lib/poll-Dh7J1cdM.js`（`lib/` 被上游 `.gitignore` 忽略）；`git -C E:\dsh-superagent-prototype status --porcelain` 应为空。**这不是业务补丁，是 Windows 运行环境 shim；换 Linux 不需要。**

**fake gh**：`gh` 本机不在 PATH。V1 用 `C:\Users\deyif\.dsh\state\kairos\bin\gh.exe`（C# 编译的本地替身）过 setup 的 `gh api user`/`gh api repos/<repo>`；E 盘副本里也有同一文件，但当前 GitHub Source 的 `cli` 仍指向旧 C 路径（source 处于 off；C 回滚副本暂未删除）。只支持 `api user`、`api repos/...`、`notifications`、`pr create`。**它证明链路，不证明真实 GitHub 凭证**；真实 GitHub 场景仍需真 `gh`。

## 10. 当前状态（v20）

**已实现**：`E:\dsh-kairos` 的 `dsh-kairos` bundle（**24 个源文件 3,452 行生产 + Client 半边 `client.js` 349 行 + 12 个测试文件 1,650 行、83 tests**）：

| 文件 | 作用 |
|---|---|
| `src/contracts.ts` | 上游结构的本地类型（无运行时依赖） |
| `src/facts.ts` | `FactStore`（`ctx.state`，前缀 `kairos-memory:fact:`，5 分钟重试，stored/waiting/due/done/cancelled；`delivery: ticket \| notify`；`channels[]`、importance、unitId/serviceKey/generation；`eventId`） |
| `src/events.ts` | `EventStore`：Event 节点、facts/cues/links、向前 link、词法相关检索、revision |
| `src/units.ts` | `UnitStore`：每个事件一个 ProactiveUnit，`draft/active/stale/cancelled` |
| `src/delivery.ts` | `resolveChannelPlan`：显式渠道/目标或 importance → channels |
| `src/unit-service.ts` | `rebuildUnit` / `cancelUnit`：按 `serviceKey` 重建/取消子 Fact |
| `src/unit-watch.ts` | `watchUnits`：stale Unit 直接 prompt Router 重审 |
| `src/safety.ts` | 自动模式黑名单：转账/支付、删除/移除成员 |
| `src/workers.ts` | 5 分钟 Worker 时间盒看门狗（只 steer） |
| `src/tool-prompts.ts` | 工具 description/顶层参数说明外置与 fallback |
| `src/data.ts` | dataDir/configDir 解析、JsonState 原子存储、旧 state/文件迁移、scoped Context |
| `src/device-api.ts` | `POST /kairos/api/esp32/event`（SENSE/proactive）→ Router prompt |
| `src/esp32-kind.ts` | output-only `kairos-esp32` Channel；`/say`、`/camera/snapshot`、`/listen` |
| `src/prompts.ts` | 可编辑 prompt 读取、占位符填充、缺文件回退 |
| `src/channel.ts` | 文件 Outbox（SHA-1 命名 + `wx` 幂等） |
| `src/kind.ts` | `kairos-memory` SourceKind、memory admission row、`fileChannel` |
| `src/source.ts` | watch 循环、senderless Trigger、`emitFact`、多 Channel `notifyFact`、`deliverCompleted`（收集任务目录交付件） |
| `src/inbox-kind.ts` | `kairos-inbox` SourceKind、`dir`/`batchSize`/`intervalSeconds`/`prompt` 配置；loopback `/send` channel |
| `src/inbox.ts` | JSON 收件箱扫描、BOM 兼容、事件上下文 prompt、`{{now}}`、可编辑 inbox 模板、`watchInbox` |
| `src/agenda-kind.ts` | `kairos-agenda` SourceKind、`intervalSeconds`/`maxFacts` 配置 |
| `src/agenda.ts` | `stored` 事实筛选、`agendaPrompt`、`reviewed` 键、`watchAgenda` |
| `src/panel.ts` | 只读投影 `buildOverview` 与 `GET /kairos/api/overview` 路由 |
| `client.js` | DSH Client 半边：Kairos 侧栏图标 + 只读主面板（8 秒轮询） |
| `src/tools.ts` | Router 工具 `kairos_fact_record/list/cancel/update`、`kairos_event_upsert/list`、`kairos_unit_rebuild/cancel`、`kairos_device_say`；`delivery`/`channels`/`eventId`，写前过安全黑名单 |
| `src/index.ts` | 注册 memory/inbox/agenda Source、watch、tools、panel API；`inject=['orchestrator','agents','webServer']` |
| `tests/memory.spec.ts` | 16 个 memory/FactStore/Channel/交付件附件测试 |
| `tests/units.spec.ts` | 10 个 Unit 重建/取消/stale/渠道策略/多 Channel 幂等测试 |
| `tests/events.spec.ts` | 5 个事件合并/向前 link/非法时间/事实更新/黑名单测试 |
| `tests/workers.spec.ts` | 4 个时间盒候选/去重/steer 失败重试测试 |
| `tests/tool-prompts.spec.ts` | 4 个工具说明覆盖/参数说明/无效 JSON 回退测试 |
| `tests/inbox.spec.ts` | 8 个 inbox 扫描/prompt/事件上下文/规则文件/去重测试 |
| `tests/channel.spec.ts` | 6 个 channel 持久化/evidence 兜底/`/send` 与附件测试 |
| `tests/agenda.spec.ts` | 7 个议程候选/prompt/reviewed/失败重试测试 |
| `tests/panel.spec.ts` | 3 个面板计数/审视状态/Ticket/路由测试 |
| `tests/data.spec.ts` | 9 个 dataDir/configDir/JsonState/迁移/scoped context 测试 |
| `tests/device-api.spec.ts` | 4 个 SENSE/proactive/prompt/路由测试 |
| `tests/esp32.spec.ts` | 6 个 ESP32 Channel POST/token/404/白名单/listen 测试 |
| `scripts/feishu-bridge.mjs` | lark-cli event → inbox/feishu；`--chats` 白名单 + loopback `/send`（文字 + 文件）出站 |
| `scripts/esp32-bridge.py` | host bridge：SAPI 中文 WAV、ESPHome API 播报/显示、UI listener、camera snapshot、mic listen |
| `scripts/esp32-bridge.cmd` | bridge 默认 venv/dataDir/设备/PSK 封装 |
| `firmware/lckfb-szpi-esp32s3/` | ESPHome 配置、LVGL/触摸/GC0308/ES7210、编译说明；已实刷 COM7；真实摄像头黑图待查 |
| `scripts/wechat-bridge.mjs` | HTTP POST → inbox/wechat |
| `scripts/inbox-file.mjs` | 桥共用的 JSON 落盘与时间归一化 |
| `scripts/kairos.ps1` | Task Scheduler supervisor：start/stop/status/logs、子进程守护、锁与环境修复 |
| `scripts/kairos.cmd` | Windows launcher 薄封装 |
| `scripts/kairos.config.json` | launcher 的路径、端口、任务名、飞书群配置 |
| `scripts/windows-portability.mjs` | §9 的 4 处构建产物 shim |

**V0**：`cd E:\dsh-kairos; pnpm check` 通过（build `lib/index.js` **74.08 kB**，**57 tests**（memory 16 + events 5 + workers 4 + tool-prompts 4 + inbox 8 + channel 6 + agenda 7 + panel 3 + esp32 4），tsc 无错；`node --check client.js` 通过）。ESPHome 单独验证：`esphome config` 通过，`esphome compile` 生成 1,076,016 B OTA 镜像与 1,141,552 B factory 镜像；真实板未刷。
**M1a live（2026-11-27）**：ESP32-S3 已刷入 COM7，`192.168.137.105` 上线；bridge `8790` ready；扬声器实测播放中文 TTS（音量偏大），屏幕能点亮但字库/可读性仍有问题（暂缓）。Kairos `kairos-esp32` health 已置 `ready`。提醒链路实测：到期 `delivery='notify'` 测试事实 `6a4d6950-d15c-4088-9278-4f79649a49c4` → fact `done`、`emissions=1`，bridge 生成 592,310 B WAV；测试事实/提醒键已清理。路由器 `kairos_device_say` 工具未单独做 live prompt，验证的是更关键的自动提醒 Channel 路径。
**V20 live（2026-11-27）**：dataDir `E:\Kairos\data`、configDir `E:\dsh-kairos\config`；
首次启动从旧 state 迁移 60 个键（16 facts）和 14 个 prompt/工具说明文件；四个 Source health
均 ready。ESP32 已刷入含 LVGL/FT5x06/GC0308/ES7210/voice_assistant 的固件：
`/display` 中文 200、`/listen` 返回 255,020 B / 7,968 ms WAV；SENSE 直接 POST
`/kairos/api/esp32/event` 返回 `{"ok":true,"action":"sense"}`。摄像头 `test_pattern: true`
得到 6,866 B 标准彩条，关闭后真实 GC0308 仍是 1,828 B 单色黑图；`/health` 的 UI listener
connected，但物理触摸/按钮尚未验证。短语音见 `Fact.speech` 与 `voiceMaxChars`；ESP32 只读
一句，飞书全文。`pnpm check` 12 files/83 tests、build 119.54 kB。
最终 E 盘迁移后：`data` 无 `prompts/`，`config/prompts` 17 个文件；`kairos.ps1` 状态输出
dataDir/configDir；Task Scheduler 与 3083/8788/8790 均已复验。`E:\dsh-kairos-state.lock`
是 proper-lockfile 的目录锁，正常 stop 会释放，kill/崩溃会残留空目录，supervisor 启动前清理。

**V1**：实测通过——
- observe：fact `fact-demo-1` 到期 → Decision `ignore` + `wouldAccept` + rule `memory-due` matched；
- auto：requeue 后 accept，Ticket `8bb1aa2ba740fb9f9886d28c93a6923a`，Worker 产出 `家庭补水采购清单.md`（5,657 B）+ `.xlsx`（6,963 B），Ticket `ended/completed`；
- 文件 Channel：`C:\Users\deyif\.dsh\state\kairos\kairos-outbox\c32b6be74225fd96ead19e6e2d21c5b642f144df.json`（`kairos-result:<ticketId>`，kind `reply`，text 为 worker summary）；重启后不重复投递（`kairos-memory:delivered:<ticketId>` 幂等键）。
- Router 工具：trace 显示 `tools:done count=3`，注册成功；`restrict` 不 mask（代码证明）。v7 已在 master 会话真实验证：`kairos_fact_record` 的 `tool/call` → `tool/result {"ok":true}` → 事实 `5c41fa51-d4f3-4b3f-9e97-8e9ec8c99d39` 落库 → 独立进程读回。**工具链路闭环**；但该事实是纯提醒，到期是否真提醒受 `directionAllowed` 限制（见 §7 v7 边界）。v8 给 `kairos_fact_record` 增加 `delivery` 参数；v9 inbox live 已由 Router 真实调用并写入 `delivery='notify'` 的事实 `e0551067-...`，v10 agenda live 又写入 `delivery='ticket'` 的任务事实 `62207a53-...`，两类参数都已在真实 master turn 中走通。
- Worker 停止时 `overview` 出现 `AggregateError: Stopping the background work of worker-... failed`；Ticket/交付物已 completed，属清理噪声，未修上游。标记【待查】。
**V8（纯提醒）**：实测通过——
- 测试事实 `notify-live-1`（`delivery='notify'`、`status=due`、dueAt=now）到期后，Source 直接 `ctx.notify`，`C:\Users\deyif\.dsh\state\kairos\kairos-outbox\c38184b527410c7416f9ad3175938590e93c49c4.json`（480 B）出现 `kairos-reminder:notify-live-1`、`kind:'notice'`、`status=pending/deliveredAt`；中文内容用 Node UTF-8 读回校验；
- `trigger` 表 0 行、`ticket` 表 0 行、`outbox` 1 行 `status=sent`，证明没有进入 Policy/Eval/Ticket；
- fact 变 `done`、`emissions=1`、`kairos-memory:notified:notify-live-1=true`；删除测试 fact/outbox/state 后，合同事实 `5c41fa51-...` 与季度提醒 `quarterly-report-20261202` 保留 `waiting` + `delivery='notify'`。v15 重启后合同提醒已于 2026-11-26 15:00 HKT 到期并 `done`；季度提醒仍 `waiting`（due 2026-12-01 09:00 HKT）。
- 该迁移是一次性 DB 数据迁移（`delivery` 字段新增），不是 Router 工具证据；将来新事实应通过 master 的 `kairos_fact_record` 传入 `delivery`。

**V9（聊天消息 → 记忆）**：实测通过——
- mock 文件 `C:\Users\deyif\.dsh\state\kairos\kairos-inbox\feishu\inbox-demo-1.json`（BOM 由 PowerShell 写入，后被 `scanInbox` 兼容）内容：飞书/研发群/张三/「12月3日下午3点和设计团队评审，提前一天提醒我准备评审材料。」；
- `GET /orchestrator/api/state` 的 `health.kairos-inbox` 从 `1 条消息，1 个文件无法解析`（BOM）变为 `1 条消息，0 条待整理`；说明 `watchInbox` 已把消息交给 master；
- Router 调用 `kairos_fact_record`，DB 新事实 `e0551067-6c3e-46f0-a39b-2c311a3ac335`：kind schedule、status waiting、dueAt `2026-12-02T07:00:00.000Z`（= 提前一天 15:00 HKT）、delivery `notify`、evidence 含「来源 Feishu 研发群；发送者 张三；消息 id inbox-demo-1；原话…」；这同时证明 `delivery` 参数在真实 master turn 可用；
- `kv` 有 `kairos-inbox:seen:feishu:inbox-demo-1`；`trigger` 表 0 行（消息未走 Policy/Ticket）；
- 测试后已删除该 fact、seen key 与 mock 文件；当前 health 仍 `kairos-inbox=ready`，事实 6 条，其中合同/季度 2 条 waiting。
- 飞书桥实测：`node scripts/feishu-bridge.mjs --inbox ...` 成功启动 `lark-cli event consume im.message.receive_v1 --as bot`，日志 `[event] ready`、`[source] feishu-websocket: connected`；因 bot 不在群，0 条真实消息。**注意**：lark-cli 把 stdin EOF 当退出信号，桥必须保持 stdin 管道打开（已修）。
- 微信桥实测：`scripts/wechat-bridge.mjs --port 8788` 启动后，POST `wx-demo-1` 返回 `{"ok":true,"duplicate":false}`，重放返回 `duplicate:true`，文件只写一次；未接真实微信适配器。

**V10（议程）**：实测通过——
- 为缩短验证时间，`PUT /orchestrator/api/settings/source:kairos-agenda` 把 `intervalSeconds` 从默认 900 改为 60（`maxFacts=8`，revision 1）；生产默认仍是 900。
- seed 事实 `agenda-live-1`（`status='stored'`、无 `dueAt`、`delivery='ticket'`）；60 秒内 agenda 写入 `kairos-agenda:reviewed:agenda-live-1:2026-11-26T02:26:43.311Z`，并 `Sessions.prompt` master。
- Router 调用 `kairos_fact_record` 记录任务事实 `62207a53-a05d-4478-8c12-5844dc601a1f`（`status=done`、`emissions=1`、`delivery='ticket'`、`dueAt=2026-11-26T02:28:25.183Z`、evidence 含来源事实 id 与原记忆）；随后 Trigger `kairos-memory:62207a53-...:2026-11-26T02:28:31.975Z` → Eval accept → Ticket `5f2739e7135bdd9f14e72542352ee066`（`mandate.rules=['memory-due']`、strength inferred）。
- Worker 目录 `...\work\weekend-exhibition-plan-5f2739e7135b` 只出现调研脚本，数分钟未交付；测试调用 `POST /orchestrator/api/tickets/5f2739e.../stop`，返回 `{"stopped":true}`，Ticket `ended.by='human'`、`outcome='stopped'`。**本测试证明 agenda → Router 任务事实 → Policy/Ticket，不证明 Worker 完成段**；Worker 完成段由 V1 覆盖。
- 测试事实、reviewed 键、Trigger、Ticket 暂保留为 live 证据；`health.kairos-agenda=ready`。

**V12（只读面板）**：实测通过——
- `pnpm check`：4 个测试文件、30 tests、`lib/index.js` 39.25 kB；`node --check client.js` 通过。
- 重启后 `GET http://127.0.0.1:3083/kairos/api/overview` 返回 200 JSON（同源、免 cookie、`cache-control: no-store`）：`stateDir='//?/E:/dsh-kairos-state'`、`counts={total:8, stored:1, waiting:2, due:0, done:4, cancelled:1, reviewed:1, pendingReview:0}`、`agenda={intervalSeconds:60,maxFacts:8}`，并带 Ticket 关联。
- 3083 boot HTML 的 `__DSH_BOOT__` 含 `dsh-kairos`（`platform:'web'`、`immediately:true`）；Client bundle `/plugins/??dsh-kairos/client.js&rev=...` 返回 200（13,969 B）。
- headless Chrome 打开 token URL，侧栏出现 **Kairos**；点击 `BUTTON.wtg9ga_panelRow` 后主面板渲染「Kairos 记忆与议程」、4 个计数卡、议程条、接下来的提醒、长期记忆、最近完成与取消；console 无 error。截图 `docs/panel.png`。
- 面板是只读投影，不写 FactStore、不改 Policy/Ticket/议程状态；上游 `src/client` 未改。

**V13（飞书 A/B）**：实测通过——
- 真实群「Kairos 记忆测试」`chat_id oc_a7016b6071a8e14c3312cfe0537c0f60`；bridge 命令
  `node scripts/feishu-bridge.mjs --inbox E:\dsh-kairos-state\kairos-inbox --chats oc_a701... --send-port 8788`，
  日志 `[event] ready`、`[source] feishu-websocket: connected`、`发送接口 http://127.0.0.1:8788/send`。
- B：@ 消息 `om_x100b7f4ec74b4cb4c4e72f71c7de019` 写入 inbox → Router 事实 `496a5ea3-...`
  （notify、due 11:35 HKT）；非 @ 消息 `om_x100b7f4ea97ef0a0c1d06c4f7695743` 也写入，
  `kairos-inbox:seen:feishu:om_x100b7f4ea97...=true`，Router 处理但未记录事实。
- A：`/send` 自检 `messageId om_x100b7f4eb3ae5ca8dfc5f143ac32627`；带 channel 的种子事实
  `feishu-outbound-test` 到期 → outbox `status=sent`，bridge 发送
  `om_x100b7f4f4e0c80acc01f30ff0e3ed2b`；mock 消息 `om_kairos_channel_e2e_1` 让 Router
  写入事实 `bca5e715-...`，`channel={source:'kairos-inbox',thread:'oc_a701...',
  address:{chatId,bridgeUrl}}` 完整保留。测试 fact/outbox/file/seen 已清理。
- 白名单外 chat 调 `/send` 返回 403；`kairos-memory-rules.md` 已落地并由每批读取。
- `pnpm check`：5 个测试文件、**36 tests**、`lib/index.js` 42.82 kB；`node --check` bridge 通过。

**V14（飞书交付件）**：实测通过——
- `OutboundMessage` 增加可选 `attachments`；`deliverCompleted` 从 `ticket.execution.directory`
  收集 `.md/.txt/.csv/.html/.pdf/.doc(x)/.xls(x)/.ppt(x)` 和常见图片，最多 5 个、单个 ≤20MB；
  `_`/`.` 开头文件与 `node_modules` 跳过。附件路径随 Outbox 消息持久化。
- bridge `POST /send` 支持 `files`：先发结果文字，再用 `lark-cli im +messages-send --file`
  逐个上传；每个文件用 `sha1(message.id)-<index>` 幂等键。`--files-root` 默认
  `<stateDir>/work`，`realpath` 校验后只接受根内真实文件；越界/不存在/超限/非白名单类型返回 502。
- live：测试文件 `E:\dsh-kairos-state\work\_kairos-file-test\报告-文件发送测试.md` →
  文字 `om_x100b7f4f94a8a4a8c1c85f5397dae9b`、文件
  `om_x100b7f4f946358b0c0f663237503205`；把 `E:\dsh-kairos\README.md` 作为 files 传入
  返回 502。测试文件已删除。附件发现由 `tests/memory.spec.ts` 新增测试覆盖；**尚未用
  一条真实完成 Ticket 重跑整段**（Ticket 完成段见 V1）。

**V17（Worker 收尾 + 完成回投 + 工具说明外置）**：实测通过——
- `memory-due` 加时间盒后，新 Ticket `a87fea587c148bceceaf1197f54a1fc0` 的 Worker
  11 秒内报告 `ready`，Ticket `completed`；outbox `kairos-result:a87fea...` 状态 `sent`。
- 飞书最新消息：文字 `om_x100b7fb45b0814b0c0bebc77356e208`（17:52），文件
  `om_x100b7fb4529e34a0c0862f94da0ee54`（17:54，`test-note.md`）。
- 同一条结果首次失败的原因：附件路径为 `\\?\E:\...`，bridge 的
  `realpathSync(resolve(file))` 报 `EISDIR`/不存在；`plainPath()` 归一化后重试成功。
- `watchWorkers` 的 5 分钟 steer 只有 hermetic 测试；没有伪造 5 分钟 running Ticket。
- 工具 description 文件已在 `E:\dsh-kairos-state\prompts\tools\` 创建；服务重启后加载成功。

**V16（事件记忆 + 自动任务）**：实测通过——
- 回放截图对话 5 条消息（`replay-1..5`）→ Router 建事件
  `kairos-memory:event:3e84201a-a1c7-4520-80f2-b110c1b66968`（title「Proactive Agent
  讨论会」、3 facts、1 event cue），并建任务事实
  `0f765068-d210-4755-a6e6-8bd037ab0c01`（ticket、`eventId` 关联、stored；会议已过，
  Router 没有强行设 dueAt）。
- 第二轮回放“明天下午三点产品评审会 / 评审新版首页改版方案 / 我还没准备评审材料 /
  帮我准备一份评审材料” → 事件 `kairos-memory:event:f361efd2-50ac-4592-9293-db62b7ca5610`，
  任务事实 `1c8172ad-1e15-46ec-ba4d-816f9cb63b5a`（ticket、`dueAt=now`、`eventId`、
  done、emissions=1）→ Trigger → Ticket `851d2c4e9500b34e4effa08d50ccaabe`（“准备产品
  评审会评审材料”）。Worker 产出 `新版首页改版方案-产品评审材料-2026-11-27.md`（33,069 B），
  但 Ticket 长时间停在 running，已人工 stop；因此“自动建 Ticket”已证明，“完成 Ticket 后
  自动回飞书”仍靠 v14 分段证据，未在本次整段重跑。
- 事件合并、`eventId` 关联、隐藏需求生成任务、inbox `{{now}}` 均已落库验证。

**V15（手动后台常驻）**：实测通过——
- `scripts\kairos.cmd install` 注册无 trigger 的 `Kairos-Supervisor`；`start` 触发 supervisor，
  supervisor 启动 3083 与 bridge；`status` 显示 supervisor/server/bridge 三个 PID；`stop`
  写停止标记并 `taskkill /T /F`，task 回到 Ready；再次 `start` 成功，3083/8788 均重新监听。
- supervisor 的父进程是 Task Scheduler 的 `svchost.exe`，不是当前 DSH 会话；关闭当前会话
  不会带走它。**没有开机自启**；登录后必须手动 `start`。
- 修复 server 启动环境：`ELECTRON_RUN_AS_NODE=1`（否则 Electron 按 GUI 启动并误加载
  desktop profile）、`PATH` 前置 `D:\Git\usr\bin`（否则上游 setup 用 `env` 探测 GitHub CLI
  时 `spawn env ENOENT`，`/kairos/api/overview` 返回 400）、启动前清理
  `E:\dsh-kairos-state.lock` 目录（proper-lockfile 的目录锁）。
- 修复后 `GET /kairos/api/overview` 返回 200；当前 11 条事实（2 waiting、7 done、1 stored、
  1 cancelled）。`docs/panel.png` 仍是 v12 截图；面板数据可读。

**V2**：hermetic 覆盖 duplicate trigger、admission ignore、cancel、5 分钟重试、文件幂等；**live 已验证**：
- `v2-a-1`（家庭补水，due now）→ accept，Ticket `bcb71acbff31e87b085308fe55e5a263`，Worker 运行中；
- `v2-b-1`（同一需求，20s 后 due）在 A 的 Ticket live 时触发 → Decision `ignore`，`memory-due` matched:`false`，reason 明确「live ticket ... already covers this need」⇒ 规则文本实现"同一需求不重复开单"，0 行代码；
- `v2-c-1` 在 due 前被置 `cancelled` → `trigger` 表 0 行、无 Decision ⇒ 取消不再发。

**上游 G1 注意**：`pnpm build` 成功，但 `pnpm check` 在 Windows 有 **9 个测试文件 / 43 个测试**失败，原因全是平台假设（`spawn sh/sleep/gh ENOENT`、symlink EPERM、Windows 路径分隔符、mode bits、`code 9009`）。**不修上游测试**；`pnpm check` 只用于我们自己的 V0。

**能力边界（v17，必须对用户直说）**：当前**不能**算完整 Kairos。已具备的是「长期事实 + 事件记忆/关联更新 + 聊天隐藏需求 → 任务事实/自动 Ticket + 到期主动服务 + 真实飞书群全量文本入站 + 飞书来源提醒/结果回群 + 完成 Ticket 的文档/表格随结果回群 + 低频议程审视 + 只读记忆/议程面板 + 可编辑 prompt/工具说明 + 文件 Channel + 手动 Task Scheduler 常驻」；缺桌面/手机/语音通知、真实微信适配器、持续视觉/音频感知、设备动作、冷却/安静时段、跨 Thread 全局议程、自动总结/遗忘/冲突消解、开机自启与跨重启恢复。**手动常驻不等于 7x24**：登录后要 `kairos.cmd start`，机器睡眠/重启后不会自动恢复。不要把 inbox 说成「自动记忆引擎」——它只是把消息交给 Router；也不要把 agenda 说成「Agent 会自己思考」——它只是定时把 `stored` 记忆交给 Router 再审一次。事件检索目前是词法 + 参与人 + 同日 + 一跳 link，不是完整 ProMemAgent；黑名单是规则匹配，不是权限沙箱。Worker 时间盒是提示 + steer，不是硬超时；5 分钟 steer 只有单测，Worker 真正失去响应时仍需人工 stop。工具说明外置只覆盖主 description 和顶层参数，嵌套 schema 仍由代码决定。面板是只读投影，不是推送，也不是第二套事实写入路径。

**下一步（M2 前）**：
1. **提交 v10**：已完成；v10 代码/文档为 `43db5a0` + `4037006`。
2. **stateDir 迁 E**：已完成（v11）。`C:\Users\deyif\.dsh\state\kairos` 已复制到 `E:\dsh-kairos-state`，profile patch 改为 `//?/E:/dsh-kairos-state`；重启后 `health.runtime=ready`、`health.kairos-memory=ready`（8 条事实，2 条 waiting）、`health.kairos-inbox=ready`、`health.kairos-agenda=ready`；锁文件是 `E:\dsh-kairos-state.lock`。旧 C 目录保留为回滚副本。DSH 会话目录仍在 C（迁移会改 workspace 编码），需要时再做独立 `DSH_HOME=E:\...`。
3. **独立只读面板**：已完成（v12）。同 bundle Client 半边 `client.js` + Host `src/panel.ts`；侧栏 Kairos、主面板、8 秒轮询、`GET /kairos/api/overview`；不改上游 `src/client`。只读，不写配置。live 证据见 §10 V12。
4. **真实飞书消息**：已完成（v13）。测试群 `oc_a7016b6071a8e14c3312cfe0537c0f60`；bridge `--chats` 白名单 + `--send-port 8788`；@ 与非 @ 真实消息均已进入 inbox，Router 提取事实；飞书来源事实经 `channel` 回群。群成员读取仍缺 `im:chat:*` 权限，不影响收发。
5. **飞书交付件**：已完成（v14）。`deliverCompleted` 收集任务目录文档/表格/图片（5 个、单个 ≤20MB），bridge `--files-root` 限根上传；live 文字+文件消息已发出，越界 502。还未用真实完成 Ticket 跑整段。
6. **手动后台常驻**：已完成（v15）。`scripts/kairos.ps1` + `kairos.cmd`；无触发器 Task Scheduler 任务 `Kairos-Supervisor`；`start/stop/status/logs`；无开机自启。
7. **事件记忆/P0（v16）**：已完成并 live 回放。EventStore、eventId、fact update、事件合并 prompt、隐藏需求自动任务、安全黑名单、可编辑 prompt 均已落库。
8. **Worker 收尾/回投（v17）**：已完成 live。时间盒规则 + `watchWorkers` steer；Ticket `a87fea...` completed，文字+文件回飞书 sent；bridge 修 `\\?\` 路径。5 分钟 steer 尚未 live 触发，Worker 进程完全失去响应时仍需人工 stop。
9. **工具 description 外置（v17）**：已完成；`stateDir/prompts/tools/` 已创建 8 个文件（6 个工具说明 + README + record 参数示例），服务重启后加载。
10. **真实微信适配器**：接 Wechaty 或企业微信；先做私聊/白名单，不要直接把不可信群聊灌进 Router。`scripts/wechat-bridge.mjs` 只提供 HTTP 契约与去重，不负责登录。
11. **可见通知 Channel**：飞书来源的 notify/结果/交付件已回原群（v13/v14/v17）；桌面/手机/语音仍缺。没有飞书 `channel` 的事实继续写文件 Outbox。
12. 把 `lastEmittedAt` 冷却/安静时段接进 `due()`（当前只记录，不阻止）；agenda 的 reviewed 目前是整批标记，决定是否需要按主题/按人的重新审视策略。
13. 补一次真实 GitHub 凭证的链路验证（当前 fake gh 只证明本地链路）。
14. M2 设备 Source：ESP32 bridge + permit/CAS/unknown ledger；验收场景 1 的语音动作走 `SourceChannel.send`。

## 11. 验收证据清单

- `outbox` JSON：`E:\dsh-kairos-state\kairos-outbox\c32b6be74225fd96ead19e6e2d21c5b642f144df.json`（v11 迁移后的副本；旧 C 路径保留为回滚副本）。
- inbox 证据：mock 文件 `...\kairos-inbox\feishu\inbox-demo-1.json` → fact `e0551067-6c3e-46f0-a39b-2c311a3ac335`（waiting、due `2026-12-02T07:00:00Z`、delivery notify、evidence 完整）；`kv` 有 `kairos-inbox:seen:feishu:inbox-demo-1`；`trigger` 0 行。测试后已删除 fact/seen/mock 文件；README 与 HANDOFF 记录的是这次 live 样本。
- notify 证据：测试时 `kairos-outbox\c38184b527410c7416f9ad3175938590e93c49c4.json` 为 `kairos-reminder:notify-live-1`、`kind:'notice'`；`trigger`/`ticket` 表 0 行；测试 fact/outbox/state 已清理，测试脚本已随 `.tmp/` 删除。
- 当前事实（v19 live 测试清理后）：共 16 条，2 条 stored、1 条 waiting（`quarterly-report-20261202`，due 2026-12-01T01:00Z，notify）、12 条 done、1 条 cancelled。v19 的测试 Event/Unit/Fact 已删除；V17 测试事实「写一份 3 行测试说明」已 done，对应 Ticket `a87fea...` completed。合同/三点/四点的提醒均已发送。
- agenda 证据：`agenda-live-1`（stored、无 dueAt）→ reviewed 键 `kairos-agenda:reviewed:agenda-live-1:2026-11-26T02:26:43.311Z` → 任务事实 `62207a53-a05d-4478-8c12-5844dc601a1f`（done、delivery ticket、dueAt 2026-11-26T02:28:25.183Z）→ Trigger `kairos-memory:62207a53-...:2026-11-26T02:28:31.975Z` → Ticket `5f2739e7135bdd9f14e72542352ee066`（“准备周末观展计划”，后被人工 stop，`outcome='stopped'`）；Worker 目录 `...\work\weekend-exhibition-plan-5f2739e7135b`。
- 面板证据：`GET http://127.0.0.1:3083/kairos/api/overview` 返回 200 JSON（v12 时 `counts.total=8`；v13 当前 `total=9`、`stored=1`、`waiting=2`、`done=5`、`cancelled=1`、`reviewed=1`、`pendingReview=0`；`agenda.intervalSeconds=60`、`maxFacts=8`）；3083 boot graph 含 `dsh-kairos` 且 `immediately:true`；Client bundle 13,969 B；截图 `docs/panel.png`；headless Chrome console 无 error。
- V13 飞书证据：真实群 `oc_a7016b6071a8e14c3312cfe0537c0f60`；bridge 命令带 `--chats`/`--send-port 8788`。@ 消息 `om_x100b7f4ec74b4cb4c4e72f71c7de019` → 事实 `496a5ea3-...`；非 @ 消息 `om_x100b7f4ea97ef0a0c1d06c4f7695743` → inbox + seen、Router 处理但无事实。`/send` 自检 `messageId om_x100b7f4eb3ae5ca8dfc5f143ac32627`；带 channel 的种子事实 → outbox `sent` + bridge 发送 `om_x100b7f4f4e0c80acc01f30ff0e3ed2b`；Router 从 mock 消息写入事实 `bca5e715-...` 且 channel 完整（测试数据已清理）。白名单外 chat 返回 403。规则文件 `E:\dsh-kairos-state\kairos-memory-rules.md`。
- V14 飞书交付件证据：`E:\dsh-kairos-state\work\_kairos-file-test\报告-文件发送测试.md`
  → bridge `/send` 文字 `om_x100b7f4f94a8a4a8c1c85f5397dae9b` + 文件
  `om_x100b7f4f946358b0c0f663237503205`；`E:\dsh-kairos\README.md`（`--files-root` 外）
  返回 502。测试文件已删除。附件收集单测在 `tests/memory.spec.ts`；未跑真实完成 Ticket 整段。
- V17 Worker 回投证据：Ticket `a87fea587c148bceceaf1197f54a1fc0` completed；outbox `kairos-result:a87fea...` 状态 sent；文字 `om_x100b7fb45b0814b0c0bebc77356e208`，文件 `om_x100b7fb4529e34a0c0862f94da0ee54`（`test-note.md`）。首次失败因 `\\?\` 路径，`plainPath` 修后重试成功。工具说明文件在 `E:\dsh-kairos-state\prompts\tools\`，当前服务重启后加载。
- V19 主动 Unit/多 Channel 证据：受控 Event `v19-live-event-20261128` + Unit `v19-live-unit-20261128` 从 stale 经 Router 重建为 active（revision 2，services `reminder`/`outline`）；把会议从 10:00 改到 14:00、Event revision 2 后再次重建为 revision 3，提醒 due 从 `2026-11-28T01:30Z` 更新到 `2026-11-28T05:30Z`。另一条 `importance=high`、channels 为飞书 + ESP32 的到期 notify 事实变为 `done`、`emissions=1`，两条 `kairos-memory:notified:v19-live-multichannel-20261128` / `:1` 都存在，bridge 生成 678,050 B WAV（17:33:30）。期间修复 `UnitStore.list()` 把 `prompted` 数值误当 Unit 的 `localeCompare` TypeError，以及 `watchUnits` 只写 Trigger 不 prompt Router。fixture 已删除。边界：受控注入，不是自然语言触发；`kairos_device_say` 未 live。
- V16 事件记忆证据：回放 5 条截图消息 → 事件 `kairos-memory:event:3e84201a-a1c7-4520-80f2-b110c1b66968`（3 facts、1 cue），任务事实 `0f765068-d210-4755-a6e6-8bd037ab0c01`（ticket、eventId、stored）；第二轮回放未来产品评审会 → 事件 `kairos-memory:event:f361efd2-50ac-4592-9293-db62b7ca5610`，任务事实 `1c8172ad-1e15-46ec-ba4d-816f9cb63b5a`（ticket、dueAt=now、done、emissions=1）→ Ticket `851d2c4e9500b34e4effa08d50ccaabe`。Worker 写出 `新版首页改版方案-产品评审材料-2026-11-27.md`（33,069 B）后长时间未结束，已人工 stop；完成回飞书未在本次整段重跑。
- V15 后台常驻证据：`scripts\kairos.cmd install` 注册无 trigger 的 `Kairos-Supervisor`；
  `start` 输出 `Kairos is running.`，`status` 显示 supervisor/server/bridge 三个 PID，
  `serverReady=true`、`bridgeReady=true`，supervisor 父进程是 `svchost.exe`（Task Scheduler），
  不是当前 DSH 会话。`stop` 后 taskState=Ready、3083/8788 均释放；再次 `start` 成功。
  修复前 `/kairos/api/overview` 因上游 setup 探测 `env ENOENT` 返回 400；启动前补
  `ELECTRON_RUN_AS_NODE=1` 和 `PATH=D:\Git\usr\bin;...` 后恢复 200。当前 14 条事实、
  面板可读。
- Ticket：`GET /orchestrator/api/tickets/8bb1aa2ba740fb9f9886d28c93a6923a`（V1 补水清单，completed）、`5f2739e7135bdd9f14e72542352ee066`（V10 观展计划，stopped）（需 cookie）。
- Decision：`GET /orchestrator/api/decisions`（observe 的 `wouldAccept` 与 auto 的 `accept`）。
- Worker 产物：`E:\dsh-kairos-state\work\water-purchase-list-8bb1aa2ba740`（v11 迁移后的副本）。
- 上游干净：`git -C E:\dsh-superagent-prototype status --porcelain` 为空（`lib/` ignored）。
- 本仓库：`git -C E:\dsh-kairos log --oneline`；M1 代码 `71dee04`，v5/v6/v7/v8 文档与代码 `67b3067`/`fbb9542`/`bd72013`/`0ead4ed`/`eb6e0ae`；v9 代码（inbox/bridge）与文档 `33baee7`；v10 agenda 代码与文档 `43db5a0` + `4037006`；v11 stateDir 迁移文档 `89e583b`；v12 面板代码与文档 `90360c2`；v13 飞书 A/B 代码与文档 `6e04c79` + `6ac79f8`；v14 交付件代码与文档 `8de04f7`；v15 后台常驻/面板修复代码 `021919f`，文档 `17173bb`；v16 事件记忆/自动任务代码 `4a65559`；v17 Worker 时间盒/回投/工具说明代码 `7740cc8`。
- Router 工具：master 会话 `orchestrator-cf482b8d15383466f79af4ed79170fe2` 的 `session.v4.jsonl.zstd` 中 `turn 7` 有 `kairos_fact_record` 的 `tool/call` 与 `{"ok":true}` 的 `tool/result`；事实 `5c41fa51-d4f3-4b3f-9e97-8e9ec8c99d39`。
