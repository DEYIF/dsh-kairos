# dsh-kairos

**把 DSH 变成一个会记事、会主动推进、也能感知现场的个人 Agent。**

Kairos 是 DeepSeek Harness 的一个 Host 插件：它不重新实现 agent runtime，而是把长期记忆、聊天入口、主动服务单元、定时/到期调度、Ticket/Worker 和通知渠道接到上游 `dsh-superagent` 已有能力上。上游 `src/` 不需要改一行，插件通过公开的 Source、Channel、Tool 和 Web API 扩展。

当前代码规模：**28 个 Host 源文件、4,487 行**，Client 面板 `client.js` 349 行，16 个测试文件/101 tests，构建产物约 154.2 kB。版本历史和逐版本证据放在 [STAGE-SUMMARY.md](STAGE-SUMMARY.md)，本文只描述**最新版本的实际结构和使用方式**。

## News

- **Sense 多模态窗口**：ESP32 的 `SENSE` 现在是一次 5 秒窗口，采 5 帧 + 1 段音频；bridge 并发取流，Kairos 生成 `PerceptionSession`，再由 VLM/ASR 生成可引用的 Observation。原始媒体只落 `dataDir`，不塞进 `state.json`。
- **Qwen provider**：VLM 走 `qwen3-vl-plus`，ASR 走 `qwen3-asr-flash`；ASR 使用 Qwen 的 `/chat/completions` + `input_audio`，同时保留 OpenAI `/audio/transcriptions` 适配。
- **可追溯证据**：EventFact、Fact、UnitService 都可以引用 `observationIds[]`；模型看到/听到的内容先成为 Observation，是否变成记忆仍由 Router 决定。

---

## 目录

- [News](#news)
- [它是什么](#它是什么)
- [当前状态](#当前状态)
- [架构](#架构)
- [记忆模型](#记忆模型)
- [主要能力](#主要能力)
- [快速开始](#快速开始)
- [配置](#配置)
- [ESP32 设备](#esp32-设备)
- [工具参考](#工具参考)
- [运行与运维](#运行与运维)
- [开发与测试](#开发与测试)
- [边界与后续](#边界与后续)

---

## 它是什么

Kairos 处理的不是“再做一个聊天窗口”，而是这样一类问题：

> 用户在聊天里说“下周三下午三点评审，我还没准备材料”。
> 系统需要记住这个事件、在合适的时间提醒、准备交付物、把结果送回原会话；
> 如果用户后来说“改到四点了”或“不开了”，已经安排的所有服务都要一起调整或取消。

为此，Kairos 在 DSH 之上提供四层能力：

1. **记忆**：事件（Event）、事实（Fact）、证据（Observation）和主动服务单元（ProactiveUnit）。
2. **主动服务**：一个事件可以派生提醒、材料准备、清单等多个子服务，每个子服务是一条可调度的 Fact。
3. **执行**：到期服务进入上游 Policy/Eval/Ticket/Worker，完成后带附件回投。
4. **感知**：ESP32 的 SENSE、摄像头 observe、麦克风 listen 可以显式唤起 Router；原始媒体留在 data，模型描述作为 Observation 证据，不直接变成记忆。

它不是常开麦克风/摄像头的监控器；感知必须被显式触发，是否写进记忆由 Router 决定。

---

## 当前状态

| 领域 | 状态 |
|---|---|
| 事件记忆与关联修改 | ✅ Event + facts/cues/links；更新会递增 revision |
| 主动服务单元 | ✅ 一个事件多个子服务；事件变化后 unit stale，Router 全量重建 |
| 多 Channel | ✅ 飞书 + ESP32 语音 + 文件 Outbox；按 importance/targets 选择 |
| 聊天入口 | ✅ 飞书真实群；微信是契约适配层 |
| Ticket/Worker | ✅ 上游链路；Worker 完成回投文字和附件 |
| 设备输出 | ✅ ESP32 音箱 TTS、LVGL 屏幕、SENSE/音量按钮；按钮有状态和音量条反馈 |
| 设备输入 | ✅ SENSE 5 秒窗口（5 帧 + 音频）、单张 snapshot、8 秒 listen；都需要显式触发 |
| 多模态理解 | ✅ Qwen VLM/ASR 或 OpenAI-compatible provider；生成带 sessionId 的 Observation，空内容不编造 |
| 真实摄像头画面 | ⚠️ 当前板子 GC0308 仍输出单色黑图；`test_pattern` 彩条正常，管线本身通过 |
| 触摸/物理按钮 | ⚠️ 显示和触摸坐标已验证；最新按钮映射已刷入，等待人工确认 SENSE/VOL |
| 持续感知/唤醒词 | ❌ 不在当前范围；当前是显式 SENSE/observe/listen |

> 现状诚实说明：多模态代码路径、provider 适配和证据链已经可测试；真实摄像头黑图和触摸验收受硬件状态影响，不能因为 `test_pattern` 通过就宣称真实拍摄已恢复。

---

## 架构

```text
┌──────────────────────────── 入站 ────────────────────────────┐
│ 飞书 bridge / 微信适配器                                      │
│   └─ 写入 <dataDir>/kairos-inbox/<source>/*.json              │
│        └─ kairos-inbox Source（去重、批次）                    │
│             └─ Sessions.prompt(masterId, ..., 'queue')        │
│                  └──────────────► Router（master）            │
└───────────────────────────────────────────────────────────────┘
                                      │
                                      │ 只通过工具写记忆
                                      ▼
        ┌──────────────────────────────────────────────────────┐
        │ EventStore / FactStore / UnitStore / ObservationStore│
        │  <dataDir>/state.json（原子 JSON 键值库）             │
        └──────────────────────────────────────────────────────┘
                                      │
              ┌───────────────────────┼────────────────────────┐
              ▼                       ▼                        ▼
      kairos-memory Source     kairos-agenda Source      kairos-unit watch
      到期 Fact → notify       长期 stored Fact → Router   stale Unit → Router
      或 Policy/Eval/Ticket
              │
              ▼
        Ticket → Worker → 任务目录/附件
              │
              ▼
        Channel：飞书 / ESP32 / 文件 Outbox

┌──────────────────────────── 设备侧 ──────────────────────────┐
│ ESP32 LVGL SENSE ──► bridge UI listener                        │
│   └─ POST /kairos/api/esp32/event ──► Router                  │
│                                                               │
│ Router 调用 kairos_device_sense / observe / listen           │
│   ├─ SENSE  → bridge /sense → 5 帧 + 音频                       │
│   │          → <dataDir>/perceptions/<sessionId>/               │
│   ├─ observe→ <dataDir>/observations/*.jpg                      │
│   ├─ listen → <dataDir>/voice/*.wav                             │
│   └─ VLM 多帧 + ASR → Observation（带 sessionId）               │
│        └─ Router 写 Event/Fact，并用 observationIds 引用证据     │
└───────────────────────────────────────────────────────────────┘
```

### 三个部署边界

| 边界 | 内容 | 是否进 Git |
|---|---|---|
| 代码 | `src/`、`client.js`、`firmware/`、`scripts/`、`tests/` | ✅ |
| 配置 | `config/prompts/`、`config/prompts/tools/`、记忆规则 | ✅ |
| 运行数据 | `state.json`、work、tts、voice、observations、inbox/outbox、logs、run | ❌ |

`dataDir` 和 `configDir` 默认使用系统用户目录，也可以在 DSH 插件设置里显式指定：

- Windows data：`%LOCALAPPDATA%\Kairos\data`
- Windows config：`%APPDATA%\Kairos\config`
- macOS / Linux：对应的 Application Support / XDG 目录
- 本地调试可用 `KAIROS_DATA_DIR`、`KAIROS_CONFIG_DIR` 覆盖

首次运行自动创建目录并写入空的 `state.json`。旧部署的数据可以一次性迁移，但**运行中的 `stateDir` 锁、`orchestrator.sqlite` 和 `worker-bin` 属于 DSH host**，Kairos 不会删除或替换。

---

## 记忆模型

### Event：事情本身

事件是记忆节点：`eventKey`、标题、时间、参与人、facts、cues、links 和 `revision`。同一会议的多条消息会合并到同一个 Event；事件更新会让关联的主动单元进入 `stale`，先暂停旧服务，等待 Router 重新评估。

### Fact：可以调度的动作或长期知识

Fact 有 `kind`、`subject`、`text`、`dueAt`、`delivery`、`status`、`channels[]`、`importance`、`speech`、`observationIds[]` 等字段。

- `stored`：只记着，不进入到期调度。
- `waiting/due/done/cancelled`：进入 memory Source 的到期处理。
- `delivery='notify'`：直接提醒，不创建 Ticket。
- `delivery='ticket'`：走上游 Policy/Eval/Ticket/Worker，适合材料、清单、文档等交付物。

### ProactiveUnit：一组要一起变化的服务

```text
Event
  └─ ProactiveUnit (status / revision / serviceKeys)
       ├─ ServiceAction: reminder  → Fact
       ├─ ServiceAction: outline   → Fact
       └─ ServiceAction: materials → Fact
```

事件变化后，Unit 先变 `stale`，`watchUnits` 直接向 Router 发 review prompt。Router 用 `kairos_unit_rebuild` 提交完整 services；代码按 `serviceKey` 匹配旧 Fact：

- 同 key：更新；
- 新 key：创建；
- 未提交的未完成服务：取消；
- 已完成的交付物：保留为历史。

Unit 不是第二套调度器；到期仍由 `watchMemory` 按 Fact 执行。

### Observation：模型看到/听到的证据

Observation 是**文本化的观察**，不是原始媒体，也不是已确认事实。一次 SENSE 会产生一个 `PerceptionSession`，图像和音频分别成为该 session 下的 Observation：

```text
5 秒 Sense 窗口（5 帧 + 1 段音频）
  → data/perceptions/<sessionId>/frame-*.jpg + audio.wav
  → VLM 多帧联合理解 / ASR
  → Observation(sessionId, summary, transcript, confidence, frames, audio)
  → Router 判断是否写 Fact/EventFact
  → observationIds[] 指向证据
```

约束：

- 原始图片/音频只存 `dataDir`，不塞进 `state.json`；5 帧在同一个 VLM 请求中批量理解，不做流式。
- Session 状态为 `ok`、`partial`、`no_content` 或 `failed`；黑图、静音音频会记录 session 状态，但不会生成伪造观察。
- 没有配置 provider、或 provider 返回空结果时，只保存原始文件并如实返回 `unconfigured`/空 transcript，不会假装理解。
- Router 仍是唯一记忆写入者，Observation 本身不会自动变成 Fact；prompt 和工具输出都要求只引用 summary/transcript 中真实出现的内容。
- 当前只在显式 SENSE、observe、listen 或 Router 明确需要时采集，不做常开摄像头/麦克风。

### 事件关联与证据

`EventFact` 和 `Fact` 都可以带 `observationIds`；`Fact.evidence` 仍保存用户原话或消息引用。这使“为什么记这条”可追溯，而不是让模型凭一段黑图自由发挥。

---

## 主要能力

### 主动服务

- 说“要开会”后，Router 可以创建 Event，并建立提醒 + 大纲两个 service。
- 用户说“我还没写大纲”时，Router 可以把隐藏需求变成 `outline` 服务，而不是只回一句“知道了”。
- 事件改期/取消时，unit stale → review → rebuild/cancel，旧提醒不会先响。
- 低优先级的“水喝完了”可以只做 stored Fact，由 agenda tick 再决定是否安排任务。
- 高优先级纯提醒可以用 `importance=high/critical` 加 ESP32 语音；normal/low 默认只走消息。

### 多通道

`Fact.channels[]` 支持逐渠道 fanout，每个渠道有独立幂等 key 和消息 id：

- 飞书：文字、文件、结果回原群；
- ESP32：短语音（`speech`）+ 屏幕短文本；
- 文件 Outbox：没有会话渠道时的兜底。

显式指定 channels/targets 优先；否则按 importance 策略展开。带附件的交付物不会自动加语音，避免只播一句摘要而丢文件。

### 设备按钮与按需感知

ESP32 屏幕上有三个 LVGL 按钮，另有 GPIO0 用户键：

- `VOL-` / `VOL+`：调音量，屏幕上有百分比和音量条反馈；
- `SENSE`：发布 `ui_action=sense`，bridge 转成 `POST /kairos/api/esp32/event`，Kairos 强制开启一次 5 秒 Sense 窗口；
- GPIO0：与 `SENSE` 复用同一套 `Sensing...` 状态和采集脚本。

Router 可以调用：

- `kairos_device_sense`：采 5 帧 + 1 段音频，写 PerceptionSession；有 provider 时生成图像/音频 Observation；
- `kairos_device_observe`：抓一张快照；配置 VLM 时生成 Observation；
- `kairos_device_listen`：录约 8 秒 WAV；配置 ASR 时生成 transcript；
- `kairos_observation_list/get`：核对已有证据。

设备只在被调用时工作，不做持续流、唤醒词或后台监听。

### 只读面板

左侧栏 `Kairos` 页面展示事实、状态计数、agenda 和关联 Ticket。Host 侧只注册同源只读 `GET /kairos/api/overview`，没有写操作。

![Kairos 面板](docs/panel.png)

---

## 快速开始

前置：

- DSH 已安装，当前 profile 为 `kairos`；
- 上游 `dsh-superagent` 可用；
- Node 22+、pnpm；
- 如果要跑 ESP32，另装 ESPHome 和对应串口驱动。

```powershell
cd <repo>
pnpm install
pnpm check

# 装入 profile（路径按本机调整）
& '<DSH_HOME>\runtime\cli\bin\dsh.cmd' plugin --profile kairos add <repo>
```

启动：

```powershell
# 前台启动（调试）
& '<DSH_HOME>\runtime\cli\bin\dsh.cmd' --profile kairos --no-open

# 或使用无触发器的计划任务
.\scripts\kairos.cmd install
.\scripts\kairos.cmd start
.\scripts\kairos.cmd status
```

打开 Web UI 后，在 Kairos 面板/插件设置中确认 `dataDir`、`configDir` 和 ESP32 bridge 地址。首次启动会自动建数据目录。

---

## 配置

### 插件设置

`Config` 暴露以下字段：

| 字段 | 默认 | 说明 |
|---|---|---|
| `dataDir` | 系统用户数据目录 | `state.json`、work、tts、voice、observations、logs |
| `configDir` | 系统用户配置目录 | prompts、工具说明、记忆规则 |
| `voiceMaxChars` | 60 | ESP32 只播短摘要的最大长度 |
| `vlmUrl` | 空 | OpenAI-compatible chat completions 地址，或 `/v1` 基址 |
| `vlmModel` | 空 | 视觉模型名；留空不启用图像理解 |
| `asrUrl` | 空 | OpenAI-compatible transcriptions 地址，或 Qwen chat-completions 的 `/v1` 基址 |
| `asrModel` | 空 | 音频转写模型名；`qwen3-asr-*` 自动走 chat/completions；留空不启用语音转写 |

API key 不写进 `config/`，通过环境变量提供：

```powershell
$env:KAIROS_VLM_API_KEY = '...'
$env:KAIROS_ASR_API_KEY = '...'
```

Qwen 一套配置示例（同一把 key 也可以分别提供）：

```yaml
vlmUrl: 'https://maas.qianwenaiapi.com/compatible-mode/v1'
vlmModel: 'qwen3-vl-plus'
asrUrl: 'https://maas.qianwenaiapi.com/compatible-mode/v1'
asrModel: 'qwen3-asr-flash'
```

VLM 走 `/chat/completions`；ASR 对 `qwen3-asr-*` 也走 `/chat/completions` 的 `input_audio`，其他 ASR 模型仍走 `/audio/transcriptions`。模型只负责把图片/音频变成文本；写不写记忆由 Router 决定。

### Prompt 文件

`<configDir>/prompts/` 下：

- `inbox.md`：聊天整理策略；
- `agenda.md`：长期事实审视；
- `ticket.md`：Worker 任务指令；
- `tools/`：每个工具的 description 和可选参数说明覆盖。

文件缺失时回退内置模板。参数 schema 仍由代码 Zod 定义，`tools/*.json` 只能改已有参数的说明，不能新增权限或工具。

---

## ESP32 设备

固件与接线说明见 [firmware/lckfb-szpi-esp32s3/README.md](firmware/lckfb-szpi-esp32s3/README.md)。

### 组件

- 开发板：立创实战派 ESP32-S3（16 MB flash / 8 MB PSRAM）
- 屏幕：ST7789 320×240
- 音频：ES8311 DAC / ES7210 ADC / NS4150B 功放
- 触摸：FT5x06（地址 0x38）
- 摄像头：GC0308（RGB565 + JPEG）

### 编译/刷机

```powershell
$python = '<venv>\Scripts\python.exe'
& $python -m esphome config firmware/lckfb-szpi-esp32s3/kairos-szpi.yaml
& $python -m esphome run firmware/lckfb-szpi-esp32s3/kairos-szpi.yaml --device COMx
```

首次使用前复制 `secrets.yaml.example` 为 `secrets.yaml`，填入 WiFi、API encryption key；不要提交真实 secrets。

### Bridge

```powershell
.\scripts\esp32-bridge.cmd
# 或
& $python scripts/esp32-bridge.py --dry-run --port 8791
```

bridge 提供：

- `GET /health`：设备、UI、camera、voice 状态；
- `POST /say`：TTS + 屏幕短文本；
- `POST /display`：只更新屏幕；
- `POST /camera/snapshot`：保存快照并返回 `likelyBlank`；
- `POST /listen`：录约 8 秒 WAV；
- `POST /sense`：并发采 5 帧 + 5 秒音频，返回 `sessionId`、`frames`、`audio`、`status`。

bridge 的 UI listener 发现 `ui_action=sense` 后，调用 Kairos 的
`POST /kairos/api/esp32/event`；Kairos 再强制调用 `kairos_device_sense`，不是转成普通聊天。
这个 API 由 Kairos 提供，不是 bridge 自己。`/sense` 创建的 session 默认写入
`<dataDir>/perceptions/<sessionId>/`，不会自动播放任何音频。

### 已知硬件问题

- 真实 GC0308 在当前板子上仍输出约 1.8 KB 单色黑图；`test_pattern` 彩条正常，说明采集/JPEG/HTTP 管线正常，需检查镜头保护膜、FPC/排线、供电和传感器初始化。
- FT5x06 触摸坐标已通过 `last_touch` 文本传感器暴露到 `/health.touch`，但尚未在真机上确认按下事件。
- 麦克风可录 WAV；转写依赖 ASR provider，默认不转写。

---

## 工具参考

Router 只通过以下工具写记忆/调用设备。完整说明在 `<configDir>/prompts/tools/`。

| 工具 | 用途 |
|---|---|
| `kairos_fact_record` | 记录长期事实/提醒/任务；支持 channels、importance、speech、observationIds |
| `kairos_fact_update` | 更正已有事实、时间、状态、渠道、证据 |
| `kairos_fact_cancel` | 取消不再需要的提醒 |
| `kairos_fact_list` | 查看已有事实 |
| `kairos_event_upsert` | 创建/合并事件；更新会让关联 Unit stale |
| `kairos_event_list` | 检索事件，展开一跳 link |
| `kairos_unit_rebuild` | 用完整 services 列表重建主动服务单元 |
| `kairos_unit_cancel` | 取消整个主动服务单元 |
| `kairos_device_say` | ESP32 播报 + 屏幕短文本；不写记忆 |
| `kairos_device_sense` | 5 秒窗口采 5 帧 + 音频，生成 PerceptionSession/Observation |
| `kairos_device_observe` | 抓取单张快照；有 VLM 时生成 Observation |
| `kairos_device_listen` | 录 8 秒音频；有 ASR 时生成 transcript |
| `kairos_observation_list` | 列出最近 Observation |
| `kairos_observation_get` | 读取单条 Observation |

`safe` 边界：转账/支付、删除/移除成员等操作在工具层和 emit 层会被降级为提醒或拒绝，不会进入自动 Ticket 执行。

---

## 运行与运维

### 常驻

`scripts/kairos.cmd` 管理一个无触发器的 `Kairos-Supervisor` 计划任务：

```powershell
.\scripts\kairos.cmd install   # 注册但不自启
.\scripts\kairos.cmd start
.\scripts\kairos.cmd status
.\scripts\kairos.cmd logs
.\scripts\kairos.cmd stop
```

Supervisor 负责 3083 server、Feishu bridge 和 ESP32 bridge；它不会自动开机启动，也不会在 DSH 退出后拉起第二个实例。

### 数据与锁

- `data/state.json` 是原子写的 JSON 状态库，损坏时保留 `.corrupt-*` 备份。
- `data/work/` 是 Ticket 任务目录；`data/outbox/` 是无会话渠道的兜底输出；`data/observations/`、`data/voice/`、`data/perceptions/` 是原始媒体和一次 Sense 的帧/音频。
- `E:\dsh-kairos-state.lock` 这类 `<stateDir>.lock` 是 proper-lockfile 的**目录锁**：目录存在即锁；正常停止会删除，进程被强杀/崩溃会留下空目录。不要在服务运行时手动删除。

### 迁移

旧部署的 prompts/work/tts 会一次性复制到新的 `configDir`/`dataDir`；`migrateLegacyState` 只迁移已知的 `kairos-memory:`、`kairos-inbox:`、`kairos-worker:`、`kairos-agenda:` 前缀。源目录不会自动清空，确认后再归档。

---

## 开发与测试

```powershell
pnpm typecheck
pnpm test
pnpm build        # lib/index.js
```

测试是 hermetic 的：VLM/ASR 用 fake fetch，ESP32 用 fake bridge，记忆使用内存 state；不依赖真实设备或网络。设备侧只做编译和人工 live 验收。

关键目录：

```text
src/
  data.ts            dataDir/configDir、JsonState、迁移
  facts.ts           FactStore
  events.ts          EventStore
  units.ts           UnitStore
  unit-service.ts    rebuild/cancel
  observations.ts    ObservationStore
  perception-sessions.ts  PerceptionSessionStore
  perception.ts      VLM/ASR 适配层（含多图）
  sense-service.ts   5 秒 Sense 编排
  source.ts          memory due / notify fanout
  inbox.ts           聊天整理上下文
  unit-watch.ts      stale Unit review
  device-api.ts      ESP32 SENSE → Router
  esp32-kind.ts      say / snapshot / listen HTTP 契约
  tools.ts           Router tools
config/
  prompts/           可编辑策略
  prompts/tools/     工具说明
firmware/
  lckfb-szpi-esp32s3/
scripts/
  kairos.*           supervisor
  feishu-bridge.mjs
  esp32-bridge.py
```

---

## 边界与后续

当前明确不做：

- 常开摄像头/麦克风、唤醒词、连续视频流；
- 让 VLM/ASR 直接写 Fact；
- 个人微信官方 API；
- 完整图数据库/embedding 检索；
- 自动开机自启、跨机器高可用。

下一步优先级：

1. 解决真实 GC0308 黑图（镜头/FPC/供电）并在真机确认触摸和物理 SENSE；
2. 为 Sense/PerceptionSession 增加更明确的 live 验收样例和 provider 失败告警；
3. 增加 Observation 的保留/清理策略和敏感数据删除入口；
4. 记录关联检索从“关键词 + 一跳”升级到预算化多跳；
5. 继续完善跨 Thread 议程、冷却时间和故障恢复。

---

**相关文档**：[STAGE-SUMMARY.md](STAGE-SUMMARY.md)（阶段性版本与证据）、[HANDOFF.md](HANDOFF.md)（本机部署与运维细节）、[firmware 说明](firmware/lckfb-szpi-esp32s3/README.md)。
