# Kairos

[English](README.md) | 中文

**把 DeepSeek Harness（DSH）变成一个“看得见、听得清、随时可插话、能后台派工干重活”的全双工多模态个人陪伴 Agent。**

Kairos 将端侧全双工多模态前台（**ESP32-S3 + Qwen Omni 实时音视频**）、通用主动陪伴引擎（**`DuplexRuntime`**）与 **DeepSeek Harness（DSH）SuperAgent** 融为一体。你在桌前面对的始终是同一个活生生的 Agent：随时自然打断、举起实物或纸面题目实时问答、约 22ms 将深度调研或编码任务异步交给 DSH 后台 Worker 执行且不阻塞前台聊天，并与飞书群聊/私聊自动打通形成闭环。

---

## 系统架构全景

![Kairos Duplex × DeepSeek Harness 架构图](docs/architecture-cover.svg)

### 端到端数据流

```mermaid
flowchart LR
  Feishu["飞书群聊 / 私聊<br/>(自然语言约定与私发复盘)"]
  ESP32["ESP32-S3 桌面终端<br/>(USB 直连或 TLS WS · Opus + 2FPS 画面 + LCD)"]
  GW["ESP32 设备网关 (:8796)<br/>(Qwen Omni 实时会话 · 随时打断 · 前台工具)"]
  RT["Kairos Duplex Runtime (:3194)<br/>(RunControl · RunVision · RunCompanion · HarnessBridge)"]
  DSH["DSH SuperAgent Host (:3193)<br/>(显式 Trigger → Router → Ticket → Worker)"]

  Feishu <-->|"feishu-bridge (:8898)"| RT
  ESP32 <-->|"USB 中继 / TLS WS"| GW
  GW <-->|"/utterance · /harness · /run · /say"| RT
  RT -->|"kairos-esp32 Trigger (explicit)"| DSH
  DSH -->|"Worker 完成总结与遥测"| RT
  RT -->|"语音播报 / 主人私信"| GW
```

---

## 核心能力

| 模块 | Kairos 能力说明 |
| --- | --- |
| **全双工实时语音与视觉** | ESP32-S3 与 Qwen Omni 实时通道（`scripts/esp32-device-gateway.mjs`、`scripts/qwen-omni-realtime.mjs`）双向传输 24 kbps Opus 音频与 2 FPS JPEG 画面；内置云端语义 VAD（`semantic_vad_ec`）、900ms 停顿窗、随时打断（Barge-in）、外部 `/say` 回声隔离及 `<tts>` 逐字朗读约束。 |
| **Omni → DSH 通用委托桥** | 前台工具 `ask_harness`（`scripts/duplex-tools.mjs`）在约 22ms 内将重度调研、代码/文件分析或多步骤任务交给 `HarnessBridge`（`src/harness-bridge.ts`），投递显式 `kairos-esp32` Trigger 触发 **DSH Router → Ticket → 独立 Worker**，同时更新 ESP32 屏幕状态（`THINKING...` / `WORKING...`），完成后自动语音播报结论。 |
| **通用主动陪伴引擎** | `DuplexRuntime`（`src/duplex-runtime.ts`）基于 SQLite 管理长期约定、暂停/恢复精准计时、视觉目标守望（`src/run-vision.ts`）与客观复盘报告（`src/run-report.ts`），可泛化到学习、练琴、做饭、健身、写作等任意持续性活动。 |
| **可热加载的活人感人设** | [`config/KAIROS_PERSONA.md`](config/KAIROS_PERSONA.md)（由 `src/run-companion.ts` 监听 `mtime` 自动热加载）定义 Kairos 的性格与主动情绪价值（阶段鼓劲、持续稳定表扬、刷新个人最长记录恭喜），保存即生效，无需重启。 |
| **飞书群聊与私聊闭环** | `scripts/feishu-bridge.mjs` 支持多群监听与群内昵称解析（`chat.nickname.get` → `nicknames.json` → `chat.members.get`）；群内自然语言即可形成/修订约定，结束后私发摘要给对应发起人，语音发起的个人任务默认私发给绑定设备主人。 |
| **USB / Wi-Fi 双模 ESP32-S3 固件** | `firmware/lckfb-szpi-idf-minimal/` 同时支持 **USB 串口高速全双工直连**（`scripts/duplex_usb.py` + `device_usb.c`，免 Wi-Fi 即插即用）与 **Wi-Fi / 局域网热点 / 公网 TLS 穿透**（`wss://<host>:<port>/device`、NVS 多热点记忆、长按 `BOOT` 3 秒 `Kairos-Setup` 网页配网及按需 MJPEG 预览）。 |
| **经典记忆、Memo-RSI 与活体架构** | 完整保留 `Event` → `ProactiveUnit` → `Fact` 结构化记忆、`EmergentServices`（`src/emergent-services.ts`）、可选 `Memo-RSI` Python 伴生服务（`services/memo-rsi-service/`）及活体架构与记忆点云面板（`scripts/status/`，`:3084/architecture`）。 |

---

## 仓库目录结构

```text
├── config/
│   ├── KAIROS_PERSONA.md          # 可热加载的人设与情绪价值陪伴模板
│   ├── duplex.html                # Kairos 实时工作台面板 (:3194)
│   ├── kairos-memory-rules.md     # 记忆与主动交付规则
│   └── prompts/                   # 实时语音前台与工具提示词
├── firmware/
│   └── lckfb-szpi-idf-minimal/    # ESP-IDF 5.4.5 固件（USB 全双工、TLS WS、Opus、LCD、Wi-Fi 配网）
├── scripts/
│   ├── duplex.ps1                 # 全双工一键启动脚本（网关 + USB 中继 + DSH Host + 飞书桥）
│   ├── duplex_usb.py              # ESP32-S3 USB 串口高速二进制中继
│   ├── esp32-device-gateway.mjs   # 全双工设备网关、Qwen Omni 会话、前台工具与 TTS 朗读器
│   ├── duplex-tools.mjs           # 前台工具（ask_harness、control_run、get_weather、inspect_view）
│   ├── feishu-bridge.mjs          # 飞书群聊/私聊桥接与群昵称解析
│   ├── kairos.cmd / kairos.ps1    # 经典 Windows Supervisor 与初始化向导
│   ├── esp32-cert-gen.ps1         # 多 SAN TLS 证书与 Bearer Token 签发脚本
│   ├── chmlfrp-setup.ps1          # 可选公网 L4 TCP 穿透助手
│   ├── export-release.ps1         # 开源发布目录导出脚本
│   ├── privacy-audit.mjs          # 隐私、密钥与本机路径泄漏审计门禁
│   └── status/                    # 状态面板与活体架构/记忆点云视图 (:3084)
├── src/
│   ├── index.ts                   # DSH Host 插件入口
│   ├── duplex-runtime.ts          # 全双工运行时（伴学/活动控制、视觉、陪伴、Harness 桥接）
│   ├── harness-bridge.ts          # Omni → DSH 显式 Trigger / Worker 通用桥接
│   ├── run-control.ts             # SQLite 场次生命周期、暂停/恢复精准计时与语音调度
│   ├── run-companion.ts           # 阶段鼓劲、持续稳定表扬与刷新个人记录引擎
│   ├── run-vision.ts              # 持续视觉目标观察与视野遮挡冷却检测
│   ├── run-planner.ts / report.ts # 后台约定解析与客观复盘报告生成
│   ├── esp32-kind.ts              # kairos-esp32 SourceKind（作用域与 Outbox 通道）
│   └── emergent-services.ts       # 经典 Event/Unit/Fact 记忆与涌现工作流
├── services/
│   └── memo-rsi-service/          # 可选 Python FastAPI（Memo-Pro-Agent × SCOPE 双环 RSI）
└── tests/                         # Vitest 与 Python 回归测试套件
```

---

## 快速开始（Windows）

### 环境准备

- **Windows 10/11**（PowerShell 5.1+）
- **Node.js** `^22.19 || >=24` 与 **pnpm**
- **Python** `>=3.11`（用于 `duplex_usb.py` 及可选 `services/memo-rsi-service`）
- **Git** 与 **DeepSeek Harness (DSH)** `>=0.2.1-alpha.2 <0.3.0`

### 1. 克隆仓库并初始化

```powershell
git clone https://github.com/DEYIF/dsh-kairos.git
cd dsh-kairos
.\scripts\kairos.cmd init
```

初始化向导（`scripts/setup.ps1`）会自动安装依赖、构建 `lib/index.js`、克隆并打补丁构建同级 `../dsh-superagent-prototype`、生成 `.env` 与 `scripts/kairos.config.json` 并链接本地 DSH profile。

> **无密钥离线体验**：在 `init` 提示输入 `DASHSCOPE_API_KEY` 时直接回车，Memo-RSI 会自动以内置确定性 `fake` 后端运行。

### 2. 模式 A · 全双工模式（推荐：实时语音/视觉 + 陪伴 + DSH Router/Worker）

配置好 `KAIROS_VLM_API_KEY`（或在 `.env` 中配置 `DASHSCOPE_API_KEY`）后，直接运行：

```powershell
.\scripts\duplex.ps1 start
```

`duplex.ps1` 会自动完成：
1. 拉起 **ESP32 设备网关**（`:8796`），若存在 `<Root>\usb.json` 则自动启动 **USB 串口中继**（`duplex_usb.py`）。
2. 拉起隔离的 **DSH SuperAgent Host**（`:3193`）与 **Kairos 实时工作台**（`:3194`），并自动将 `kairos-esp32` 写入 DSH 策略白名单，确保语音委托可直接走通 **Router → Ticket → Worker**。
3. 启动 **飞书消息桥**（`:8898`）。
4. 在终端直接打印可直接点击的 **DSH 完整界面（含访问 Token）** 与 **Kairos 实时工作台**（`http://127.0.0.1:3194/`）地址。

查看状态与停止服务：

```powershell
.\scripts\duplex.ps1 status
.\scripts\duplex.ps1 stop
```

### 3. 模式 B · 经典 Supervisor 模式（含可选 Memo-RSI 与活体架构视图）

```powershell
.\scripts\kairos.cmd doctor
.\scripts\kairos.cmd install
.\scripts\kairos.cmd start
.\scripts\kairos.cmd status
.\scripts\kairos.cmd status-ui   # http://127.0.0.1:3084/ 与 /architecture
```

需要停止时运行 `.\scripts\kairos.cmd stop`。

---

## 自定义人设与情绪价值话术

直接编辑 [`config/KAIROS_PERSONA.md`](config/KAIROS_PERSONA.md)，即可自由修改 Kairos 的性格、口吻，或补充你自己的阶段鼓劲、持续表扬、破纪录恭喜参考句。`RunCompanion` 会根据文件修改时间**自动热加载，保存即生效，无需重启服务**。

---

## 硬件与飞书接入

### 1. ESP32-S3 桌面终端（`firmware/lckfb-szpi-idf-minimal/`）

同一套 ESP-IDF 5.4.5 固件同时支持两种连接方式：

- **方式 A · USB 串口高速直连（免配网、最低延迟）**：
  使用 `idf.py -C firmware\lckfb-szpi-idf-minimal -p <COMx> build flash` 烧录固件，在 `<Root>\usb.json` 绑定板子串口后运行 `.\scripts\duplex.ps1 start` 即可通过 USB 直接跑通 Opus 全双工语音、2 FPS 视频流与 LCD 实时状态显示（`THINKING...` / `WORKING...`）。
- **方式 B · Wi-Fi / 局域网热点 / 公网 L4 TCP 穿透（`wss://<host>:<port>/device`）**：
  1. 一键签发多 SAN TLS 证书与 32 字节 Bearer Token：
     ```powershell
     .\scripts\esp32-cert-gen.ps1 -PublicHost <穿透域名或局域网IP> -PublicPort <端口>
     ```
  2. 复制 `firmware/lckfb-szpi-idf-minimal/main/kairos_secrets.h.example` 为 `main/kairos_secrets.h`，粘贴生成的宏与默认 2.4 GHz Wi-Fi 后烧录。
  3. **外出免重刷换网**：NVS 记忆最多 4 组 Wi-Fi；长按 `BOOT`（`GPIO0`）3 秒开启 `Kairos-Setup` 网页配网热点（`http://192.168.4.1`）；短按 `BOOT` 切换主动模式（`OFF` / `ON`）。
  4. **按需 MJPEG 画面预览**：在 `http://127.0.0.1:3084/` 点击实时预览或访问 `GET http://127.0.0.1:<esp32BridgePort>/camera/stream?fps=12&quality=60`。

### 2. 飞书消息桥

1. 本机安装并登录 `lark-cli`。
2. 在 `scripts/kairos.config.json` 配置 `feishuAllowedChats`，并在 DSH profile 的 `cordis.patch.yml` 中填写设备绑定主人的 `feishuUserId`（`ou_...`）。
3. 语音发起的个人需求与报告默认私发给绑定主人；飞书群内他人发起的需求，结束后自动私发给对应的需求发起人。

---

## 开发、测试与发布审计

```powershell
# TypeScript 构建、类型检查与全量 Vitest 测试
# 自动按 $env:DSH_SUPERAGENT_ROOT、../dsh-superagent-prototype 或 ../dsh-superagent-rsi 解析上游
pnpm check

# Python Memo-RSI 伴生服务测试
.\services\memo-rsi-service\.venv\Scripts\python.exe -m pytest services\memo-rsi-service\tests

# 导出干净的开源目录并运行隐私/敏感信息扫描门禁
.\scripts\export-release.ps1 -TargetDir .tmp-release-audit
node .\scripts\privacy-audit.mjs .tmp-release-audit
```

---

## 开源协议与第三方声明

- **Kairos** 本体采用 [MIT License](LICENSE) 开源。
- 上游依赖 [`dsh-superagent-prototype`](https://github.com/deepseek-ai/dsh-superagent-prototype) 与 [`SCOPE`](https://github.com/JarvisPei/SCOPE)（`scope-optimizer`）均采用 **MIT** 协议。
- 可选的 Memo-RSI 记忆服务在安装时会动态拉取 [`facebookresearch/Memo-Pro-Agent`](https://github.com/facebookresearch/Memo-Pro-Agent)，该库采用 **CC-BY-NC-4.0（非商业性使用）** 协议。若有商业部署需求，请自行核查协议或在 `scripts/kairos.config.json` 中设置 `"memoRsiEnabled": false`。
