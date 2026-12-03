# Kairos 开发交接

> 核对日期 2026-12-02（Asia/Hong_Kong）。本机 `main` 的 HEAD 为 `be6d680`，本次交接描述含未提交改动的工作区。接手时先核对 Git、实际加载的 `lib/index.js` 和设备状态。阶段演进及故障证据见 [STAGE-SUMMARY.md](STAGE-SUMMARY.md)，公开简介与复现入口见 [README.md](README.md)。

## 1. 项目与宿主边界

Kairos 是 DSH 上的个人主动服务 Agent。它从聊天、语音和按需感知整理证据，维护日程与需求，再安排提醒或准备交付物。典型路径是飞书群聊提到一场评审，Kairos 合并后续改期，安排会前提醒或材料任务，最终经授权渠道交给用户。`E:\ProactiveAgentDemo` 是场景原型，当前工程在 `E:\dsh-kairos`。

- Kairos 持有 Inbox、Observation、Event、ProactiveUnit、Fact、可用性、报告版本与设备桥接，入口为 `src/index.ts`，DSH 面板为 `client.js`。面板以 Event 为单位，状态由事件时间和实际服务、Ticket 推导。
- DSH / dsh-superagent 持有 Router 和 Worker Session、Source / Trigger / Thread、准入和 Eval、Ticket / Assignment、Outbox 与重试。插件通过 `src/contracts.ts` 中的结构契约调用宿主。本机上游源码在 `E:\dsh-superagent-prototype`，核对版本 `8c32a9d`。
- Router 是 DSH orchestrator master Session，承担意图提取、记忆维护和投递决策，`kairos_*` 工具只在 master scope 注册。Worker 由 DSH 按 Ticket 派发，在工单工作目录交付材料，通过 `orchestrator_report` 回报。

```text
飞书 / 微信桥 → Inbox ───────────────┐
Duet / ESP32 对话与 Sense → Observation ─┼→ Router → Event → ProactiveUnit → Fact
Agenda / 事件重审 / 到期决策 ───────────┘                                  │
                                                    ┌────────────────────┴────────────────────┐
                                                    notify                              ticket
                                                    直投 / 感知 / 计划                  Policy / Eval → Ticket → Worker
                                                    └────────────────────┬────────────────────┘
                                                          DSH Outbox → 飞书 / Duet / ESP32 / 本地文件
```

## 2. 跟踪一条服务

### 从来源到时间

| 入口 | 证据与可信时间 |
| --- | --- |
| 飞书 / 微信 | `scripts/*-bridge.mjs` 与 `scripts/inbox-file.mjs` 写 `<dataDir>/kairos-inbox/<source>/*.json`。`watchInbox` 按来源和消息 ID 去重，为每条消息建立可查的 `origin`。飞书使用消息 `create_time`。微信 `POST /message` 可收来源时间，第三方直接写 Inbox 时用有偏移的 `capturedAt` 或 `null`。历史 `at` 单独存在时只能视为未知，可能包含接收时间。 |
| ESP32 对话 | 网关收到板端 `speech.start` 时记录时间，暂存话轮音频为 WAV，经带鉴权的 `POST /kairos/api/esp32/utterance` 转写。`src/esp32-voice.ts` 保存 Observation，以同一来源时间排队唤醒 Router。重复请求复用已记录证据。 |
| Duet 对话 | Qwen Realtime 输出转写，经 adapter 的 `kairosVoice.accept` 写 Observation，工单 `reply_to` 走 SuperAgent Intake。Supervisor 新启动 Duet 时由 `scripts/duet-capture-loader.mjs` 在内存中给匹配的网关加时间钩子，将本地 VAD 与 provider 话轮 ID 对齐。版本匹配失败、缺 VAD 或无法对齐时报告未知。已有外部进程占用 3080 时，普通 supervisor 重启可复用该进程，需核对它是否加载了兼容层。 |
| ESP32 Sense | `src/sense-service.ts` 调网关采集有限窗口，媒体落盘后交 VLM / ASR，保存 Observation 与 PerceptionSession。检查部分成功、画面空白、静音等状态时同时看原始媒体、provider 和 Session。 |

`src/time.ts` 解析 Router 传入的结构化意图。`timeIntent` 写事件，`dueIntent` 写原定服务时刻。绝对时间需要 UTC 偏移或 `Z`。`calendar` 是日期加当地钟点，`source_calendar` 是来源日期加天数再取当地钟点，`after_source` 按原消息或话轮时刻加分钟，`before_event` 按事件时刻提前。`src/source-time.ts` 按 `origin.kind/id` 从状态库核验来源。未知锚点、DST 跳时和重复小时要求澄清。时间细节随 UTC 时刻保存，profile 的 `timeZone` 默认 `Asia/Hong_Kong`。`kairos_event_list.onDate` 按用户本地日期查询。测试延迟转写和重试时，核对同一条来源的 `anchorAt`。

### 写入与重审

- Event 是记忆根。`eventKey` 用于合并同一事件。Event 内的 `facts/cues/links` 表达事件证据和关联，顶层 Fact 是可调度的服务记录。每个 Event 对应一个可为空的 ProactiveUnit。
- `kairos_memory_apply` 提交 Event 和全量服务。`kairos_event_upsert` 单独更新 Event 后，既有 Unit 变为 `stale`，在重审完成前暂停它的到期处理与完成件回投。`kairos_unit_rebuild` 根据稳定的 `serviceKey` 复用 Fact，取消缺席的未完成服务，空数组可以清空服务。`kairos_unit_cancel` 取消整个单元。已完成的历史交付可保留。旧裸 Fact 工具已退出 Router 工具面，启动迁移补齐旧聚合关系。
- `watchAgenda` 默认每 15 分钟让 Router 重审 `stored` 且非 `notify` 的 Fact。`watchUnits` 处理 stale Unit。`seen` 和 `reviewed` 反映 prompt 已提交成功。确认提取或调度成功时继续核对工具调用和持久化状态。
- DSH 在工具输出渲染前检查无损 JSON。`registerFactTools` 返回前递归省略对象中的 `undefined` 属性。写入可以已经成功而回执被宿主拒绝。遇到 `INVALID_TOOL_OUTPUT` 先核对 Event、Unit、Fact 和 Outbox，再判断是否需要重试。相关回归经真实工具注册入口执行。 [工具实现](src/tools.ts) · [回执回归](tests/tool-prompts.spec.ts)

### 到期与投递

| Fact 路径 | 执行入口 |
| --- | --- |
| `notify + direct` | `watchMemory` 每 2 秒检查到期，通过 `ctx.notify` 提交 DSH Outbox。普通飞书纯提醒通常按原会话文字发出。 |
| `notify + sense` | 到期先唤醒 Router，用 `kairos_device_sense` 采集，再用 `kairos_fact_deliver` 选择 `text/voice/both`。工具改为 `direct`，下一轮 watcher 投递。当前演示提示在多人或有人说话时选文字，镜头遮挡或画面未知时可选语音，设备离线等异常优先已授权文字渠道。 |
| `notify + plan` | Router 检查已存在的材料。复用报告走 `kairos_report_record` 和 `kairos_fact_deliver`。需要生成材料时用 `kairos_work_request` 形成到期的 Ticket Fact。 |
| `ticket` | `ctx.receive` 提交无真人发送者的 Trigger。DSH 依据 Policy / Eval 决定是否建 Ticket。主动工单需具体交付物。状态、执行记录及准入原因看宿主。 |

- `Event.time` 是事件时刻，`Fact.dueAt` 是原定服务时刻，`availableAt` 保存忙碌延期，`deferredFrom` 用于重算。默认 `flexible` 在忙碌后加 10 分钟缓冲，取消忙碌可释放服务。显式 `hard` 可在忙碌时照常进入到期处理。完成件回投仍受全局 busy 限制。`kairos_availability_set/next` 共享时间解析。
- 显式 `channels` 优先，其次 `targets`，再按 importance 和 fallback 渠道选择。高或紧急的纯提醒可默认带 ESP32，普通饮水类提醒默认 `direct` 且回原会话。感知由 `interruptionPolicy` 控制。想单独验感知链路，可用新事件明确要求「到点先感知环境，再决定文字或语音」。 [渠道规则](src/delivery.ts) · [Inbox 提示](config/prompts/inbox.md)
- 改期或投递内容实际改变时复用 Fact ID，更新 `deliveryVersion`，按版本和渠道索引去重，有宿主 `outbox.withdraw` 时撤回旧的待发送提醒。已进入外部发送的消息可能已经离开 Outbox。定时提醒使用绝对时刻避免队列里的相对时间失真，用户指定的语音原句用 `speechMode=verbatim`。
- 回投工单完成件默认 `owner_private`。先查 owner 的飞书 `open_id`，再查可用私聊 `chat_id`。允许群投递需显式 `owner_approved_group`。最多暂存 5 个允许类型的附件，单个上限 20 MiB，目录为 `<dataDir>/work/kairos-results/<ticketId>`。排查受众时还要核对上游 `orchestrator_reply` 路径。`Fact.done` 表示 Kairos 已完成本阶段处理，最终发送查 Outbox，实际播放查设备回执。

## 3. 本机开发和复验

### 构建与装配

1. 在仓库根目录运行 `pnpm install` 和 `pnpm check`。Node `^22.19 || >=24`，DSH `>=0.2.1-alpha.2 <0.3.0`，本机 CLI 为 `0.2.2-rc.5`。完整测试引用同级 `../dsh-superagent-prototype/src`，运行真实上游 Engine。Host 输出是 `lib/index.js`。
2. 本机 `%USERPROFILE%\.dsh\profiles\kairos` 下的 `package.json` 加载 `dsh-superagent` 和 `dsh-kairos`。两个 junction 指向本地源码。profile 的 `cordis.patch.yml` 设置宿主状态、Kairos 数据及配置、模型、owner 和可选 Duet 组件。插件的 `cordis.patch.yml` 装配 Host，`src/index.ts` 用 `orchestrator / agents / webServer` 注册。
3. `scripts\kairos.cmd install` 注册手动 Task Scheduler 任务。用 `start / status / logs / stop` 联调。代码或进程配置更新后重新构建并重启相应宿主或桥接。Supervisor 在 Electron Node 模式启动 DSH `3083`，另管飞书 `8788`、可选 Duet `3080`、设备网关 HTTP `8790` 与热点 WSS `8791`。本机参照 `scripts/kairos.config.json`。`status` 输出的 DSH URL 可能带环回访问 token，汇报时使用健康字段和 PID。
4. DSH UI 选择 orchestrator master，确认工具和 Sources，面板看 `GET /kairos/api/overview`。测试主动工单需启用 `kairos-memory`、合适 Policy 和 admission。需要由非真人 Trigger 形成候选时核对 Memory 行的 `unlistedUnaddressed`，先用 `observe` 验候选再用 `auto` 验 Worker。

本机面板的「Kairos Status」可手动刷新并启停现有 Supervisor。独立监控器默认在 `http://127.0.0.1:3084/`，由 `Kairos-Supervisor-Status` 计划任务运行，进程异常退出后由计划任务重试。可用 `scripts\kairos.cmd status-ui` 打开，在 Kairos 停止期间也能启动它。`kairos.cmd status` 同时显示主服务和监控端口的健康状态。单个事件删除由 `src/event-delete-api.ts` 处理，事件和待执行服务在一次本地状态提交中移除。

独立监控器可用 `kairos.cmd status-start`、`status-stop`、`status-state` 单独操作。`status-state` 显示 URL、HTTP 健康状态、计划任务状态和监听 PID。DSH 工作台的带 token 启动链接可用 `kairos.cmd profile-url` 查看。

| 路径 | 用途 |
| --- | --- |
| `E:\Kairos\data` | Kairos 的 `state.json`、Inbox、`voice/esp32/`、`perceptions/`、`work/`、日志和运行状态。 |
| `E:\dsh-kairos-state` | 上游状态，含 `orchestrator.sqlite`。旧本机 profile 使用 Windows 兼容路径 `//?/E:/dsh-kairos-state`。 |
| `config/` | 本机 `configDir`，包括 `kairos-memory-rules.md`、`prompts/`、工具描述覆盖。生效 schema 仍由 TypeScript 注册。 |
| `%USERPROFILE%\.dsh\work\voice-front` | 本机可选 Duet 前台、adapter 和网关 checkout。`%USERPROFILE%\.dsh\dsh-duet\voice.json` 指向本机 `3080`。 |

飞书 bridge 用已登录的 `lark-cli` 订阅 `im.message.receive_v1`，核对会话白名单。出站经 `kairos-inbox` 调 `8788/send`，私聊用 `chat_id` 时核对是否已放行。微信当前由本地 `POST /message` 接入适配器，真实微信客户端集成仍待验证。模型密钥由 `KAIROS_VLM_API_KEY`、`KAIROS_ASR_API_KEY` 等运行环境提供。需要迁移或回滚时使用 [归档与回滚](docs/MEMORY-ARCHIVE.md)。

### ESP32 当前工作树

- 实战派 S3，ESP-IDF 5.4.5。`device_hw.c` 管 ES7210 / ES8311、PCA9557、LCD、摄像头和外设，`device_session.c` 管 WSS、媒体和打断。FT6336 与 QMI8658 共用 GPIO1/2 的新版 I²C。音量滑条在 `OFF / ONLINE` 可拖动，首次默认 75%，松手后通过内部 RAM 栈任务存 NVS。左上白色 KAIROS 与绿色底板一起倾斜，按横屏方向映射，放稳后回中。SPI Mode 3 和逐笔片选沿用，状态和滑条坐标固定。
- 上电默认关闭自主模式，GPIO0 短按切换。关闭时保持联网并响应 Kairos 发起的拍照、录音与播报，播报可被真人打断。重连使用新会话，旧媒体与旧播放不继续。
- MR 是默认单麦和一路模拟参考。`KAIROS_DUAL_MIC=ON` 为 MMR 对照，ESP-SR 2.0.1 使用 SR 处理两麦加一路参考，单独构建。默认 MR 语音门槛按连续 96 ms 有效人声计，保留约 250 ms 句首预录和约 600 ms 尾静音。按 UART `voiced`、RMS、估算 onset 与网关回执定位误打断。
- WSS 连接由设备发起，绑定热点 WSS 地址与固定证书，板端的 `main/kairos_secrets.h` 由本地创建并忽略。主机证书、私钥和设备 token 在 `<dataDir>/device-gateway/`。环回 HTTP 支持 `/health`、`/sense`、`/say`、`/camera/snapshot`、`/listen`。本机实刷端口为 COM8，串口日志用 115200 波特率。烧录前确认 USB 端口，串口捕获和烧录轮流使用。
- 网关默认 Windows SAPI，Qwen 可选 `qwen3-tts-flash-realtime`，接入点 `beijing`、`singapore`、`qianwen`，运行凭据 `KAIROS_TTS_API_KEY`。Qwen 请求 16 kHz 单声道 PCM，开播前失败可回退 SAPI，发送后的断流和人为打断结束本次播放。网关以 20 ms Opus 帧按单调时钟调度并预送一段帧，板端按实际采样数回执。 [固件构建与烧录](firmware/lckfb-szpi-idf-minimal/README.md) · [设备联调](docs/ESP32-DEMO.md)

### 变更入口和回归

| 行为 | 源码 | 回归 |
| --- | --- | --- |
| 排程、来源与日期 | `src/time.ts`、`src/source-time.ts`、`src/inbox.ts`、`src/duet.ts`、`src/esp32-voice.ts`、`src/availability.ts` | `tests/meeting-case.spec.ts`、`tests/inbox.spec.ts`、`tests/duet.spec.ts`、`tests/esp32-voice.spec.ts` |
| 事件、服务和回执 | `src/memory.ts`、`src/events.ts`、`src/units.ts`、`src/unit-service.ts`、`src/unit-watch.ts`、`src/tools.ts` | `tests/events.spec.ts`、`tests/units.spec.ts`、`tests/tool-prompts.spec.ts` |
| 到期、渠道、报告 | `src/source.ts`、`src/delivery.ts`、`src/audience.ts`、`src/reports.ts`、`src/workers.ts` | `tests/memory.spec.ts`、`tests/delivery-decision.spec.ts`、`tests/audience.spec.ts`、`tests/workers.spec.ts` |
| 设备、感知、合成 | `src/device-api.ts`、`src/sense-service.ts`、`src/perception.ts`、`scripts/esp32-device-gateway.mjs`、`scripts/qwen-realtime-tts.mjs`、固件 `main/` | `tests/esp32-device-gateway.spec.ts`、`tests/device-api.spec.ts`、`tests/sense.spec.ts`、`tests/perception.spec.ts` |

改工具时同时核对生效的提示文件、Zod schema、宿主回执格式和持久化。注册与释放走 `ctx.effect`，后台 watcher 用 AbortController 退场。修改 Source / 配置授权前查上游 `src/app/source-context.ts`、`src/sources/kind.ts`、`src/app/outbox.ts` 及 `docs/008-cookbook.md`。Channel `send` 需区分 `sent`、`gone` 和可重试失败。

## 4. 当前验收与下一步

- 最新 `pnpm check` 为 23 个文件、159 项通过。飞书实际发来的「五分钟后提醒我去喝水」按香港时间 09:55:01.507 → 10:00:01.507 排程并得到 `sent`。当时应用与重建在写入后报 `INVALID_TOOL_OUTPUT`，后续已修复、回归并重启。排查类似现象时按来源、Event、Unit、Fact、Outbox、实际终端的顺序对照。
- 12 月 2 日工位最终 MR 为 `OFF / ONLINE`、恢复 70%，滑条和重启恢复由用户验证，左上标牌横竖方向及回中由用户确认。最终固件同时完成 5 张 JPEG、5 秒 WAV、327,360 个播放采样，同次忽略了串口记录的 64 ms 短脉冲。提前一版的同一音频实现经真人打断、转写、Router 和同设备语音回复验证。Qwen `qianwen` 端点在 12 月 1 日用隔离网关真机验证，常驻仍使用 SAPI。
- 语音支路是完整话轮结束后用 `qwen3-asr-flash` 转写，再排队给 `deepseek-flash`，最后合成。实测停播到新回复首音估算约 9 秒（含用户说话）。优化前先分别测话轮结束、ASR、Router 工具调用、合成和设备首音，`play.started` 是板端回执，声学首音和停声需外置测量。
- 最新 MR / MMR 镜像分别在 `E:\Kairos\kairos-device-v2-build` 和 `E:\Kairos\kairos-device-mmr-build`。MMR 的三通道与 AEC 曾在旧音频版本验证，新版已构建，待用相同文案、音量、距离和噪声对照 MR，测误打断、漏打断、延迟和稳定性。300 ms P95 为目标。现场可先复测一条全新的 `sense` 提醒，串起飞书入站、Router、5 帧及 5 秒媒体、最终渠道和终端结果。
- 公司 Wi-Fi、公网接入、持续感知、在场触发、TF 卡、BLE 和外接传感器仍在后续范围。历史见 [阶段记录](STAGE-SUMMARY.md) 和 [后续工作](docs/FUTURE-WORK.md)。
