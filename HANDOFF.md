# Kairos 开发交接

> 代码基线 `main @ c7caa31`，核对于 2026-12-01。这里记录项目背景、实现边界和接手入口。新会话先以当前分支和工作区为准，现场状态以运行时检查为准。

## 1. Kairos 要解决什么

Kairos 是面向个人的主动服务 Agent。它从聊天、语音和按需感知里理解用户正在处理的事，记住日程、需求和证据，并在需要时提醒用户、复用手头材料或准备一份交付物。典型场景是从飞书群聊得知评审会议，记住相关议题和材料需求，等用户有空时判断是否已有报告，必要时由 Worker 准备，再把结果交给本人。

`E:\ProactiveAgentDemo` 是前代原型，提供场景和领域经验。本仓库 `E:\dsh-kairos` 是独立的 DeepSeek Harness（DSH）插件工程。项目要验证的是用插件补足个人主动服务所需的记忆、时机和感知能力，由 DSH 提供会话、授权和执行。长期目标是 7×24 主动服务，当前 Windows 部署已支持跨开发会话手动常驻，启动由用户触发。

- **Kairos** 管证据、事件记忆、主动服务、到期检查、投递选择和设备桥接。`src/index.ts` 是 Host 装配入口，`client.js` 是 DSH 内的只读面板。
- **DSH / dsh-superagent** 管 Router 和 Worker Session、Source / Trigger / Thread、准入和 Eval、Ticket / Assignment、Outbox 与重试。`src/contracts.ts` 是本插件调用的结构契约。
- **Router** 是 DSH 的 master Session，负责理解上下文、维护记忆和决定下一步。`kairos_*` 工具注册到 master。**Worker** 由 DSH 针对 Ticket 派发，在工单工作目录产出材料并用 `orchestrator_report` 回报。
- 新能力优先落在 Kairos 插件、profile 配置或桥接层，复用既有 DSH 契约。开发和联调使用独立 `kairos` profile。上游源码的本机参照是同级 `E:\dsh-superagent-prototype`，本次核对为 `8c32a9d`，工作区干净。新环境可用同级目录放置这一版本的上游源码。 [上游原型仓库](https://github.com/deepseek-ai/dsh-superagent-prototype)

## 2. 用一条链路理解代码

```text
飞书聊天 / 微信适配器的 JSON -> Inbox 批处理 ─────┐
Duet 转写 / ESP32 Sense -> Observation 证据 ──┼─> Router
Agenda / 事件修订 / 到期决策 ──────────────────┘
                                                  |
                                      Event -> ProactiveUnit -> Fact
                                                  |
                          ┌───────────────────────┴─────────────────┐
                          |                                         |
                   notify 提醒 / 决策                    ticket -> DSH Policy / Eval
                          |                                         |
                          |                                  Ticket -> Worker
                          |                                         |
                          └────────────> DSH Outbox / Channel <─────┘
                                  飞书文字和文件 / 语音 / 本地文件
```

### 入口、记忆与重审

1. **入站先提供证据和上下文。** 飞书 / 微信桥写每条消息的 JSON。Inbox 按来源和消息 ID 去重，给 Router 的批次包含消息原文、来源、相关 Event 和近期上下文。Router 决定提取什么。Inbox 的 `seen` 与 Agenda 的 `reviewed` 在 prompt 成功返回后写入，排查提取结果要继续看 Router 的工具调用及落库。ESP32 Sense 采集有限窗口，桥接落盘原始媒体，配置的 VLM / ASR 把可用输入转成文本 Observation。Duet 把转写保存为 Observation，再排队唤醒 Router。Observation ID 可供记忆引用。
2. **Event 是记忆根。** 同一个 `eventKey` 用来合并日程、人物、上下文和后续修订。Event 内嵌的 `facts`、`cues`、`links` 表达已知信息和联系。顶层 `Fact` 是从主动服务派生的可调度记录，承载 `dueAt`、渠道和执行状态。事件检索使用本地词法、参与者、日期和一跳链接。
3. **一个 Event 对应一个 ProactiveUnit。** Unit 管这一件事的服务集合，可以为空。正常写入用 `kairos_memory_apply` 提交 Event 与完整服务列表。更新已有 Event 会将 Unit 标为 `stale`，暂停子 Fact 的到期处理及完成件回投。可用 `kairos_unit_rebuild` 按稳定的 `serviceKey` 提交完整服务集，或用 `kairos_unit_cancel` 停止整个单元。非空重建会取消缺席的未完成服务，已完成的交付保留在历史里。旧的 `kairos_fact_record` / `kairos_fact_update` 已从 Router 工具列表移除，启动迁移负责补齐旧 Fact 的 Event 和 Unit。
4. **Agenda 给长期需求一次重审机会。** `kairos-agenda` 默认每 15 分钟找未审视的 `stored` 非 `notify` Fact，按 Fact ID 和更新时间标记已审视。Router 可以据此更新 Event / Unit，并给需要行动的服务安排到期时间。Agenda 的输出是 Router prompt。事件修订导致的 stale 重审由 `watchUnits` 单独处理。

### 到期、执行与交付

| 路径 | 实际行为 |
| --- | --- |
| `notify + direct` | 到期后由 `watchMemory` 调 `ctx.notify` 进入 DSH Outbox。纯提醒在这条路径上直接交给 Channel。 |
| `notify + sense` | 先唤醒 Router。Router 调用 `kairos_device_sense`，再用 `kairos_fact_deliver` 选文字、语音或两者。工具把策略改为 `direct`，下一轮 watcher 投递。画面遮挡或 unknown 时回退语音是当前 demo 的提示策略。 |
| `notify + plan` | 先唤醒 Router 做决定。已有材料走只读工作区检索、`kairos_report_record` 和 `kairos_fact_deliver`。需要新报告时用 `kairos_work_request` 生成到期的 `ticket` Fact。报告版本按同一个 `reportId` 追加。 |
| `ticket` | Kairos 用 `ctx.receive` 提交无真人发送者的 Trigger。DSH 按 Policy / Eval 判定是否建 Ticket。主动工单需要具体可交付物，部署需启用 Memory Source 和相应 Policy。`src/safety.ts` 对支付转账、移除成员等意图做关键词匹配，服务创建时可降级为提醒，到期工单也会再检查。 |

- **时机。** `watchMemory` 默认每 2 秒检查。全局 busy 区间内会一起暂停到期处理和完成件回投。`kairos_availability_next` 在忙碌时可以算出区间结束再加 10 分钟的时间，服务实际何时恢复取决于写入的 `dueAt` 和 watcher 的 busy 判断。入站代填 busy 的 owner 判断当前由 Router 提示引导。已记录的准入过滤或通知失败按 5 分钟间隔重试。
- **渠道。** 显式 `channels` 优先于 `targets` 和 importance 默认策略。高优先级的纯提醒可同时用文字与 ESP32 语音。通知按 Fact ID 和渠道序号防重，完成件按 Ticket ID 防重。文件 Channel 的回退目录为 `<dataDir>/kairos-outbox`。
- **完成件。** `deliverCompleted` 检查关联 Ticket 已 `completed` 且有 Worker 摘要，挑选最多 5 个白名单附件，单文件上限 20 MiB，并将附件暂存到 `<dataDir>/work/kairos-results/<ticketId>`。飞书桥从配置的文件根发送文件。Worker 超过 5 分钟会收到一次 `steer` 催收提示，Ticket 仍按 DSH 的报告流程完成。
- **受众。** Kairos 的 Ticket 完成件回投默认要求 `owner_private`，优先使用 owner 的飞书 `open_id`，其次使用已知的私聊 `chat_id`。`owner_approved_group` 用于用户明确批准的群交付，私聊缺绑定时完成件回投会报错。普通提醒可走原会话。用 `chat_id` 作为私聊绑定且桥接启用了会话白名单时，也要放行该私聊。修改受众策略时同时检查 Kairos 的完成通知，以及 DSH 按原 Trigger Channel 发送的 `orchestrator_reply`。
- **状态。** `Fact.status=done` 表示 Fact 已交给 DSH、已进入通知流程，或已由 Router 转为后续任务。确认 Worker 完成看 Ticket 的 `ended.outcome`，确认发送看 DSH Outbox / bridge，确认实际收件或播报看终端。

## 3. 从哪里改

| 要改什么 | 源码入口 | 首选回归 |
| --- | --- | --- |
| 插件启动、状态迁移、面板 | `src/index.ts`、`src/data.ts`、`src/panel.ts`、`client.js` | `tests/data.spec.ts`、`tests/panel.spec.ts` |
| 事件、证据关联、改期和服务重建 | `src/events.ts`、`src/memory.ts`、`src/units.ts`、`src/unit-service.ts`、`src/unit-watch.ts`、`src/tools.ts` | `tests/events.spec.ts`、`tests/memory-model.spec.ts`、`tests/units.spec.ts` |
| 聊天入站、议程、提取规则 | `src/inbox.ts`、`src/agenda.ts`、`src/prompts.ts`、`src/tool-prompts.ts`、`config/` | `tests/inbox.spec.ts`、`tests/agenda.spec.ts`、`tests/tool-prompts.spec.ts` |
| 到期、渠道、私聊和报告 | `src/source.ts`、`src/facts.ts`、`src/delivery.ts`、`src/audience.ts`、`src/availability.ts`、`src/reports.ts`、`src/workers.ts` | `tests/memory.spec.ts`、`tests/meeting-case.spec.ts`、`tests/delivery-decision.spec.ts`、`tests/audience.spec.ts`、`tests/workers.spec.ts` |
| 感知、设备、Duet | `src/device-api.ts`、`src/esp32-kind.ts`、`src/sense-service.ts`、`src/perception.ts`、`src/observations.ts`、`src/duet.ts`、`scripts/esp32*-bridge.*`、`firmware/` | `tests/device-api.spec.ts`、`tests/sense.spec.ts`、`tests/perception.spec.ts`、`tests/duet.spec.ts` |
| Windows 部署、飞书和微信适配 | `scripts/kairos.cmd`、`scripts/kairos.ps1`、`scripts/kairos.config.json`、`scripts/*-bridge.mjs`、`cordis.patch.yml` | 本地语法检查与按场景联调 |

**改提示词时同时看配置和代码入口。** 可编辑模板和说明覆盖在 `<configDir>/prompts/`，聊天整理规则在 `<configDir>/kairos-memory-rules.md`。工具描述覆盖支持主说明和顶层参数说明。参数结构、工具实际注册、状态迁移和执行边界由 TypeScript 实现。新增或下线工具时搜索其名称，检查模板、规则和测试是否仍引用旧接口。

## 4. 开发和联调

在仓库根目录运行以下检查，首次安装或依赖变化时运行 `pnpm install`。项目需要 Node `^22.19 || >=24`、pnpm 和 DSH `>=0.2.1-alpha.2 <0.3.0`。完整测试需要同级 `../dsh-superagent-prototype/src`。`tests/memory.spec.ts` 经由 `@upstream` 别名使用真实上游 Engine。

```powershell
git status --short --branch
pnpm install
pnpm check
node --check client.js
node --check scripts/feishu-bridge.mjs
node --check scripts/wechat-bridge.mjs
```

`pnpm check` 依次执行 build、typecheck、Vitest，Host 产物是 `lib/index.js`。只改代码或文档时可以直接在本地验证。新机器或新 profile 需要建立上游宿主和 Kairos 插件链接，当前 Windows 安装曾使用 `& 'D:\deepseekharness\resources\runtime\cli\bin\dsh.cmd' plugin --profile kairos add E:\dsh-kairos` 安装本地包。已有 profile 改 Host 代码要重建并重启才会加载新产物。

| 本机位置 | 内容 |
| --- | --- |
| `%USERPROFILE%\.dsh\profiles\kairos` | 独立 DSH profile。检查 Kairos bundle、Source 开关、Policy、owner 绑定和可选的 Duet adapter。 |
| `E:\dsh-kairos-state` | DSH 宿主状态，含 `orchestrator.sqlite`。Windows profile 的兼容写法为 `//?/E:/dsh-kairos-state`。 |
| `E:\Kairos\data` | Kairos 运行数据。Event / Unit / Fact / Observation 等索引在 `state.json`，另有 `kairos-inbox/`、`observations/`、`voice/`、`work/`、`logs/`、`run/`。 |
| 仓库内 `config/` | 本机配置的 `configDir`，保存可编辑的模板和规则。插件在未配置时依次查环境变量和平台缺省目录。 |

- **Windows 进程。** `scripts\kairos.cmd install` 注册手动 Task Scheduler 任务。日常用 `start / status / logs / stop`。Supervisor 管 DSH `3083`、飞书桥 `8788`、可选的 Duet gateway `3080` 和 ESP32 IDF bridge `8790`，本机配置在 `scripts/kairos.config.json`。DSH 启动需要 Electron Node 模式。遇到 `spawn env ENOENT` 或残留目录锁先看 supervisor 日志。上游 Windows 构建兼容脚本 `scripts/windows-portability.mjs` 依赖具体构建产物，重建上游后确认目标版本再使用。
- **现场观察。** 用 `kairos.cmd status` 取得当前 DSH 入口。在 UI 选中 orchestrator master Session 再验证 `kairos_*` 工具，首页可能打开 ordinary Session。面板数据来自 `GET /kairos/api/overview`，DSH admission、Decision、Ticket 和 Outbox 到宿主查看。测试主动工单时启用 `kairos-memory`，按需将 `memory` 行的 `unlistedUnaddressed` 配成 `inferred` 并启用至少一条 Policy 规则，先用 `observe` 看候选，再用 `auto` 验证执行。

- **备份。** `kairos.cmd archive` 和 `restore` 会停启服务。快照覆盖 Kairos data、DSH host state 和 config，并记录匹配的 Session 副本。恢复会校验 manifest，并隔离现有目录后再还原 data / host / config。迁移或有损操作前可用归档建立回滚点。见 [归档与回滚](docs/MEMORY-ARCHIVE.md)。

### 本机 `kairos` profile 如何加载

1. `scripts\kairos.cmd start` 触发 `Kairos-Supervisor`。Supervisor 以 Electron Node 模式运行已安装的 DSH CLI，传入 `--profile kairos --no-open`，并启动各本地桥接进程。DSH CLI 已核对为 `0.2.2-rc.5`。
2. `%USERPROFILE%\.dsh\profiles\kairos\package.json` 的 `dsh.profile.bundles` 加载 `dsh-superagent` 和 `dsh-kairos`。已核对两个 `node_modules` junction 分别指向 `E:\dsh-superagent-prototype` 与 `E:\dsh-kairos`，两处均有构建产物。
3. Kairos 包的 `dsh.bundle.patch` 指向仓库里的 `cordis.patch.yml`，装配 Host 插件。profile 自己的 `cordis.patch.yml` 设置 Web Server、SuperAgent 宿主状态目录和 Kairos 的数据目录、配置目录、owner、模型及工作区等部署值，还通过 `insert` 装配 `duet-front`、`voice-adapter`。打开 `3083` 使用这个 profile，检查工具时在 UI 选中 `dsh-superagent orchestrator` 会话。
4. SuperAgent 挂载运行时并提供 `orchestrator`。Kairos 的 `apply` 通过 `inject` 使用 `orchestrator`、`agents`、`webServer`，注册 Source、watcher、Router 工具和 HTTP 路由。Web Client 由包的 `./client` 导出及 `dsh.client` 配置加载。

### 飞书、ESP32 和 Duet 接在哪里

| 集成 | 入口到 Router | 结果怎么返回 |
| --- | --- | --- |
| 飞书 | Kairos 走自有 Inbox。`scripts/feishu-bridge.mjs` 用已登录的 `lark-cli` bot 订阅 `im.message.receive_v1`，按会话白名单和消息类型筛选，写 `<dataDir>/kairos-inbox/feishu/*.json`。`watchInbox` 把一批消息作为记忆整理上下文提交给 master Session。 | DSH Outbox → `kairos-inbox` Channel → `POST http://127.0.0.1:8788/send` → bridge 调 `lark-cli` 发文字及文件。Supervisor 把附件根指向 `<dataDir>/work`，会话白名单在 `scripts/kairos.config.json`，owner 绑定在 profile 的插件配置。 |
| ESP32 | 当前 supervisor 启动 `scripts/esp32-idf-bridge.py`，从 `esp32DeviceUrl` 访问板上的最小 ESP-IDF 固件。Router 工具 `kairos_device_sense` 调本地 `8790/sense`，桥并行采五帧和约五秒音频，使用板上的 `/snapshot` 与 `/record`。媒体留在本机，Kairos 经 VLM / ASR 形成 Observation 和 PerceptionSession。 | `kairos-esp32` Channel 或 `kairos_device_say` 调桥的 `POST /say`，Windows TTS 生成 WAV，桥提取 PCM 并提交到板上的 `POST /audio` 播放。旧 ESPHome bridge 另有按键转发和单次监听接口，适配差异见第 5 节。 |
| Duet | `3083/duet` 页面经 DSH 的语音代理连接本机 `3080` 实时网关。网关用 Qwen Realtime 生成转写，以 `duet.agent.request` 交给 `duetAgent` 适配器。普通话语进入 `kairosVoice.accept`，写转写和 Observation，再唤醒同一个 master Session。带 `reply_to` 的工单追问答复由 adapter 送 SuperAgent Intake。 | `kairos_duet_say` 通过 DSH Outbox 的 `duet` Channel 回给 adapter，进入 Duet 事件流供前台／网关消费。检验播报时同时确认有活动的 Duet 工作区、事件回传和实际音频。 |

Duet 的两条 profile junction 指向 `%USERPROFILE%\.dsh\work\voice-front\dsh-duet` 和同级 `adapter`，网关入口是同级 `gateway/src/index.mjs`，由 supervisor 独立启动。连接设置保存于 `%USERPROFILE%\.dsh\dsh-duet\voice.json`，本机核对为 Agent 模式，后端是 `ws://127.0.0.1:3080/ws?protocol=realtime_v2`。网关默认转发完整话语，`reply_to` 是单独的协议分支。VLM / ASR 密钥由 `KAIROS_VLM_API_KEY`、`KAIROS_ASR_API_KEY` 提供。微信目前提供 `POST /message` 采集契约，真实适配器需另行接入。

### 开发 DSH / SuperAgent 扩展

1. **选拥有行为的接口。** DSH / Cordis 提供插件装配、服务依赖、Agent 工具、Host 路由与 Client 插槽。SuperAgent 提供 `orchestrator`、Source 注册表、会话、Policy / Eval、Ticket 和 Outbox。需要 Router 专属工具时用 Agent scope，需要外部执行候选时用 Source 的 `receive`，仅需递送通知时用 `notify`。聊天整理和环境判断通过 `sessions.prompt(masterId, ..., 'queue')` 进入 Router。上游自带的 Feishu Source 是另一条直接生成 Trigger 的入口，Kairos 的飞书记忆采集走自己的 Inbox。
2. **按本机版本确认契约。** DSH 侧从安装包的 `@deepseek-ai/dsh-agent-preset/skills/dsh-doc` 查 `plugin-development.md`、`host-plugin.md`、`practices.md`。本机版本在 Desktop 的 `app.asar` 内，可用 Electron 的 Node 模式读取。已有 `cordis_inspect_list` / `cordis_inspect_query` 的 DSH Session 也可查当前服务、事件、配置和工具。SuperAgent 侧以 `E:\dsh-superagent-prototype` 为根，入口见其中的 [src/index.ts](../dsh-superagent-prototype/src/index.ts)、[src/app/runtime.ts](../dsh-superagent-prototype/src/app/runtime.ts)、[src/sources/kind.ts](../dsh-superagent-prototype/src/sources/kind.ts)、[src/sources/host.ts](../dsh-superagent-prototype/src/sources/host.ts)、[src/app/source-context.ts](../dsh-superagent-prototype/src/app/source-context.ts) 和 [src/policy.ts](../dsh-superagent-prototype/src/policy.ts)。修改 Source 前查上游 `docs/008-cookbook.md`，涉及授权和部署时查同目录 `002-authorization.md` 和 `006-deployment.md`。 [DSH 插件开发指南](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/preset/agent-preset/skills/dsh-doc/references/plugin-development.md) · [DSH 插件实践](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/preset/agent-preset/skills/dsh-doc/references/practices.md) · [SuperAgent Source 扩展指南](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/008-cookbook.md)
3. **构建和装配。** 现有 bundle 遵循 `package.json` 入口、`cordis.patch.yml` 装配和 Host 的 `name / inject / Config / apply`。用 `ctx.effect` 管 Source、路由和服务的注册/释放，后台任务用 AbortController 收尾，在 agent scope 注册的工具由插件保留 disposer。新增 Source 要先注册 kind 再创建 context，等待 Host ready，核验 Source 启用状态后开始轮询。补出站时实现 `SourceKind.channel` 的 `allowed`、`link`、`send`，区分 `sent`、`gone` 和可重试异常。定义稳定的 Trigger ID、Thread ID 和 Channel 地址，变更这些字段时检查旧状态兼容。
4. **在隔离的 profile 验证。** 从本仓库构建并执行 `pnpm check`，需要安装时使用 DSH 的 `plugin_manager`／插件面板，或上文已核对的本机 CLI。用 Router 工具调用、Source health 或面板确认装配。宿主 setup 未完成时，先看 SuperAgent 管理页与 runtime health。主动工单另查 `source:kairos-memory`、admission、Eval mode、Decision、Ticket 和 Outbox。改 Channel 时覆盖下游接收、失败重试及重复投递。已有链接改 Host 后重建并按联调流程重启。

## 5. 已验证到哪里

- **当前源码基线。** 2026-12-01 实跑 `pnpm check`，构建、类型检查、21 个测试文件和 133 个测试全部通过。Web Client、飞书桥和微信桥通过 `node --check`。同级 SuperAgent 运行注册、Policy、Outbox、Session 投递、Eval 和 bundle 装配的定向回归，6 个文件共 364 项通过。追加核对了本机 DSH 版本、profile 链接和四个监听端口。飞书与 ESP32 bridge 的 `/health` 返回正常，ESP32 板上的 `/health` 也有响应。功能验收仍以消息到达、采集内容和实际播放为准。
- **历史现场证据。** 旧交接记录了飞书真实消息入站、事件改期后 Unit 重建、到期工单进入 DSH、Worker 完成后飞书收到文字和附件，以及最小 IDF 固件在镜头遮挡场景下播报。会议调研样例有实际报告和附件送达记录，早期样例曾手工修正附件路径，后续自动 staging 有回归测试覆盖。每条记录对应当时的版本和配置。原始日志线索和样例 ID 可用 `git show 3f0a007:HANDOFF.md` 查阅。
- **近期代码演进。** `28e0401` 接通会议调研、可用性与报告版本，`3f0a007` 统一 Event / Unit / Fact，`6325299` 与 `268f965` 收紧完成件受众，`5c13870` 和 `b3f52ef` 把 Duet gateway 与 ESP32 IDF bridge 纳入 supervisor。
- **近期端到端验收。** 接手联调时优先复验三条完整路径。飞书群输入到 owner 私聊附件，ESP32 Sense 到实际播报或文字提醒，Duet 转写到 Router 改期再向同一前台回复。用 Event / Fact / Ticket / Outbox 和终端结果定位卡点。脚本见 [现场演示](docs/DEMO-SCRIPT.md)。

### 当前实现里值得带着查的边界

| 现象 | 当前代码与定位 |
| --- | --- |
| 清空服务后旧提醒还能触发 | `MemoryGateway.apply` 收到空 `services` 会将 Unit 激活为无服务的快照，旧子 Fact 保留原状态。已用内存存储复现。创建纯记忆事件可用空列表，撤销已有服务用 `kairos_unit_cancel`。定位 `src/memory.ts`、`src/source.ts`。 |
| 同一已发提醒改期后再次到期却没有新消息 | 非空重建可重开同一 Fact ID，旧的通知防重键仍按 Fact ID 和渠道序号命中。已用内存存储复现。定位 `src/unit-service.ts`、`src/source.ts`。 |
| ESP32 显示 ready，单次观察或监听仍失败 | 当前 IDF bridge 有 `POST /sense` 和 `POST /say`。单次观察工具使用 `POST /camera/snapshot`，IDF bridge 只提供 GET，`POST /listen` 则由 ESPHome bridge 提供。注册健康和 bridge HTTP 健康需配合真机采集或播报检查。定位 `src/esp32-kind.ts` 和两套 bridge。 |
| 规则文件还在引导裸 Fact 写入 | `config/kairos-memory-rules.md` 中仍有 `kairos_fact_record` 历史引用。接手改记忆入口时按注册表和 `kairos_memory_apply` 的 schema 核对生效提示。 |

持续感知与基于在场条件的触发仍属后续范围。当前交付以按需 Sense、到期 watcher、有限议程审视和手动 Windows 常驻为基础。详见 [后续工作](docs/FUTURE-WORK.md)。

## 6. 下次交接怎么更新

每次改变行为、部署方式或验收状态时，就地更新对应小节。记录实际修改、验证命令和结果，以及仍待实测的边界。临时任务如需跨 Session 继续，只补当前目标、已有改动、阻塞和可复验的下一步。完成后把结果归回对应小节。版本历史、完整日志和一次性样本可回查 Git 与专项文档。
