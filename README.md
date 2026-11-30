# Kairos

**把 DSH 变成会记事、会主动推进、也能在需要时感知现场的个人 Agent。**

Kairos 是 DeepSeek Harness 的 Host 插件。它不重写 agent runtime，而是在
`dsh-superagent` 之上增加长期记忆、主动服务、到期决策、Ticket/Worker 和通知
Channel。当前版本的重点不是“做一个聊天窗口”，而是回答：

> 用户在聊天里说“下周三下午三点评审，我还没准备材料”。
> 系统记住这件事，在合适的时间提醒、准备交付物，并按 `audience` 把结果送回
> 原会话或 owner 私聊；如果用户改期或取消，相关服务要一起调整。

## News

- **2026-11-30 · ESP32 bridge 纳入 Kairos 启停**：`8790` bridge 不再依赖手工常驻，
  `kairos.cmd start/stop/status/logs` 与 supervisor 会一起管理它；设备 IP 在
  `scripts/kairos.config.json` 配置。这样 Sense 失败不会再被误判成模型失败，
  bridge 掉线也能自动重启。
- **2026-11-30 · 交付位置由 Router 决定**：新增 `audience`（owner_private / origin_thread /
  owner_approved_group）；交付件默认私聊 owner，普通回复回原会话，群任务不自动把交付件发回群；
  没有私聊绑定则 fail closed。飞书 bridge 支持按 `ou_` open_id 私聊。
- **2026-11-30 · 统一记忆模型**：所有长期记忆以 Event 为根，Event 必须有且只有一个
  Unit，Fact 只能由 Unit 的 services 生成；`kairos_memory_apply` 是 Router 唯一记忆
  写入口，旧裸 Fact 会在启动时自动迁移到合成 Event/Unit。
- **2026-11-30 · 事件关联与硬日程感知**：Unit 子服务可以声明 `interruptionPolicy`，
  会议/考试等硬日程的纯提醒默认先让 Router 做一次环境感知；新消息可以显式把已有
  Fact 关联到 Event/Unit（`kairos_fact_link_event`），避免同一件事并行生成两个 Worker。
  交付物默认只建一个主报告，汇报提纲作为报告章节，不再额外建第二个 Ticket。
- **2026-11-30 · 面板展示忙碌时段**：Kairos 面板新增“忙碌时段”区，显示当前是否
  忙碌、正在/即将生效的区间，以及下一个可用时间；数据仍以 Router 的
  `kairos_availability_*` 工具为准。
- **2026-11-30 · 会议调研报告主动服务**：全局忙碌区间、只读工作区检索、报告版本与
  `plan` 投递关口接通；16:10（busy 结束 + 10 分钟）由 Router 决定提醒、建 Worker
  或跳过，报告作为飞书附件默认私聊 owner。
- **2026-11-30 · duet 全双工语音前台**：duet 的转写先写成 Observation，再唤醒 Router；
  Router 用 `kairos_duet_say` 从同一语音前台回复，不把语音回复混进文字 Channel。
- **2026-11-28 · Sense 多模态窗口**：ESP32 的一次 Sense 是 5 秒窗口，采集 5 帧图像和 1 段
  音频；原始文件落在 dataDir，Qwen VLM/ASR 生成带 `sessionId` 的 Observation。
- **2026-11-28 · 设备到提醒的闭环**：`Fact.interruptionPolicy = sense` 的提醒到期后不直接
  播放，而是先让 Router 调用 `kairos_device_sense`，再由 Router 用
  `kairos_fact_deliver` 选择语音或文字。摄像头遮挡时默认语音。
- **2026-11-28 · 最小 ESP-IDF 固件**：`firmware/lckfb-szpi-idf-minimal` 只保留摄像头、
  麦克风、扬声器，共用一条新 I2C 总线；不再依赖完整官方 LVGL 工程。

## 当前状态

| 领域 | 状态 |
|---|---|
| 事件记忆 | Event 是唯一根；每个 Event 有且只有一个 Unit，Unit 的 services 生成 Fact |
| 主动服务单元 | Unit 可为空服务；事件变化后 Unit stale，Router 通过 `kairos_memory_apply` 全量重建 |
| 提醒投递 | `direct` 立即发送；`sense`/`plan` 到期先交给 Router 决策，敏感/动态场景不直接播报 |
| 交付位置 | Router 选 audience；ticket/报告默认私聊 owner，普通回复回原会话，群发送需明确批准 |
| Principal | 单用户绑定 `feishuUserId`（ou_）；无绑定则私聊 fail closed |
| 忙碌与延后 | 全局忙碌区间在面板可见；忙碌期间暂停投递，计划事实按忙碌结束 + 10 分钟校准 |
| 工作区与报告 | 只读工作区检索、报告版本链、飞书附件投递 |
| 多 Channel | 飞书、ESP32 语音、duet 语音、文件 Outbox；按 importance/targets 选择 |
| 语音前台 | duet 浏览器/桌面：语音转写 → Observation；Router 用 `kairos_duet_say` 回复 |
| Ticket/Worker | 上游 Policy/Eval/Ticket/Worker；完成结果默认私聊 owner，带附件 |
| 多模态理解 | Qwen VLM/ASR 或 OpenAI-compatible provider；空内容不伪造 Observation |
| 设备固件 | 最小 IDF 固件：真实摄像头、录音、5 秒 Sense、TTS 播放 |
| 设备连接 | `8790` bridge 由 Kairos supervisor 启停/监控；`status` 显示 ready/unavailable |
| 记忆接口 | Router 只调 `kairos_memory_apply`；`MemoryGateway` 原子写 Event/Unit/Fact |
| 屏幕/触控 | 最小固件不含屏幕/触控；官方 BSP 仍在未来工作里 |
| 持续感知 | 不支持；Sense/observe/listen 都必须显式触发 |

### 诚实边界

- 最小固件没有屏幕、触摸、LVGL 或物理按钮，不能拿它演示屏幕 UI。
- Sense 是显式窗口，不是“一直开着的摄像头”；也没有唤醒词。
- 麦克风只负责录音，ASR 在 Host 侧完成；安静环境下转写可能为空，这是合法结果。
- 摄像头已经由最小固件输出真实 RGB565 画面；旧 ESPHome 路线的黑图问题不再代表当前固件。
- `data/` 只应保存运行状态和原始 media；可编辑 prompt 在 `configDir`。

## 架构

![Kairos 系统架构：入口、Router、MemoryGateway、Event → Unit → Fact 与投递出口](docs/architecture-cover.svg)

> 这张图可单独作为汇报封面。SVG 无损版：[architecture-cover.svg](docs/architecture-cover.svg)；
> 16:9 PNG 版：[architecture-cover.png](docs/architecture-cover.png)。

### 文字架构图

```text
入口
  飞书 文字/文件            duet 全双工语音            ESP32 Sense/设备
        │                         │                         │
        ▼                         ▼                         ▼
  kairos-inbox             duet adapter             device API / bridge
        └─────────────────────────┼─────────────────────────┘
                                  ▼
                      Router · master session
             理解 / 规划 / 工具编排 / 到期决策；不直接写 state
                                  │
        ┌─────────────────────────┼─────────────────────────┐
        │                         │                         │
        ▼                         ▼                         ▼
 kairos_memory_apply     kairos_device_sense      kairos_work_request
        │                         │                         │
        ▼                         ▼                         ▼
 MemoryGateway           ObservationStore          Ticket / Worker
 唯一记忆写入口           证据，不生成 Fact                  │
        │                  只被 observationIds 引用          ▼
        ▼                                                ReportStore
 Event 1 ─ 1 Unit ─ 1..N Fact                             reportId + versions[]
        │                         │                         │
        └─────────────┬───────────┘                         │
                      ▼                                     │
              watchMemory（读 Fact.dueAt）                   │
                ├─ direct ───────────────────────────────────┤
                ├─ sense/plan ──▶ Router ──▶ 工具 ───────────┤
                │                                           ▼
                └──────────────────────────────▶ Delivery（audience → channel）
                                                    ├─ 飞书 owner / 原会话 / 批准群
                                                    ├─ duet 语音前台
                                                    ├─ ESP32 TTS
                                                    └─ 文件 / 报告 / Outbox
```

读图要点：**入口只负责把信息交给 Router；Router 只通过 `kairos_memory_apply`
写记忆；`watchMemory` 只负责到期调度；`Delivery` 只负责按 `audience` 选出口。**
`ObservationStore` 和 `ReportStore` 都是辅助状态，不是记忆根。

### 一眼看懂

| 层 | 组件 | 职责 |
|---|---|---|
| 入口层 | 飞书 Source、duet adapter、ESP32 bridge/device API | 接住文字、语音、图像和设备事件；显式触发才采集 |
| 编排层 | Router（master session） | 理解、规划、调用工具、做到期决策；不直接改 `state.json` |
| 记忆层 | `MemoryGateway`、EventStore、UnitStore、FactStore、ObservationStore | 把“一件事”组织成 Event → Unit → Fact；Observation 只作证据 |
| 行动层 | `watchMemory`、Ticket/Worker、ReportStore、Delivery | 到期、建单、报告版本、按 audience 选 Channel |
| 支撑层 | `JsonState`、Availability、Principal、duet gateway、archive | 持久化、忙碌顺延、owner 私聊、语音网关、可回滚快照 |

### 记忆模型对接接口

Router 不直接写 Event、Unit 或 Fact。所有记忆变化都先经过
`MemoryGateway`，由它做同一个事务内的校验和写入：

| 入口 | 底层操作 | 语义 |
|---|---|---|
| `kairos_memory_apply(event, services[])` | `MemoryGateway.apply()` | 正常写路径：upsert Event，services 可为空；有 services 时按 `serviceKey` 全量重建 Unit 下的 Fact |
| `kairos_event_upsert(event)` | `MemoryGateway.upsertEvent()` | 只写事件时自动确保 Event 有且只有一个 Unit；已有 Unit 先标 stale |
| `kairos_fact_link_event(factId, eventId)` | `MemoryGateway.linkFact()` | 迁移/修复旧 Fact，把已有动作收编到 Event/Unit，不重复建 Ticket |
| 启动时自动执行 | `migrateMemoryInvariants()` | 幂等补齐空 Unit；给旧裸 Fact 生成 `task:<factId>` 合成 Event/Unit |

```text
Router
  │  kairos_memory_apply / event_upsert
  ▼
MemoryGateway（唯一写入口，原子校验）
  ├─ Event  1 ── 1  ProactiveUnit（可为空 services）
  │                         └─ 1 ── N  Fact（唯一可调度、可投递、可建 Ticket 的动作）
  └─ Observation 只读证据：Sense / duet 先写 Observation，Router 在 Fact 上引用 observationIds
```

强不变量：

1. **Event 是唯一记忆根**，每个 Event 必须有且只有一个 Unit。
2. **Fact 必须属于 Unit**；正常路径只从 `MemoryGateway.apply` 的 services 生成。
3. **Observation 不是记忆根**，只能作为 `observationIds` 证据；不能凭它直接生成 Fact。
4. **到期只有一个调度器**：`watchMemory` 读 `Fact.dueAt`；`direct` 直接投递，
   `sense`/`plan` 先让 Router 决策，不新增第二套 timer。
5. **交付位置由 audience 决定**，Channel 只记录消息从哪里来；ticket/报告默认
   `owner_private`，无 owner 绑定时 fail closed。

### 行动闭环

```text
watchMemory（dueAt / busy 顺延）
  ├─ direct  ──────────────▶ Delivery（audience → channel）
  ├─ sense   ──▶ Router ──▶ kairos_device_sense → Observation → kairos_fact_deliver
  └─ plan    ──▶ Router ──▶ workspace / report / kairos_work_request → Ticket/Worker
                                      ▼
                                  ReportStore（reportId + versions[]）
                                      ▼
                                  Delivery（staging 后发文件）
```


### duet 语音前台（可选）

duet 是浏览器/桌面上的全双工语音入口，不属于 Kairos bundle；它只负责“耳朵和嘴”，
不替代 Kairos 的记忆、Router 和调度。

- **运行前提**：duet 页面连接本地 voice-gateway（`127.0.0.1:3080`）。默认由
  `kairos.cmd start` 一并拉起，配置项是 `voiceGatewayEnabled` / `voiceGatewayDir` /
  `voiceGatewayPort`；`kairos.cmd status` 会显示 gateway 是否 ready。
  若被显式关闭或进程异常退出，duet 会显示“语音服务不可用”；Kairos 的文字链路不受影响。

- **入口路径**：`dsh-duet` 的麦克风/ASR → `dsh-duet-agent-adapter` 的 `duetAgent`
  → adapter 的 `source.receive` → Kairos 的 `kairosVoice.accept`。
- **先证据、后记忆**：`accept` 先把这句话写成 Observation（`dataDir/voice/` 下保存
  转写文本，summary/transcript 入 ObservationStore），再用 `Sessions.prompt` 唤醒
  Router；不会直接凭一句转写写 Fact。
- **出口路径**：Router 调 `kairos_duet_say` → `duet` Channel → duet 前台朗读；
  Fact 的 `channels` 里如果包含 `source: duet`，到期提醒也走同一条语音通道。
- **`reply_to` 的边界**：duet 里对工单追问的回答走 adapter 的任务通道，不重复登记为
  一条新的闲聊 Observation；普通直接说话才会进入 `kairosVoice.accept`。
- **可选性**：没有安装 adapter 时，飞书、ESP32、文件 Outbox 都不受影响；
  `kairos_duet_say` 会明确返回“duet 播报通道未就绪”，不会伪造语音回复。

duet 只作为 profile 的 `insert` 插件，不放进 `dsh.profile.bundles`；adapter 通过
`ctx.provide('duetAgent')` 提供前台服务，Kairos 通过 `ctx.provide('kairosVoice')`
提供语音入口。两者都只做桥接，不新建第二套 Runtime。

### 目录边界

| 目录 | 内容 | 是否进 Git |
|---|---|---|
| `src/` | Host 插件、记忆、调度、Channel、工具 | 是 |
| `client.js` | DSH 只读面板 | 是 |
| `config/` | 可编辑 prompt、规则、工具说明 | 是 |
| `firmware/` | ESP32 固件源码和说明 | 是 |
| `scripts/` | 宿主启动、飞书 bridge、ESP32 bridge | 是 |
| `tests/` | Node 单元/集成测试 | 是 |
| `dataDir` | `state.json`、work、tts、voice、observations、logs、run | 否 |
| `configDir` | 运行时可编辑配置副本；默认用仓库的 `config/` | 运行数据 |

`dataDir` 和 `configDir` 都可以在 DSH 插件设置里指定。默认位置：

- Windows data：`%LOCALAPPDATA%\Kairos\data`
- Windows config：`%APPDATA%\Kairos\config`
- macOS：`~/Library/Application Support/Kairos/{data,config}`
- Linux：`$XDG_DATA_HOME/kairos` 和 `$XDG_CONFIG_HOME/kairos`

当前开发机使用 `E:\Kairos\data` 和仓库内的 `E:\dsh-kairos\config`。

## 记忆模型

```text
Event（唯一记忆根）
 ├── eventKey / title / time / participants / context
 ├── EventFact[]（事件内事实，可带 observationIds）
 ├── cues[]（时间/条件线索）
 ├── links[]（向前关联事件）
 └── revision

ProactiveUnit（与 Event 一对一，允许空 services）
 ├── status: active | stale | cancelled
 ├── importance
 ├── revision
 └── services[]（serviceKey 稳定）
      └── Fact（可调度动作）
           ├── delivery = notify | ticket
           ├── interruptionPolicy = direct | sense | plan
           ├── dueAt
           ├── channels[]
           └── observationIds[]

Observation（证据，不是记忆根）
 ├── sessionId / frames / audio
 ├── summary / transcript
 ├── model / confidence
 └── 只能被 Event/Fact 引用，不能自己生成 Fact
```

### 什么时候生成 Event

Event 代表“一件事”。出现以下情况时由 Router 调 `kairos_memory_apply.event`
（底层是 `kairos_event_upsert`）：

- 用户明确提到一个有主题、时间或参与人的事件，例如“15:00 开会”“下周三评审”。
- 一条消息需要被后续修改/取消/重审，例如改期、取消、补充材料。
- 多条消息/已有 Fact 指向同一件事，需要收拢成一个根。
- 即使暂时没有明确的主动服务，也会先生成一个**空 Unit 的 Event**；之后可以再补 services。

Event 不是“每句话都建”。纯偏好、一次性事实、没有事件语义的材料，可以先作为
Observation/临时上下文；需要长期跟进的才进入 Event。

### 什么时候生成 Fact

Fact 是唯一可调度、可投递、可建 Ticket 的动作单元。它只能通过两种路径产生：

1. `kairos_memory_apply` 的 `services[]`：Router 一次提交完整服务列表，`MemoryGateway`
   通过 Unit 生成/更新 Fact；这是正常写入口。
2. `kairos_work_request`：到期服务需要 Worker 产出报告时，在同一个 Event/Unit 下新建
   一个 ticket Fact；它不是裸 Fact。

`delivery=notify` 表示提醒/通知；`delivery=ticket` 表示需要 Worker 工作。
`dueAt` 决定 `watchMemory` 何时到期；`interruptionPolicy=direct` 直接发送，
`sense`/`plan` 先交 Router 决策。没有 `dueAt` 的 Fact 是长期背景，不会被调度。

### 什么时候生成 Observation

Sense/observe/listen 产生 Observation；duet 的语音转写也先成为 Observation。
Observation 带原始 artifact、summary/transcript、confidence 和 sessionId，只作为证据。
Router 可以把它写进 EventFact/Fact 的 `observationIds`，但不能让 Observation 直接生成 Fact。

### 写入规则（强不变量）

1. **Router 是唯一记忆写入者**。模型本身不直接改 `state.json`。
2. **Event 是唯一根**。没有 Event 的 Fact 会在启动迁移中生成 `task:<factId>` 合成 Event。
3. **Event 必须有且只有一个 Unit**。`MemoryGateway.upsertEvent` 会自动建空 Unit；
   已有 Unit 的事件更新时会先标 stale。
4. **Fact 必须属于 Unit**。`Fact.unitId/eventId/serviceKey/generation` 是硬关联。
5. **Unit 的服务是全量声明**。重建时未提交的旧服务取消；同 `serviceKey` 原地更新。
6. **到期只有一个调度器**。`watchMemory` 负责 Fact 到期；`sense`/`plan` 只是把
   “怎么发/要不要建单”推迟给 Router，不新增第二套 timer。
7. **旧数据兼容**。启动时 `migrateMemoryInvariants` 幂等补齐 Unit、给裸 Fact 建合成
   Event/Unit；`kairos_fact_record/update` 不再暴露给 Router，只留内部迁移使用。

### 交付位置（audience）

`channel` 记录“消息从哪来”，`audience` 决定“结果发到哪去”。Router 在创建 Unit service /
Fact 时声明后者，代码在发送时解析：

| audience | 用途 | 解析结果 |
|---|---|---|
| `origin_thread` | 普通回复、群内提醒 | 保留原会话 |
| `owner_private` | 报告、Ticket 交付件、领导派的活 | 换成 owner 私聊（`ou_` open_id） |
| `owner_approved_group` | 用户明确同意发群 | 保留已批准的 `oc_` 群 |

默认策略：交付件（ticket / reportId / attachments）走 `owner_private`；普通回复走
`origin_thread`；群任务不会自动把交付件发回群。没有配置 `feishuUserId` 或 `feishuChatId`
时，私聊投递 fail closed，不会偷偷退回群。配置项见 `principalName` / `feishuUserId` /
`feishuChatId`。

## 会议调研报告：从消息到文件

这是一个横跨 Event、Unit、Fact、Observation、Report 和 Worker 的完整用例。

```text
14:00 用户：15:00 开会，要汇报 DeepSeek Harness 工程实现
  ↓
Memory：Event(15:00 会议)
  └── Unit
       ├── reminder（纯提醒，硬 due → interruptionPolicy=sense）
       └── report（主交付物，delivery=ticket）

14:00–16:00 用户手工写入 busy 区间
  ↓
16:10（busyEnd + 10m）watchMemory 发现 reminder 到期
  ↓
Router：kairos_workspace_search 查 E:\kairos-test-workspace
  ├── 已有报告 → kairos_report_record + kairos_fact_deliver(text/voice, reportId)
  └── 没有材料 → kairos_work_request
                    ↓
             Ticket/Worker 生成报告
                    ↓
        ReportStore 登记版本（reportId + version）
                    ↓
        deliverCompleted 把附件 staging 到 data/work/kairos-results
                    ↓
        飞书文件回投；用户说“太长” → 基于 reportId 生成 v2
```

关键点：

- busy 区间是全局 `AvailabilityStore`，不挂到某个 Event；面板可直接看到。
- `kairos_work_request` 只允许从已有 Event/Unit 的到期 Fact 建单，避免裸 Fact。
- 报告不是一次性文件：`ReportStore` 记录 `reportId`、`currentVersion` 和 `versions[]`，
  用户反馈可以定位到同一份报告并追加新版本。
- 附件先从 Worker 目录 staging 到 `dataDir/work/...` 再发送，避免 bridge 的文件根越界。
- 任何一步失败都不会伪造“已完成”；没有材料就明确提醒或转 Worker。

## 主要能力

- Event 记忆、事件关联修改、向前 links 的有限跳检索。
- 一个事件派生多个主动服务；`serviceKey` 稳定更新。
- `interruptionPolicy=sense` 的提醒：先 Sense，再选 voice/text/both。
- 飞书入站、文字/文件回投；ESP32 TTS；duet 全双工语音前台；文件 Outbox。
- duet 的语音转写先入 Observation，再唤醒 Router；Router 用 `kairos_duet_say` 回答。
- 显式 `kairos_device_observe` / `kairos_device_listen` / `kairos_device_sense`；
  ESP32 bridge 由 Kairos supervisor 统一启停。
- `audience` 交付策略：报告/交付件默认私聊 owner，普通回复回原会话，群发送需明确批准。
- Qwen `qwen3-vl-plus` 多图理解、`qwen3-asr-flash` 音频转写；兼容 OpenAI ASR。
- Ticket/Worker 完成回投；报告带 `reportId` 版本链，支持“太长”反馈生成新版本。

## 快速开始

现场演示可参考 [`docs/DEMO-SCRIPT.md`](docs/DEMO-SCRIPT.md)：包含检查清单、15 分钟节奏和两条主用例。

1. 安装并构建 Host 插件：

   ```powershell
   cd E:\dsh-kairos
   pnpm install
   pnpm build
   ```

2. 在 DSH profile 中启用 bundle，并设置 `dataDir`、`configDir` 和 Qwen 配置。
   API key 只放环境变量：

   ```powershell
   setx KAIROS_VLM_API_KEY "..."
   setx KAIROS_ASR_API_KEY "..."
   ```

3. 启动/检查服务：

   ```powershell
   E:\dsh-kairos\scripts\kairos.cmd start
   E:\dsh-kairos\scripts\kairos.cmd status
   ```

   `status` 会给出 3083 的带 token URL；token 每次重启会变化。

4. 固件与 bridge：

   ```powershell
   # 固件
   . E:\Espressif\frameworks\esp-idf-v5.4.5\export.ps1
   idf.py -C E:\dsh-kairos\firmware\lckfb-szpi-idf-minimal -B E:\Kairos\idf-minimal-build build
   idf.py -C E:\dsh-kairos\firmware\lckfb-szpi-idf-minimal -B E:\Kairos\idf-minimal-build -p COM7 flash
   ```

   ESP32 bridge 默认由 `kairos.cmd start` 一并拉起，配置在
   `scripts/kairos.config.json` 的 `esp32BridgeEnabled`、`esp32DeviceUrl`、
   `esp32BridgePort`；`kairos.cmd status` 会显示 `esp32Bridge: ready/unavailable`。
   只有调试时才手工运行：

   ```powershell
   set KAIROS_DEVICE_URL=http://192.168.1.50:8080
   set KAIROS_DATA_DIR=E:\Kairos\data
   E:\dsh-kairos\scripts\esp32-idf-bridge.cmd
   ```

   设备 IP 可能因热点重新连接变化；启动失败时先检查
   `E:\Kairos\data\logs\esp32-bridge.err.log` 与固件串口日志。

## 配置

Host 插件配置（`cordis.patch.yml` 或 DSH 设置）：

| 键 | 默认 | 说明 |
|---|---|---|
| `dataDir` | 系统 data 目录 | 运行状态和原始 media；不要放代码 |
| `configDir` | 系统 config 目录 | 可编辑 prompt/规则；默认指向仓库 `config/` |
| `voiceMaxChars` | `60` | ESP32 语音摘要上限 |
| `vlmUrl` | 空 | OpenAI-compatible 视觉端点 |
| `vlmModel` | 空 | 例：`qwen3-vl-plus` |
| `asrUrl` | 空 | ASR 端点；Qwen 用 `/v1` 基址 |
| `asrModel` | 空 | 例：`qwen3-asr-flash` |
| `workspaceDir` | 空 | Router 只读检索的工作区；建议单独目录 |
| `principalName` | 空 | 单用户 agent 的显示名 |
| `feishuUserId` | 空 | owner 的飞书 `ou_...`；私聊投递优先用它 |
| `feishuChatId` | 空 | owner 私聊 chat id；没有 `ou_` 时的回退 |

Qwen 示例：

```yaml
vlmUrl: https://maas.qianwenaiapi.com/compatible-mode/v1
vlmModel: qwen3-vl-plus
asrUrl: https://maas.qianwenaiapi.com/compatible-mode/v1
asrModel: qwen3-asr-flash
```

密钥从 `KAIROS_VLM_API_KEY` / `KAIROS_ASR_API_KEY` 读取，不写入仓库。

本地服务配置（`scripts/kairos.config.json`）：

| 键 | 说明 |
|---|---|
| `serverPort` / `bridgePort` | Kairos Host（默认 3083）与飞书 bridge（默认 8788） |
| `feishuAllowedChats` | 明确允许进入 Inbox 的飞书会话 `oc_...`；不是全群监听 |
| `voiceGatewayEnabled` / `voiceGatewayPort` | duet 语音网关（默认 3080）；由 supervisor 一起启停 |
| `esp32BridgeEnabled` | 是否由 Kairos 管理 ESP32 bridge |
| `esp32DeviceUrl` / `esp32BridgePort` | 设备 HTTP 地址（如 `http://192.168.137.101:8080`）与本地 bridge 端口（8790） |
| `esp32BridgePython` | bridge 使用的 Python 解释器（需有 `aioesphomeapi`） |

设备 IP 可能随热点重连变化；这是唯一需要随环境修改的运行时地址。

## 归档与回滚

运行数据可整体归档到 `E:\Kairos\archive\kairos-<时间>-<标签>`，快照包含
`data/`、宿主 `stateDir/`、`config/` 和 Kairos 相关 DSH sessions，并带
SHA256 manifest。归档会短暂停止 Kairos，完成后自动重启；归档目录不要放进 Git。

```powershell
E:\dsh-kairos\scripts\kairos.cmd archive before-clean-test
E:\dsh-kairos\scripts\kairos.cmd verify-archive E:\Kairos\archive\kairos-20261130-131600-verified-20261130
E:\dsh-kairos\scripts\kairos.cmd restore E:\Kairos\archive\kairos-20261130-131600-verified-20261130
```

`restore` 会先把当前 `data/`、宿主 `stateDir/`、`config/` 移到
`pre-restore-<时间>` 隔离目录，再用快照恢复；失败时尝试移回隔离目录并重启服务。
sessions 目前只归档、不自动恢复，避免覆盖正在使用的 DSH session。完整的
归档范围、风险和回滚步骤见 [docs/MEMORY-ARCHIVE.md](docs/MEMORY-ARCHIVE.md)。

## 设备 API

最小固件（`:8080`）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | 设备状态 |
| GET | `/snapshot` | 320×240 BMP 快照 |
| GET | `/record` | 5 秒 16 kHz mono WAV |
| POST | `/audio` | 16 kHz/16-bit mono PCM，完整读取 body |
| GET | `/tone` | 3 秒 440 Hz 测试音 |

本地 bridge（`127.0.0.1:8790`）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | bridge 与设备 URL |
| GET | `/snapshot` | 取图并转 JPEG |
| POST | `/say` | 文本 → SAPI WAV → 设备 `/audio` |
| POST | `/sense` | 并发 5 帧 + 5 秒音频，写入 `data/perceptions/sense-*` |

Host 入口：

```text
POST /kairos/api/esp32/event
{"action":"sense"}
```

## 工具

| 工具 | 作用 |
|---|---|
| `kairos_memory_apply` | **唯一记忆写入口**：upsert Event + 完整 services，生成 Unit/Fact；services 可为空 |
| `kairos_event_upsert/list` | 写/查 Event（会确保 Event 有 Unit） |
| `kairos_fact_list/cancel` | 查/取消 Fact（受控维护） |
| `kairos_fact_deliver` | `sense`/`plan` 决策后选择 text/voice/both，可附报告和 audience |
| `kairos_fact_link_event` | 迁移/修复：把已有未关联 Fact 收编到 Event/Unit，不重复建 Ticket |
| `kairos_unit_rebuild/cancel` | 受控维护：重建/取消已有 Event 的 Unit |
| `kairos_device_sense` | 触发 5 秒多模态 Sense |
| `kairos_device_observe` | 单帧快照 + VLM 描述 |
| `kairos_device_listen` | 录音 + ASR |
| `kairos_device_say` | 直接让 ESP32 说一句 |
| `kairos_duet_say` | 让 duet 语音前台朗读一句回复 |
| `kairos_observation_list/get` | 查 Observation 证据 |
| `kairos_availability_set/list/next/cancel` | 全局忙碌区间与下一个可用时间 |
| `kairos_workspace_search/read` | 只读工作区检索 |
| `kairos_report_record/list` | 报告版本登记与查询 |
| `kairos_work_request` | 把到期服务转成报告 Worker |

`kairos_fact_record` / `kairos_fact_update` 不再暴露给 Router；它们只作为迁移和测试内部原语存在。

## 开发与测试

```powershell
pnpm typecheck
pnpm test
pnpm build
pnpm check
```

当前规模：34 个 Host 源文件、约 5,909 行；`client.js` 349 行；21 个测试文件、
约 2,890 行、133 个测试；构建产物约 209.4 kB。版本历史和逐版本证据在
[STAGE-SUMMARY.md](STAGE-SUMMARY.md)，未来方向在
[docs/FUTURE-WORK.md](docs/FUTURE-WORK.md)。

## 边界与后续

- 最小固件是 demo 端点，不承担完整 UI；屏幕/触控/官方 BSP 另开工作。
- 没有持续视频/音频、唤醒词或常驻监听。
- 摄像头遮挡/黑图会作为 `no_content` 记录，不生成编造的 Observation。
- 下一步：把 bridge 和固件完全脚本化、补设备侧自动化测试、评估官方 BSP 的新 I2C 迁移、再考虑多模态视觉检索与评测。
