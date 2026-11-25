# dsh-kairos

Kairos Personal 的 M1 实现：把「长期记忆事实」做成一个 DSH Source，让上游
`dsh-superagent` 的 Policy / Eval / observe-would-accept / Ticket / Worker / Channel
链路自己跑起来。

**目标不是再造一个 agent runtime，而是用最少的代码证明：开源 harness + 插件
可以做出 7x24 主动服务的个人 Agent。** 上游 `src/` 改动 0 行；本仓库只有 7 个
源文件（665 行生产）+ 1 个测试文件（270 行）。

## 它做什么

- `kairos-memory` Source：从 `FactStore` 读到期事实；`delivery='ticket'`（默认）
  产生 senderless Trigger，`delivery='notify'` 直接发纯提醒。
- `FactStore`：存在 `SourceContext.state`（同一 SQLite），字段含 `dueAt`、
  `status`、`delivery`、`lastEmittedAt`、`emissions`；5 分钟内失败不重试。
- Router 工具（只装在 master）：
  - `kairos_fact_record` 记录一条事实，`delivery` 选 `ticket` 或 `notify`；
  - `kairos_fact_list` 列出事实；
  - `kairos_fact_cancel` 取消事实。
- 纯提醒路径：`delivery='notify'` 的事实到期时，`notifyFact` 直接
  `ctx.notify({kind:'notice'})`，**不调用 `ctx.receive`、不进入 Policy/Eval、
  不创建 Ticket**；稳定 message ID + `kairos-memory:notified:<factId>` 保证
  重启/Outbox 重试最多发一次。
- 文件 Channel：把结果按 `message.id` 的 SHA-1 写成
  `<stateDir>/kairos-outbox/<hash>.json`，`wx` 幂等；用于本地 demo / 假设备桥。
- 结果回退：Ticket `completed` 后，Source 自己把
  `assignments.at(-1).report.summary` 作为 `kind:'reply'` 通知投递到 origin
  Channel（幂等键 `kairos-memory:delivered:<ticketId>`）。

## 安装（Windows 实测）

前置：DSH 入口 `D:\deepseekharness\resources\runtime\cli\bin\dsh.cmd`；上游 clone
`E:\dsh-superagent-prototype`；profile `kairos` 已用
`dsh --profile kairos --from-default-profile web --dump-config` 创建。

```powershell
cd E:\dsh-kairos
pnpm install
pnpm check

# 装进 kairos profile（自动追加 dsh.profile.bundles，不要手写 manifest）
& 'D:\deepseekharness\resources\runtime\cli\bin\dsh.cmd' plugin --profile kairos add E:\dsh-kairos

# Windows 兼容 shim：上游 build 后对 lib/ 打 4 处运行环境补丁；上游 src/ 不动
cd E:\dsh-superagent-prototype; pnpm build
cd E:\dsh-kairos; node scripts/windows-portability.mjs E:\dsh-superagent-prototype

# 启动（从 C:\ 启动，PATH 前置 Git 的 usr/bin 以提供 env/sh）
$env:PATH='D:\Git\usr\bin;'+$env:PATH
& 'D:\deepseekharness\resources\runtime\cli\bin\dsh.cmd' --profile kairos --no-open
```

profile 的 `C:\Users\deyif\.dsh\profiles\kairos\cordis.patch.yml` 需要：

```yaml
- id: webserver
  config:
    host: 127.0.0.1
    port: 3083
- id: dsh-superagent
  config:
    stateDir: '//?/C:/Users/deyif/.dsh/state/kairos'
```

`//?/` 不是噱头：上游 schema 要求 `/^\//`，而 `dsh-workspace` 在 win32 又要求
workspace root 不是 `/`；`C:\...` 和 `/Users/...` 各挂一边，extended 路径是唯一
同时满足的形式。详见 `HANDOFF.md` §9。

## 配置（面板或 REST）

1. 在 Sources 里启用 `kairos-memory`。纯提醒（`delivery='notify'`）只需要这一步。
2. 要让 `delivery='ticket'` 的事实成为主动候选，再给 Policy 加一行 admission：
   `memory` 行的 `unlistedUnaddressed = inferred`（默认 `ignore` 会让
   `machineGate` 直接 `admission_ignored`，候选卡都不会出现）。
3. 加一条规则，例如：
   `memory-due`: “A recorded long-term memory fact is due; produce a concrete
   deliverable in the task directory, not merely a reminder.”
4. 先 `eval.mode = observe`：Decision 应显示 `ignore` + `wouldAccept`；
   再切 `auto` 才会真正接单。

## 验证

```powershell
# 健康
curl.exe -s -b cookie.txt -H "x-orchestrator-request: 1" http://127.0.0.1:3083/orchestrator/api/state

# 决策
curl.exe -s -b cookie.txt -H "x-orchestrator-request: 1" http://127.0.0.1:3083/orchestrator/api/decisions
```

V1 实测证据：Ticket `8bb1aa2ba740fb9f9886d28c93a6923a`，Worker 产物
`C:\Users\deyif\.dsh\state\kairos\work\water-purchase-list-8bb1aa2ba740`
（`.md` + `.xlsx`），文件 Channel
`C:\Users\deyif\.dsh\state\kairos\kairos-outbox\c32b6be74225fd96ead19e6e2d21c5b642f144df.json`。
重启后不重复投递。

纯提醒实测（v8）：事实 `notify-live-1`（`delivery='notify'`）到期后，outbox
出现 `kairos-reminder:notify-live-1` 的 `kind:'notice'`；`trigger` 与 `ticket`
表均为 0 行，证明没有进入 Policy/Eval/Ticket。测试事实与测试 outbox 已清理；
合同提醒 `5c41fa51-...` 与季度报告提醒 `quarterly-report-20261202` 已迁移为
`delivery='notify'`，分别于 2026-11-26 15:00 HKT、2026-12-01 09:00 HKT 直接提醒。

## 边界

- Router 工具已在 master 会话真实调用一次（`kairos_fact_record` → `{"ok":true}`
  → 事实 `5c41fa51-...`）；`delivery='notify'` 是 v8 新增，尚未在 master 会话
  重新走一次工具调用，但 hermetic 测试覆盖了 `record` 参数与 Source 直发路径。
- 纯提醒（`notify`）**故意绕过 Policy/Eval/attention**：它不产生 Mandate，也不
  在决策面板留下 would-accept 记录；这是提醒，不是工作。需要审计的主动工作仍
  必须走 `ticket`。
- `ticket` 路径仍受 `directionAllowed` 限制：没有可交付物的 inferred 候选会被
  ignore。`notify` 路径不受此限制。
- 冷却/安静时段只记录了 `lastEmittedAt`，尚未阻止投递。
- V2 已有 hermetic 覆盖；live 已验证：同一需求在 Ticket live 时再到期 → `ignore`（`memory-due` matched:false），到期前取消的 fact → 无 Trigger。跨人/跨 Thread 的冷却仍未实现。
- Worker 停止时 `overview` 会报 `AggregateError: Stopping the background work ... failed`；
  Ticket 与交付物已完成，属清理噪声。
- 本 demo 的 `gh` 是本地 fake（`stateDir\bin\gh.exe`），只证明链路，不证明真实
  GitHub 凭证。

## 文件

| 文件 | 作用 |
|---|---|
| `src/contracts.ts` | 上游结构的本地类型，无运行时依赖 |
| `src/facts.ts` | `FactStore`（KV 前缀 `kairos-memory:fact:`） |
| `src/channel.ts` | 文件 Outbox（SHA-1 + `wx`） |
| `src/kind.ts` | `kairos-memory` SourceKind、admission row、channel |
| `src/source.ts` | watch 循环、senderless Trigger、`emitFact`、`notifyFact`、`deliverCompleted` |
| `src/tools.ts` | Router 工具，只装 master |
| `src/index.ts` | bundle 入口，`inject=['orchestrator','agents']` |
| `tests/memory.spec.ts` | 14 个 hermetic 测试 |
| `scripts/windows-portability.mjs` | 上游构建产物的 4 处 Windows shim |
