# Kairos Personal — 交接说明

> 版本 v4 · 2026-11-25 · 来自「Kairos / dsh-superagent 方案讨论」会话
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

## 2. 只做三件事，其余全部复用

| # | 交付物 | 落点 | 行数预算 |
|---|---|---|---|
| 1 | 记忆（事实 / 证据 / 时间线索 / 用户偏好） | 新 **Source kind**（`kairos-memory`）+ `FactStore` + 只给 Router 的 `kairos_memory_record/list/cancel` 工具 | 650–810 + 150–220 测试 |
| 2 | 议程与打断成本（值不值得现在开口） | **Policy 规则文本** + 现成 `accept mode: observe`/`would_accept`/attention + 一个 `lastEmittedAt`（冷却/安静时段判断） | 50–80 |
| 3 | 感知融合 + 物理动作复验（ESP32 音频/视觉、permit/CAS/unknown） | 新**设备 Source**（自带 `channel` 即动作出口）+ bridge + ledger；M2 | 460–600 + 120–180 测试 |

目标总量：**≤ 2,000 行生产代码 + ≤ 400 行测试**。3,000 是上限，不是目标；这个数字本身就是 demo 的说辞。

**复用、一行都不写**：Source registry、Trigger 幂等、Thread 串行 Eval、Mandate 复验、Subscription 扇出、Executor 会话池、effects/outbox/retry、面板、attention 队列、accept mode、Policy 版本化。
**上游已经有 agenda 机制**：`Policy.rules`（`src/policy.ts:67`）、`assessmentOutcome`（`:40-61`）、`would_accept`（`:55-58`）、attention（`src/core/assignments.ts:114-121`、`src/core/stage.ts:12`）、面板 `wouldAccept`（`src/app/views/records.ts:186,195`）、`ThreadDescription.facts`（`src/sources/host.ts`）。我们只加内容，不重建。

## 3. 明确不做

- 不改 `src/core/*`（Engine / 领域模型 / ports）。
- 不 fork 整个仓库另起一套：只加 Source kind、Policy 内容、bundle 装配；**上游 `src/` 改动目标为 0 行**。
- 不写自建 HTTP 服务与 UI：用上游面板；`threads.describe(..., { facts })` 已能显示"在等什么"。
- 不生第二套事实来源：fact store 是投影，session log 是唯一审计真相；不另建"记忆引擎"。
- 不建 agenda 子系统：规则文本 + Eval 历史 + `lastEmittedAt` 足够；跨人/跨 Thread 的全局冷却到 M2 再说。
- 不动 `third_party`，不给上游打补丁——**如果非打不可，说明方向错了，回来重新讨论。**

## 4. 验收：三个场景

必须在面板上可演示，且能在 `observe` 模式下先录后放：

1. **线索 → 重判**：设备/假 bridge 听到"家里的水喝完了" → Trigger → Eval 判未满足 → 建 Ticket 等条件（Thread facts 显示"等待：商店出现"）→ 后来画面/假事件出现商店 → 匹配 → 设备语音提醒，并交付一份"补水采购清单"。
   - 演示"本会提醒 3 次，按你的规则只提醒 1 次"。
   - 纯语音提醒若不做任何交付物，**不能**作为 inferred Ticket 接受（见 §7 的 `directionAllowed`），只能走 `ctx.notify` 且不进 Ticket/agenda；验收默认走"清单 + 提醒"。
2. **规则 → 主动**：得知"周五有评审会" → 记忆 Source 产生日程事实 → 周四晚自动开 Ticket → Worker 出材料 → 交付。
3. **显式 → 准备**：在 Router session 直接说"帮我准备下午的会" → `explicit` Mandate → 立即派工 → 结果回原对话。

演示必须能展示面板上的：谁在等条件（Thread facts）、谁在等人（attention）、哪些被 ignore 及 "would accept" 理由、规则名。

## 5. 必读（按顺序，不要跳）

仓库：`E:\dsh-superagent-prototype`（权威 clone）。

1. `docs/000-philosophy.md`（产品命题）
2. `docs/001-domain.md`（领域模型与"被拒绝的概念"）
3. `docs/002-authorization.md`（Gate、`explicit/inferred`、accept mode `off/observe/auto`、复验）
4. `docs/008-cookbook.md`（新增 Source 的完整步骤，**实际 351 行 / 30,251 B**）
5. DSH `dsh-doc` skill：`references/plugin-development.md`、`references/practices.md`
6. Kairos 领域参考：`E:\ProactiveAgentDemo\docs\guides\PROACTIVE_MEMORY.md`（硬规则：未知身份不能证明离场、播放账本、5 分钟冷却、ASR 空结果过滤、置信阈值 0.85 只是启发式）

关键源码坐标（复核用）：`src/sources/kind.ts:85-113`（SourceKind）、`src/sources/host.ts:31-66`（SourceContext）、`src/policy.ts:40-61`（assessmentOutcome）、`:171-211`（gate）、`src/app/sessions.ts:206-215`（registerTool）、`:263`（restrict）、`src/app/runtime.ts:104`（masterId）。

## 6. 第一步：先把上游跑通，再写第一行业务代码

按顺序做。任何一步不过就停下来报告，不要绕过去，也不要"顺手修一下上游"。

1. **确认上游 checkout 自身可构建**：在 `E:\dsh-superagent-prototype` 跑 `pnpm install && pnpm check`。
   失败就停。不要边修上游边写业务——那样会同时失去基线和你自己的改动。

2. **建独立 profile，装自己的包，绝不装进 `desktop`。**
   - 先确认本机怎么起第二个 profile（G0）。当前 `dsh` 不在 PATH，只有 `desktop` 一个 profile；`DSH_NODE_EXECUTABLE` 指向 `D:\deepseekharness\DeepSeek Harness.exe`，`DSH_INSTALL_DIR` 指向 asar 内的 `@deepseek-ai/dsh`。若只能通过桌面 app 操作且会碰 `desktop`，**停**，不要拿日常 profile 试。
   - 开发期用**本地路径安装**：`plugin_manager` 的 `install_bundle` 接受本地目录，**不是** npm 包名。
   - 装完用 `list_plugins` 确认 `include:` 处于启用态；`application: applied` 才算生效。
   - 不要手写 profile 里的 `package.json` 或 `cordis.patch.yml`——那是插件的**产物**。
   - 端口用 3083，不复用上游 3082：两份要能同时跑。

3. **按上游 `SETUP.md` 起服务，跑通一次完整 Ticket。**
   先用最简单的 Source 验证链路，不要一上来接 ESP32。

4. **确认三件事**：面板能打开；`observe` 模式下的 would-accept 记录可见；Executor 会话能起来并落一个目录。

5. **1–4 全过之后**，才开始第 2 节的三件事。

**开发循环**：改本地包 → 重新 `install_bundle` → 新会话里验证。没有热更新，别花时间找。

**未验证的假设不要写进代码注释当事实。** 已知未验证：第三方插件注册的 Router 工具是否被 `restrict` mask；第三方插件 `ctx.on('agent/created')` 是否可用；独立 profile 启动方式。

## 7. 决策记录

- **2026-11-25（v4）能力复核修正**：在上游 HEAD `8c32a9d` 上对 `src/**/*.ts`、`docs/*.md`、`tests/**/*.ts`、`scripts` 全量 grep `agenda|salience|worth|cooldown` 为 **0 命中**；`src/core/memory.ts` 为 **50 行 / 2,913 字节**，是 `MemoryRepositories implements Repositories` 的内存测试仓库。
  - 结论从"上游完全没有议程"修正为"**机制存在、内容缺失**"：`Policy.rules`、assessmentOutcome、observe/would_accept、attention、面板映射都已具备；缺的是事实、规则内容、冷却/安静时段与设备输入。
  - 因此议程不是 500–800 行子系统，而是规则文本 + `lastEmittedAt`，预算 0–100 行；总量从 3,000 降到 ≤2,000。
- **2026-11-25（v4）`directionAllowed` 边界**：`src/policy.ts:26-28` 要求 inferred accept 满足 `implementation_requested=true`、`target_basis!='undetermined'`、`requires_design_decision=false`；`:51` 不满足直接改 `directionUnsettled` ignore。只有 `src/app/tools/main.ts:97` 的 explicit route 绕过。
  - 决定：主动 Ticket 必须塑造成**可交付物**（清单/材料/文案），或走 `SourceContext.notify` 明确"不进 Ticket"；不允许为了提醒去改上游。
- **2026-11-25（v4）仓库形态**：上游 clone 已存在且只有一个提交；插件仓库 `E:\dsh-kairos` 用 `git init` 新建，HANDOFF 为首提交，不 clone 上游、不从 fork 派生。
- **2026-11-25（v3）**：放弃"把 Kairos 迁成 DSH 插件"和"重写一遍"，改为在上游做三个扩展；Kairos 只当领域知识库，74k 行形态会证明反命题。
- **2026-11-25（v3）**：`dsh-session-superagent`（npm 0.10.12）不作底座；仅可参考 `agent.followup()` 空闲注入 + 冷却限流。
- **契约缺口（待验证）**：`SourceKind`/`SourceHost` 不在包根导出（需 ~80 行结构类型）；Router 工具注册走 `ctx.orchestrator.masterId` + `ctx.on('agent/created')` + `agent.ctx.tools.register`，是否被 `restrict` mask 需第一天实测；若被 mask，唯一干净退路是上游 allow list 加行（违背"0 改上游"），否则放弃 Router 工具路径。

## 8. 待确认 → 已确认（v4）

- [x] **插件仓库位置**：上游 clone 在 `E:\dsh-superagent-prototype`；插件仓库 `E:\dsh-kairos` 用 `git init` 新建，HANDOFF 首提交。不从 `DEYIF/dsh-superagent-dyf` 派生，不在上游 clone 上直接改。
- [x] **profile 与端口**：新 profile `kairos` + 端口 `3083`。前置是 G0：先确认不碰 `desktop` 也能起；`dsh` 当前不在 PATH。若做不到，M1 不开工，先解决这一件事。
- [x] **ESP32 接入方式**：设备桥本地缓冲 + 设备 Source 轮询；输入走轮询，动作走 `SourceChannel.send`。`send` 只有 `sent/gone`，"播放结果未知"记 `sent` + ledger `unknown`，**不能 throw**（Outbox 会重试导致重复动作）；bridge 带幂等键。ESP32 是 M2 加分项，M1 用文件 bridge 测通同一路径。
- [x] **记忆写入通道**：Router Session 工具，只给 master agent，`record/list/cancel` 三个动作；不做自动提取的第二套模型；fact store 是投影，session log 是唯一真相；source watch 只读 fact store。工具 description 必须窄，避免 Router 把普通聊天都记下来。
- [x] **设备是否进入验收必选项**：前两个场景不依赖硬件；场景 1 的"输入"用文件/CLI 假设备产生同样事件；ESP32 是加分项，不是门槛。

## 9. 验证门（M1）

按顺序，任何一门不过就停并报告，不要跳。

- **G0 独立 profile**：确认如何创建/启动 `kairos` profile（3083），且不修改 `desktop`；`dsh` 不在 PATH 时从 `DSH_INSTALL_DIR`/桌面 app 找入口。做不到就停。
- **G1 上游可构建**：`E:\dsh-superagent-prototype` 跑 `pnpm install && pnpm check`；失败就停，不改上游。
- **G2 真 Executor 前置**：`gh` 在 PATH 且已认证 + 一个测试仓库，或确认 Router 的 Web 聊天入口可用；Feishu 可选。`gh` 当前缺失。
- **G3 配置**：memory Source 的 admission `unlistedUnaddressed=inferred`；accept mode 先 `observe`；一条 `memory-reminder` Rule；`deliverTo=file`。都在面板/配置里，不写 profile 的 `package.json`/`cordis.patch.yml`。
- **V0 hermetic**：`E:\dsh-kairos` 跑 `pnpm test`，不依赖 profile/gh/Feishu。断言：senderless Trigger stored；observe 下 Decision=ignore 且 `audit.would_accept=true`；auto 下 accept 建 Ticket；`channel.send` 写出文件；重复 due 不再发。
- **V1 live**：起 3083 → 面板确认 Source/admission → 对 Router 说"记住：明天 15:00 提醒我带伞" → 工具落库 → 把 `due_at` 改到 1 分钟后 → observe 看到 ignore + wouldAccept + 规则名 → 切 auto 再到期 → Ticket、Executor 会话目录、Worker 交付、文件 channel 一行 → Ticket ready/结束。
- **V2 负例**：Ticket live 时同 fact 再到期 → ignore（live ticket）；取消 fact → 不再发；5 分钟内重复 → ignore；Worker Session 没有 `kairos_*` 工具。

**验收证据**：`outbox.ndjson`、DSH session log、面板截图、`git -C E:\dsh-superagent-prototype status --porcelain` 为空、`git -C E:\dsh-kairos` 只有我们自己的提交。

**M1 最小改动文件**（全部新增，`E:\dsh-kairos`）：`package.json`、`tsdown.config.ts`、`cordis.patch.yml`、`src/index.ts`、`src/shared/source.ts`、`src/shared/keys.ts`、`src/facts/store.ts`、`src/kinds/memory.ts`、`src/tools/memory.ts`、`src/tools/register.ts`、`tests/memory.spec.ts`、`README.md`。M1 不写 `device.ts`/`bridge.ts`/`ledger.ts`（M2）。
