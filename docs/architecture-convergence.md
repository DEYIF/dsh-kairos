# Kairos 架构梳理与收敛方案（第一性原理版）

本文档记录对 `dsh-kairos` 当前架构的复盘结论与收敛基准，作为后续瘦身重构、记忆打通与场景包抽象的统一设计参考。

---

## 1. 背景与现状痛点（第一性原理审视）

当前项目已经跑通了 ESP32 音视频、Qwen Omni 实时对话、活动跟踪、伴学陪伴、Kairos App 与 DSH Worker 委派等能力，但在多轮演进与补丁叠加后，系统内部长出了多套平行机制，与“**一个统一的家庭/个人 Agent**”的第一性原理产生了 6 处核心割裂：

1. **过度防御的隔离墙把核心链路憋死**
   - [src/household-router.ts](../src/household-router.ts)、[src/household.ts](../src/household.ts)、[src/home-feishu.ts](../src/home-feishu.ts) 中存在大量面向“多方互防 / 换绑防串话”的隔离机制（`epoch`、`binding`、`unshared`、`revoked`、`memoryIds` 隔离墙、飞书只读墙等）。
   - 结果是：**长期记忆只允许在配对 App 私聊提问时检索，主动服务与复盘完全读不到长期记忆**；Omni 对话与飞书日常消息也无法沉淀为长期记忆。
2. **数据与记忆四分五裂**
   - 当前同时存在 4 个互不相通的存储孤岛：SQLite 运行态（`runs.sqlite`）、短期 1~7 天归档（[scripts/home/archive.mjs](../scripts/home/archive.mjs)）、飞书收件箱只读 JSON、以及可选外部依赖 `Memo-RSI`（[src/memo-ledger.ts](../src/memo-ledger.ts)）。
3. **决策大脑分裂为四处**
   - 同一套系统内并行存在 4 个决策入口：`HouseholdRouter`（单轮强隔离 Master）、`ActivityWorker`（活动专属 Session，见 [src/activity-worker.ts](../src/activity-worker.ts)）、`StudyService`（独立伴学状态机，见 [src/study/service.ts](../src/study/service.ts)），以及 DSH 原生 Router → Ticket → Worker 通道（[src/harness-bridge.ts](../src/harness-bridge.ts)、[src/household-worker.ts](../src/household-worker.ts)）。
4. **视觉感知割裂**
   - 前台按需看图（[scripts/duplex-tools.mjs](../scripts/duplex-tools.mjs) 中的 `inspect_view`）与后台条件判别（[src/run-vision.ts](../src/run-vision.ts) + [src/harness-vision.ts](../src/harness-vision.ts)）各自为政；后台视觉仅在已有活动/伴学开启时按条件判别，缺少由“已启用主动服务统一声明关注项”的巡检抽象。
5. **通用引擎与伴学场景强耦合**
   - 伴学模块（[src/study](../src/study)）反向往通用调度器 [src/run-control.ts](../src/run-control.ts) 插入了 5 个专属回调钩子（`studyPermit`、`studyDispatch`、`studyDeferred`、`studyStarted`、`studyReserved`），导致通用引擎与垂直业务拧在一起，既难维护也难以验证“其他场景能否同样轻量复用”。
6. **入口与外部依赖过重**
   - 本地同时挂着 DSH 控制台（`3193`）、实时工作台/记忆页（`3194`）、Kairos App（`3195`）、飞书桥与可选 `Memo-RSI` 服务，架构与运维心智负担偏高。

---

## 2. 目标架构总览

收敛后的系统回归极简闭环：**单一主体信任底座 + 统一事件流与记忆库 + 服务驱动的统一视觉层 + 通用规则防抖引擎（承载场景包） + 三层大脑（Omni → 唯一 DSH Router → DSH Worker）**。

```mermaid
flowchart LR
    subgraph Input["感知与输入端"]
        ESP["ESP32-S3 音视频"]
        OMNI["Qwen Omni（实时前台：对话 / 简单工具）"]
        VISION["服务驱动的统一视觉层（低频巡检 / 高频观察 / 按需细看）"]
        FEISHU_IN["飞书消息（日常采集）"]
        APP["Kairos App :3195（家长管理端）"]
        DEV["开发调试台 :3194（链路 / 耗时 / 记忆观测）"]
    end

    subgraph Engine["通用引擎与统一数据底座"]
        RULES["轻量规则防抖引擎（加载场景包：如伴学）"]
        STREAM["统一事件流（语音 / 视觉事件 / 飞书 / App）"]
        DISTILL["异步记忆提炼"]
        MEM["统一记忆库（事实 / 偏好 / 约定）"]
    end

    subgraph Brain["唯一决策大脑与执行层"]
        ROUTER["唯一 DSH Router（全局大脑：被动回复 & 主动服务）"]
        TTS["独立 <tts> 逐字播报（回执与打断管理）"]
        FEISHU_OUT["飞书主动通知"]
        WORKER["DSH Worker（长程数字任务）"]
        DSH_UI["DSH 控制台 :3193"]
    end

    ESP --> OMNI
    ESP --> VISION
    OMNI -. "按需看图 inspect_view" .-> VISION
    OMNI --> STREAM
    OMNI -. "复杂决策 / 委托" .-> ROUTER

    VISION --> RULES
    RULES -- "达阈值语义事件" --> ROUTER
    RULES -- "关键视觉事件" --> STREAM

    FEISHU_IN --> STREAM
    APP --> STREAM
    APP --> ROUTER
    DEV -. "只读观测" .-> STREAM
    DEV -. "只读观测" .-> MEM

    STREAM --> DISTILL --> MEM
    MEM --> ROUTER

    ROUTER -- "轻决策：现场发声" --> TTS --> ESP
    ROUTER -- "轻决策：家长/日常通知" --> FEISHU_OUT
    ROUTER -- "轻决策：私聊答复 / 状态更新" --> APP
    ROUTER -- "重任务：派发 Ticket" --> WORKER
    WORKER -. "监控与日志" .-> DSH_UI
```

---

## 3. 六大核心设计原则

### 原则 1：单主体完全信任模型

- 设备端（ESP32）、Kairos App 与飞书背后同属**单一家庭/个人主体**。
- 上下文与记忆在各端之间默认打通，不再为“多方互防 / 换绑隔离 / 现场套话”维护复杂的全链路隔离墙，仅保留基础身份与接口鉴权。

### 原则 2：单一记忆事实源（事件流 → 异步提炼 → 统一记忆库）

- **统一写入**：Omni 交互记录、飞书日常消息、视觉关键事件、App 对话全部进入**统一事件流（Event Stream）**。
- **异步提炼**：后台任务定期/增量从事件流中提炼结构化长期记忆（事实、偏好、约定），同时保留显式增删改入口。
- **统一检索**：**DSH Router 在被动回复和主动服务决策时均可直接检索统一记忆库**，记忆真正成为主动服务的素材来源。

### 原则 3：三层大脑收敛（Omni → 唯一 DSH Router → DSH Worker）

- **前台（Qwen Omni）**：承担实时音视频对话、低延迟追问与简单工具调用（天气、快查、按需细看画面、简单活动控制）。
- **全局核心大脑（唯一 DSH Router）**：承担所有需要推理与上下文的决策，包括复杂问答、场景触发后的主动介入判断、App 管理对话与主动复盘。
- **后台长程执行（DSH Worker）**：所有耗时较长的数字任务（深度调研、文档处理、跨工具编排等）由 Router 统一派发 Ticket 给 DSH Worker 执行。
- **砍掉 `ActivityWorker`**：不再为每个活动维护独立 LLM Session；高频计时、状态持续时间统计与冷却防抖全部由**无 LLM 的轻量规则引擎**承担，仅在达到语义阈值时唤醒 Router。

### 原则 4：服务驱动的统一视觉感知层

视觉层本身**不硬编码任何具体业务条件**（例如不写死“检测有人坐在桌前”），而是完全由**当前启用的主动服务（场景包）声明驱动**：

1. **低频巡检模式（Standby Watch）**
   - 视觉层汇总**所有当前已启用主动服务**声明的入口触发条件（Entry Triggers），以低频采样（可辅以极轻量的帧差过滤，画面无变化时跳过模型调用）一次性批量检测所有主动服务的触发需求。
   - 例如：启用“伴学”主动服务时，因为该服务定义了“自动检测是否有人开始学习并持续伴学”的需求，所以它向视觉层注册了“是否有人坐在桌前”的触发条件；如果同时启用了其他主动服务（如“白板排练”“用药提醒”），视觉层会在同一低频巡检中一并检测它们各自的触发条件。
2. **高频运行模式（Active Observation）**
   - 当某项主动服务被触发进入运行态后，视觉层自动加载该场景包声明的运行期行为观察项（如伴学中的玩手机、低头、离座、专注等），按场景配置的频率进行结构化识别。
   - 识别结果先进入轻量规则引擎做持续时间/次数防抖，达阈值后才产出语义事件送入 DSH Router，并将关键观察写入统一事件流。
3. **前台按需细看（On-demand Inspection）**
   - Omni 在现场对话中需要看清画面细节（如题目、图表、文字）时，直接复用同一视觉服务的单帧细看能力，不再维护两套割裂的视觉栈。

### 原则 5：通用引擎 + 场景包（Prompt / Skill + 轻量规则代码）

- 通用引擎底座只保留极简且稳定的 4 步闭环：**感知（语音/视觉/消息） → 轻量规则防抖 → Router 决策 → 执行/播报**。
- 任何具体场景都以**场景包（Scenario Pack）**形式接入，由三部分组成：**声明式触发与观察项 + Prompt / Skill + 少量无侵入的轻量规则代码**。
- **战略目标**：
  - **伴学**是现阶段的重点高优先级场景，必须做到足够稳定可靠；
  - 但伴学必须完全建在这套通用场景包规范之上（彻底拔除对核心引擎的专属钩子），从而**证明任意新场景都可以通过与伴学相同的轻量开发方式快速迁移并稳定固化**。

### 原则 6：入口与外部依赖瘦身

- **保留三端清晰分工**：
  - `3193`：DSH 控制台（开发者/运维查看底层会话与 Worker）；
  - `3194`：开发调试台（保留独立页面，供开发阶段观测完整链路、耗时与统一记忆库）；
  - `3195`：Kairos App（纯粹的家长/家庭管理端，负责查看记录、管理启用的主动服务与记忆、与 Router 对话及下发任务）。
- **彻底移除 `Memo-RSI`**：不再依赖外部 Python 记忆服务与只读图谱快照，记忆沉淀与检索完全收口到本地统一记忆库。
- **重塑飞书定位**：从“只读隔离的群聊展示”收敛为“**日常消息采集写入统一事件流 + 主动通知交付通道**”。

---

## 4. 场景包（Scenario Pack）抽象规范草案

每个主动服务（场景）通过统一接口注册到通用引擎，核心引擎不感知具体业务名称：

```ts
export interface VisionPredicate {
  id: string
  condition: string
  description?: string
}

export interface ScenarioEvent {
  scenarioId: string
  type: string
  summary: string
  at: number
  evidence?: Record<string, unknown>
}

export interface ScenarioRuleContext {
  now: number
  state: Record<string, unknown>
  emit: (event: ScenarioEvent) => void
}

export interface ScenarioPack {
  id: string
  name: string
  enabled: boolean

  /** 低频巡检触发项：由视觉层汇总所有已启用场景包统一检测 */
  entryTriggers: {
    vision?: VisionPredicate[]
    schedule?: string[]
    events?: string[]
  }

  /** 进入运行态后的观察项与采样间隔 */
  activeObservations: {
    intervalMs: number
    vision?: VisionPredicate[]
  }

  /** 轻量规则代码：负责持续时间防抖、冷却、状态流转，不调用 LLM */
  rules: {
    onEntryCheck: (readings: Record<string, 'yes' | 'no' | 'unknown'>, ctx: ScenarioRuleContext) => boolean
    onObservation: (readings: Record<string, 'yes' | 'no' | 'unknown'>, ctx: ScenarioRuleContext) => void
    onExitCheck?: (readings: Record<string, 'yes' | 'no' | 'unknown'>, ctx: ScenarioRuleContext) => boolean
  }

  /** 注入给 Router / Omni 的提示词或 Skill */
  prompts: {
    routerSkill: string
    omniHint?: string
  }

  /** 默认交付偏好（播报 / App / 飞书） */
  deliveryDefaults: {
    voice?: boolean
    app?: boolean
    feishu?: boolean
    cooldownMs?: number
  }
}
```

### 场景包复用对照示例

| 维度 | 标杆场景包：伴学（Study） | 通用示例场景包：白板排练（Rehearsal） |
| --- | --- | --- |
| **低频触发条件（`entryTriggers`）** | 视觉：`有人坐在学习桌前`（连续命中即自动开始伴学） | 视觉：`有人站到白板前` 或 语音事件：`开始排练` |
| **运行期观察项（`activeObservations`）** | `玩手机`、`低头趴桌`、`离座`、`专注学习`（每 2~5 秒） | `白板移出画面`、`长时间停顿`（每 3~5 秒） |
| **轻量规则防抖（`rules`）** | 玩手机/低头持续超过阈值且不在冷却期内 → 发出 `distraction_alert`；离座超 N 分钟 → 发出 `study_finished` | 白板移出持续超 5 秒 → 发出 `board_out_of_frame`；倒计时结束 → 发出 `rehearsal_finished` |
| **Router 决策（`prompts.routerSkill`）** | 结合历史记忆与家长偏好决定温和提醒、保持静默或生成学习复盘 | 播报机位提醒，结束时汇总提醒次数与复盘 |
| **核心引擎改动量** | **零专属钩子** | **零引擎代码改动** |

---

## 5. 现有代码对照与裁剪清单（砍 / 改 / 留）

| 分类 | 涉及模块 / 文件 | 处理方式与理由 |
| --- | --- | --- |
| **直接砍掉** | `services/memo-rsi-service`、[src/memo-ledger.ts](../src/memo-ledger.ts)、[scripts/memo-rsi.ps1](../scripts/memo-rsi.ps1) | 移除外部 `Memo-RSI` 依赖，消除第二套记忆图谱与同步复杂度 |
| **直接砍掉** | [src/activity-worker.ts](../src/activity-worker.ts) | 移除独立活动 LLM Session，所有语义级提醒/鼓励/报告决策收归唯一 DSH Router |
| **去防御墙** | [src/household-router.ts](../src/household-router.ts)、[src/household.ts](../src/household.ts)、[src/home-feishu.ts](../src/home-feishu.ts) | 清理多主体防串话围栏（`epoch/binding/unshared/revoked/memoryIds` 隔离逻辑、飞书只读墙、主动复盘禁用长期记忆的限制） |
| **重构数据底座** | [src/global-memory.ts](../src/global-memory.ts)、[src/household-graph.ts](../src/household-graph.ts)、[src/household-memory.ts](../src/household-memory.ts)、[scripts/home/archive.mjs](../scripts/home/archive.mjs) | 合并四份数据孤岛，建立「统一事件流 + 异步记忆提炼 + 统一记忆检索」，接入 Omni、飞书、视觉与 App |
| **重构视觉与场景** | [src/run-vision.ts](../src/run-vision.ts)、[src/harness-vision.ts](../src/harness-vision.ts)、[src/run-control.ts](../src/run-control.ts)、[src/study](../src/study) | 1. 视觉升级为服务驱动的统一视觉层（低频巡检汇总 + 高频观察 + 按需细看）；<br>2. 拔除 `RunControl` 中的 5 个 `study*` 钩子，抽象为轻量规则防抖引擎 + `ScenarioPack` 注册表；<br>3. 将 `src/study` 重构并固化为标杆场景包 |
| **收口 Router 通道** | [src/run-intent.ts](../src/run-intent.ts)、[src/harness-bridge.ts](../src/harness-bridge.ts)、[src/household-worker.ts](../src/household-worker.ts) | 合并重复的 Router/Worker 桥接入口，收敛为统一的「事件/请求 → DSH Router → 轻决策执行或派发 DSH Worker」主干 |
| **保留稳固底盘** | [firmware/lckfb-szpi-idf-minimal](../firmware/lckfb-szpi-idf-minimal)、[scripts/esp32-device-gateway.mjs](../scripts/esp32-device-gateway.mjs)、[scripts/duplex-session.mjs](../scripts/duplex-session.mjs)、[scripts/device-narration.mjs](../scripts/device-narration.mjs) | ESP32 音视频链路、Qwen Omni 实时会话、独立 `<tts>` 逐字朗读与打断回执机制成熟稳定，直接复用 |
| **保留并清晰边界** | [src/run-panel.ts](../src/run-panel.ts)（`3194`）、[scripts/home/server.mjs](../scripts/home/server.mjs)（`3195`）、[scripts/feishu-bridge.mjs](../scripts/feishu-bridge.mjs) | `3194` 专注开发调试与统一记忆观测；`3195` 专注家长端管理与伴学体验；飞书桥打通事件流写入与主动通知 |

---

## 6. 分阶段收敛实施路线

为保证每一步都可独立验证、避免一次性大规模推翻导致系统长期不可用，按以下 4 个阶段渐进推进：

### 阶段 1：瘦身清场（先减法）
- **目标**：移除 `Memo-RSI` 相关代码、脚本与配置；移除 `ActivityWorker`，将活动报告与提醒出口暂接回统一调度口；清理 `3194`（调试台）与 `3195`（家长 App）的接口边界。
- **验收标准**：`pnpm build`、`pnpm typecheck` 与离线冒烟测试通过；本地启动不再涉及 `Memo-RSI` 或独立活动 LLM Session。

### 阶段 2：统一事件流与记忆库（打通血脉）
- **目标**：在 SQLite 中建立统一的事件流表与结构化记忆表；接入 Omni 交互、飞书消息与 App 对话写入事件流；实现后台异步记忆提炼；移除主动服务检索长期记忆的封锁；在 `3194` 调试台展示事件流与提炼结果。
- **验收标准**：飞书发送的日常信息与 Omni 对话记录可自动沉淀进统一记忆库，且 Router 在主动服务决策与 App 对话中均可命中检索。

### 阶段 3：服务驱动视觉层 + 通用引擎与伴学场景包解耦（核心重构）
- **目标**：
  1. 实现服务驱动的统一视觉层，支持汇总所有已启用主动服务的低频巡检触发项、命中后切入运行期高频观察，并复用给 Omni 按需细看；
  2. 将 `RunControl` 瘦身为无业务侵入的轻量规则防抖引擎，彻底删除 5 个 `study*` 回调钩子；
  3. 将伴学重构成标准 `ScenarioPack`（支持“有人坐到桌前自动开始学习” + “玩手机/低头/离座防抖提醒” + 家长端稳定展示），并用一个极简第二场景包验证框架通用性。
- **验收标准**：伴学端到端自动化测试与现场验收稳定通过；核心引擎代码零引用 `study` 专有逻辑；新增第二个演示场景包无需修改引擎核心文件。

### 阶段 4：唯一 Router 收口（终态收敛）
- **目标**：合并 `HouseholdRouter`、`RunIntent`、`HarnessBridge` 与 `HouseholdWorker` 的多条入口，清理遗留的多主体强隔离代码，收敛为单一的 `Omni / 规则引擎 / App / 飞书 → 唯一 DSH Router → 轻执行 / DSH Worker` 主干。
- **验收标准**：全链路端到端验证通过（Omni 简单问答、复杂任务派发 DSH Worker、视觉触发伴学、飞书入记忆并驱动主动服务、家长端管理与 `<tts>` 播报回执），完成全套回归与隐私检查。
