# Kairos

**把 DSH 变成会记事、会主动推进、也能在需要时感知现场的个人 Agent。**

领导在飞书上说一句「今天 15:00 开个会讨论一下Kairos的下一步技术路线」，Kairos 会建立记忆，并形成提醒与材料准备的主动服务。为了判断用户所处的环境是否适合语音播报提醒，Kairos 可以先请 ESP32 采集 5 帧画面和 5 秒录音，再决定发文字、播语音或两者同时发送。收到一条评审安排时，它还可以根据会议时间查找已有材料，或派 Worker 准备报告，再把文件交给你。

Kairos 是 DSH 的 Host 插件。Kairos 管理事件、主动服务、时间、感知和交付渠道。`dsh-superagent` 提供 Router 会话、任务准入、Ticket、Worker 与 Outbox。日常操作在 DSH 的 Router 会话完成，Kairos 面板可只读查看提醒、服务与忙碌时段。

## 当前能力

| 场景 | 当前行为 |
| --- | --- |
| 飞书与微信 | 飞书桥接收群聊或私聊文字，也能发送文字和文件。微信提供 `POST /message` 供外部适配器入站。 |
| 语音与感知 | ESP32 和可选的 Duet 语音前台把转写登记为 Observation，由 Router 理解和回应。ESP32 还支持显式抓拍、录音和多模态 Sense。 |
| 记忆与排程 | Event、ProactiveUnit 和 Fact 分别表示事件、该事件的服务集合和具体动作。排程使用绝对时间、用户本地日期或有来源证明的相对时间。 |
| 提醒与交付 | `direct` 直接提交 Outbox，`sense` 先感知再选渠道，`plan` 先由 Router 查看材料并决定后续动作。报告与附件默认私聊 owner，群交付需要明确批准。 |
| ESP32 固件 | 板载屏幕显示状态。触控滑条可调音量并保存档位，KAIROS 字标随设备姿态倾斜。播报支持板端人声打断。 |

## 架构

![Kairos 系统架构，入口、Router、MemoryGateway、Event → Unit → Fact 与投递出口](docs/architecture-cover.svg)

架构图也可独立使用。 [SVG 版](docs/architecture-cover.svg) · [16:9 PNG 版](docs/architecture-cover.png)

```text
飞书 / 微信 Inbox ──────────────┐
Duet / ESP32 语音 → Observation ├──▶ Router · DSH master Session
显式 Sense → Observation ───────┘            │
                                            ▼
                              MemoryGateway → Event → Unit → Fact
                                                            │
                                           watchMemory 检查 dueAt / availableAt
                                      ┌─────────────────────┼──────────────────────┐
                                      ▼                     ▼                      ▼
                                    direct                 sense                  plan
                                   直接通知         感知 → Router 选渠道      查找材料或建 Ticket
                                      │                     │                      │
                                      │                     │                 Worker / Report
                                      └─────────────────────┴──────────────────────┘
                                                            ▼
                                          DSH Outbox → 飞书 / ESP32 / Duet / 文件
```

- **Event** 保存同一件事的标题、时间、参与人、事实与链接。Router 用稳定的 `eventKey` 合并改期和补充消息。
- **ProactiveUnit** 与 Event 一对一，可为空。修改事件后，已有 Unit 进入 `stale`，到期执行和完工回投等待重审。Router 用稳定的 `serviceKey` 重建完整服务集合，或取消整个 Unit。
- **Fact** 是一个可调度动作，`notify` 提醒，`ticket` 申请 Worker 执行。计划改期保留服务身份，实际投递内容变化时更新版本。取消或改期会撤回仍在队列里的旧版提醒。
- **Observation** 保存画面或语音的结构化描述和本地媒体引用。Router 通过 `observationIds` 引用证据。`ReportStore` 按 `reportId` 维护报告版本。
- **DSH** 负责准入、Session、任务分派与 Outbox 重试。Fact 的 `done` 表示 Kairos 已提交这一步处理。要确认通知发送或设备播完，查看 Outbox 和设备回执。

### Router 写入口

| 工具 | 作用 |
| --- | --- |
| `kairos_memory_apply` | 初始化或更新 Event，提交完整 `services`，由 Unit 生成 Fact。空列表可用于只记一件事，也可以撤销尚未完成的旧服务。 |
| `kairos_event_upsert` | 写入事件并确保对应 Unit 存在，已有 Unit 进入重审状态。 |
| `kairos_unit_rebuild` / `kairos_unit_cancel` | 重建或取消事件的整个服务集合。 |
| `kairos_fact_link_event` | 将已有 Fact 归入 Event 和 Unit。历史裸 Fact 也在启动时幂等迁移。 |
| `kairos_fact_deliver` | 到期决策后选择文字、语音或两者，也可附报告。 |
| `kairos_work_request` | 为已有 Event/Unit 生成到期的 Ticket Fact，交给上游准入流程。 |
| `kairos_availability_set` / `kairos_availability_next` | 写入忙碌起止时间，或计算下一个可用时刻。 |

上游扩展、模块入口与回归命令见 [开发交接](HANDOFF.md)。

## 时间、忙碌与到期通知

Router 从原话提取时间意图，Kairos 代码负责计算。飞书桥读取消息自身的创建时刻，微信适配器可随原消息提供时间。ESP32 网关在话轮开始时记录时间，兼容的 Duet 网关在语音活动检测时记录时间并关联对应转写。Router 按条拿到来源 ID、时间和用户 IANA 时区。ASR 耗时、积压消息和重试都沿用原锚点。

| 表达 | Router 工具参数 |
| --- | --- |
| 「五分钟后」 | `after_source`，填写 `minutes` 与该条消息或 Observation 的 `origin` |
| 「明天 09:00」 | `source_calendar`，从来源的本地日期加 1 天，再换算指定钟点 |
| 「2026 年 12 月 8 日上午九点」 | `calendar`，按给定或配置的用户时区计算 |
| 「会前十分钟」 | 服务的 `dueIntent` 使用 `before_event`，以事件时间为准 |
| 已知绝对时刻 | ISO 8601，包含 `Z` 或 UTC 偏移 |

Event 和服务分别通过 `timeIntent` 与 `dueIntent` 接收结构化时间。一条 09:55:01.507 发出的「五分钟后提醒我去喝水」，计划时间为同一时区的 10:00:01.507。持久化记录保留 UTC、用户时区和可核验的来源。缺少来源时刻或遇到夏令时钟点歧义时，需要先澄清再创建相应排程。

事件发生时间为 `Event.time`，服务原定时间为 `Fact.dueAt`。普通服务遇到忙碌区间时，把可执行时间记到 `availableAt`，默认在忙碌结束后留 10 分钟。准点要求通过 `timing: hard` 表达，可直接按原定时间进入通知或决策流程。发送到可能排队的渠道时，自动文案带绝对时间，用户指定的逐字播报可用 `speechMode: verbatim`。

### 两条可复现的提醒路径

1. **飞书普通文字提醒。** 在已放行的飞书会话发「五分钟后提醒我去喝水」。Router 创建普通优先级、`direct` 的提醒，到点由 Outbox 发回原飞书会话。可在面板检查 `dueAt`，在该会话核对实际消息。
2. **ESP32 到期感知。** 确认设备在线，在 Router 说「一分钟后提醒我去彩排。到点先用 ESP32 感知，再让板子把提醒说出来」。到期后跟踪 `kairos_device_sense` 和 `kairos_fact_deliver`，检查采集的媒体和板端 `played` 回执。自主模式关闭时仍可执行这条按需链路。 [ESP32 演示与诊断](docs/ESP32-DEMO.md)

### 会议报告从哪里来

例如 14:00 收到「16:00 开评审，还缺报告」，Router 合并到同一 Event，给 Unit 安排提醒与材料服务。若材料服务原定 14:50、用户忙到 15:00，默认从 15:10 进入 `plan`。Router 用 `kairos_workspace_search` 找已完成文件，有合适材料就记录报告版本并投递。需要补做时，`kairos_work_request` 提交到 DSH，按 Source Policy/Eval 决定是否建 Ticket，Worker 完成后附件暂存到 `dataDir/work/kairos-results/<ticketId>` 并交给飞书桥。用户反馈可沿同一个 `reportId` 更新报告。 [三条演示路径](docs/DEMO-SCRIPT.md)

`owner_private` 需要配置 owner 飞书 `open_id` 或已知的私聊 `chat_id`。`origin_thread` 用于普通提醒的原会话，`owner_approved_group` 用于明确批准的群交付。

## 快速开始

1. 准备 Node.js `^22.19 || >=24`、pnpm、DSH `>=0.2.1-alpha.2 <0.3.0` 和本机 `dsh-superagent`。在 Kairos 仓库根目录安装依赖并构建。

   ```powershell
   pnpm install
   pnpm build
   ```

2. 将上游源码放到同级 `dsh-superagent-prototype` 目录，在该目录运行 `pnpm install` 和 `pnpm build`。首次安装时用 DSH 的 Web 模板创建独立的 `kairos` profile，再从 Kairos 仓库根目录安装两个本地 bundle。已有同名 profile 时，从安装 bundle 开始。 [上游源码与部署入口](https://github.com/deepseek-ai/dsh-superagent-prototype)

   ```powershell
   # 仅在首次创建 kairos profile 时执行
   dsh kairos --from-default-profile web --dump-config | Out-Null

   $superagentPath = (Resolve-Path ..\dsh-superagent-prototype).Path
   dsh plugin --profile kairos add "link:$superagentPath"
   dsh plugin --profile kairos add "link:$((Get-Location).Path)"
   ```

   在 profile 的 `cordis.patch.yml` 中配置 Web 端口、SuperAgent 的 `stateDir`、Kairos 的 `dataDir`、`configDir`、`timeZone` 和模型。将 `scripts/kairos.config.json` 中的仓库、运行时、数据路径和端口改成本机值。接入飞书时给 `lark-cli` 配置 bot 并放行目标会话。验证主动工单时启用 `kairos-memory` 和对应的 Source Policy/Eval。 [profile 装配与联调](HANDOFF.md#构建与装配)

3. Windows 从仓库根目录注册手动启动的计划任务，再启动服务。

   ```powershell
   .\scripts\kairos.cmd install
   .\scripts\kairos.cmd start
   .\scripts\kairos.cmd status
   ```

   从 `status` 打印的本机入口打开 DSH，选中该 profile 的 Router 会话。`logs` 查看 supervisor 日志，`stop` 停止任务。更新 Host 后先构建，再重启加载新 bundle。

4. 如需 ESP32，先准备热点网关的证书和设备 token，再从固件的 `main/kairos_secrets.h.example` 创建本地 `main/kairos_secrets.h`。用 ESP-IDF 5.4.5 构建，确认板子串口再烧录。启动服务后，`/health` 的 `connected: true` 表示设备已握手。 [热点网关初始化](#首次接入-esp32) · [固件配置与烧录](firmware/lckfb-szpi-idf-minimal/README.md) · [板端复验](docs/ESP32-DEMO.md)

### 首次接入 ESP32

使用 Windows 的 2.4 GHz 热点，将 `esp32GatewayHost` 设为热点网卡的 IPv4 地址。首次部署时，用同一地址生成自签名证书，在配置中的 `dataDir/device-gateway/` 保存证书、私钥和随机 token。以下命令需要 OpenSSL 1.1.1 或更新版本，并从 Kairos 仓库根目录运行。

```powershell
$cfg = Get-Content .\scripts\kairos.config.json -Raw | ConvertFrom-Json
$gatewayHost = $cfg.esp32GatewayHost
$gatewayDir = Join-Path $cfg.dataDir 'device-gateway'
$null = New-Item -ItemType Directory -Force -Path $gatewayDir
openssl req -config NUL -x509 -newkey rsa:2048 -nodes -days 365 -sha256 `
  -subj "/CN=$gatewayHost" -addext "subjectAltName=IP:$gatewayHost" `
  -keyout (Join-Path $gatewayDir 'server.key.pem') `
  -out (Join-Path $gatewayDir 'server.cert.pem')
if ($LASTEXITCODE -ne 0) { throw '生成设备网关证书失败' }
$tokenBytes = [byte[]]::new(32)
$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
try { $rng.GetBytes($tokenBytes) } finally { $rng.Dispose() }
[Convert]::ToBase64String($tokenBytes) |
  Set-Content -Encoding ascii (Join-Path $gatewayDir 'device.token')
```

板端配置填热点 SSID、密码、`wss://<热点 IP>:8791/device`，以及 `device.token` 和 `server.cert.pem` 的内容。WSS 端口使用 `esp32GatewayPort` 的实际配置。网关使用 `server.key.pem`，固件只需要公有的 PEM 证书。已有设备沿用已配置的证书与 token。

### 配置入口

| 位置 | 配置 |
| --- | --- |
| DSH 插件设置或 profile 的 `cordis.patch.yml` | `dataDir`、`configDir`、`timeZone`（默认 `Asia/Hong_Kong`）、`workspaceDir`、`voiceMaxChars`、`principalName`、`feishuUserId`、`feishuChatId` |
| 同一插件设置 | `vlmUrl` / `vlmModel`、`asrUrl` / `asrModel`。视觉可用兼容端点，例如 `qwen3-vl-plus`，音频可用 `qwen3-asr-flash` 或兼容的转写端点。 |
| `scripts/kairos.config.json` | `serverPort`（默认 3083）、`bridgePort`（8788）、`feishuAllowedChats`、`voiceGatewayEnabled` / `voiceGatewayDir` / `voiceGatewayPort`（3080）。 |
| 同一 supervisor 配置 | `esp32BridgeEnabled`、`esp32BridgePort`（本机 HTTP 8790）、`esp32GatewayHost` / `esp32GatewayPort`（热点 WSS 8791），以及 `esp32TtsBackend`、`esp32QwenTtsRegion`、`esp32QwenTtsVoice`。 |

模型密钥由环境变量 `KAIROS_VLM_API_KEY`、`KAIROS_ASR_API_KEY`、`KAIROS_TTS_API_KEY` 提供。设备 token 与固定证书另存于 `dataDir/device-gateway/`。`dataDir` 保存状态、媒体与运行日志，`configDir` 保存可编辑的 prompt、工具说明和记忆规则。Windows 默认分别取 `%LOCALAPPDATA%\Kairos\data` 和 `%APPDATA%\Kairos\config`，可将后者指向仓库内的 `config/`。

### Duet 语音前台（可选）

Duet 的浏览器或桌面前台通过 DSH 语音代理连接本地 gateway。`dsh-duet` 与 adapter 装入同一个 Kairos profile，普通转写由 `kairosVoice.accept` 保存为 Observation 并排队唤醒 Router。Router 用 `kairos_duet_say` 经 Duet Channel 回复，也可把到期服务明确投给该 Channel。带 `reply_to` 的工单追问答复由 adapter 交给原 Ticket。

Supervisor 通过兼容层为匹配的 Duet gateway 补充本地语音活动检测的时间锚点。网关版本不匹配或转写无法关联原话轮时，时间保留未知，其他语音能力仍可使用。 [Duet 时间接入](HANDOFF.md#从来源到时间)

## ESP32 设备与语音

ESP32-S3 通过 WSS 主动连接 Windows 热点上的设备网关。上电默认 `OFF / ONLINE`，GPIO0 短按切换自主交互。关闭自主模式时，主机仍可调用抓拍、录音和播报。播报期间的人声打断由板端 AFE 检测并停止播放，后续的 ASR、Router 回答和新一轮播报按话轮处理。

- **屏幕与触控。** ST7789 状态页的 FT6336 滑条支持 0–100% 音量，首次使用默认 75%。松手后写入 NVS，重启恢复上次音量。QMI8658 驱动左上角白色 KAIROS 字标和绿底一起随设备姿态倾斜，放稳后回正。
- **合成后端。** 默认 `windows` 使用本机 SAPI。配置 `qwen` 后由网关把 Qwen 实时音频转为 16 kHz 单声道 Opus 帧送上板。开播前合成失败可回退 SAPI，开始播放后沿用当前播放 ID 收尾。选择与凭据匹配的 `esp32QwenTtsRegion`，设置 `KAIROS_TTS_API_KEY`，重启后查看 `/health` 的 `ttsBackend`。 [Qwen 配置和复验](docs/ESP32-DEMO.md#qwen-实时合成对照)
- **麦克风。** 默认 `MR` 为单麦加回声参考。可用 `-D KAIROS_DUAL_MIC=ON` 构建 `MMR` 对照固件，让两个板载麦克风和播放参考进入 AFE。新版双麦的误打断、漏打断和停声延迟仍待实机对照。 [MR / MMR 构建与验收](firmware/lckfb-szpi-idf-minimal/README.md#dual-microphone-comparison)

已在默认 MR 真机上复验触控存档、字标方向、`OFF / ONLINE` 下按需感知与长播报并发，以及 ESP32 转写唤醒 Router 后向同一话轮播放回复。Qwen 合成已有一次独立真机回执。逐次证据和后续对照在 [阶段性总结](STAGE-SUMMARY.md) 和 [开发交接](HANDOFF.md)。

### 本地接口

| 接口 | 用途 |
| --- | --- |
| `GET http://127.0.0.1:8790/health` | 查看网关、设备在线状态、外设能力及 TTS 后端。 |
| 网关 `POST /say` | 发送文字播报，等待设备播放回执。 |
| 网关 `POST /sense` | 一次按需采集，目标为 5 帧和 5 秒录音。 |
| 网关 `POST /camera/snapshot`、`POST /listen` | 独立抓拍和录音。 |
| DSH `POST /kairos/api/esp32/event` | 显式提交设备事件，如 `{"action":"sense"}`。 |
| DSH `POST /kairos/api/esp32/utterance` | 网关带设备 token 提交话轮、源时间和 WAV，Host 保存转写证据后唤醒 Router。 |

## 开发与测试

完整测试使用同级目录 `../dsh-superagent-prototype/src` 的真实上游 Engine。准备依赖后，在本仓库执行下面的检查。 [开发交接](HANDOFF.md#构建与装配)

```powershell
pnpm check
node --check client.js
node --check scripts/feishu-bridge.mjs
node --check scripts/wechat-bridge.mjs
node --check scripts/esp32-device-gateway.mjs
```

`pnpm check` 依次运行构建、类型检查和 Vitest。Host 入口为 `src/index.ts`，产物为 `lib/index.js`。`client.js` 是只读 DSH 面板；`config/` 是可编辑模板；`scripts/` 管理部署和桥接；`firmware/lckfb-szpi-idf-minimal/` 是板端源码。真实设备验收区分网关合成、音频下发、板端 `played` 和听到声音。持续音视频感知、唤醒词、长期声学稳定性和公网接入仍属后续工作。 [后续方向](docs/FUTURE-WORK.md)

### 归档与回滚

切换配置或迁移状态前可打快照。归档会短暂停止服务，保存运行数据、宿主状态、配置与关联 Session 副本，生成可校验的 manifest。恢复时会隔离当前目录，再还原运行数据、宿主状态及配置，Session 副本留作单独检查。 [归档与回滚说明](docs/MEMORY-ARCHIVE.md)

```powershell
.\scripts\kairos.cmd archive before-migration
.\scripts\kairos.cmd verify-archive "<snapshot-directory>"
.\scripts\kairos.cmd restore "<snapshot-directory>"
```
