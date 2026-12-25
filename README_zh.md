# Kairos

[English](README.md) | 中文

**把 DeepSeek Harness（DSH）变成一个会记事、能跨会话自我演进，并在需要时主动感知现场环境的个人 Agent。**

Kairos 将 DeepSeek Harness Host 插件（`dsh-kairos`）与本地 Python 记忆和自演进伴生服务（`Memo-RSI`）、可选的飞书消息桥以及可选的 ESP32-S3 多模态硬件终端结合在一起。它能从聊天消息、全双工语音和音视频感知中沉淀结构化记忆（`Event` → `ProactiveUnit` → `Fact`），在严格的隐私与受众边界下调度提醒和交付物，并通过双环递归自改进（Dual-Loop RSI）持续校准主动服务策略。

---

## 核心能力

| 模块 | Kairos 能力说明 |
| --- | --- |
| **主动记忆与涌现服务** | 以 `Event` → `ProactiveUnit` → `Fact`（`notify` 提醒 / `ticket` 工单）管理意图生命周期，并支持 C 级自主的**涌现服务发现与工作流工具固化**（`src/emergent-services.ts`、`src/workflow.ts`、`services/memo-rsi-service/discovery.py`）。 |
| **MemoProAgent × 双环 RSI** | 本地 FastAPI 伴生服务（`services/memo-rsi-service`）结合 `Memo-Pro-Agent`（冷图谱 PPR + 热缓冲检索）与 `SCOPE`（`scope-optimizer`），提供快/慢双回路提示词和策略校准以及回放回归门禁。 |
| **全双工语音、1Hz 视觉与实时 MJPEG** | 支持 Qwen Omni 实时全双工语音交互（`scripts/qwen-omni-realtime.mjs`）、防重复播报保护、`AmbientObserver`（`src/ambient-observer.ts`）1Hz 视觉变化漏斗，以及按需开启的 10–15fps MJPEG 实时画面预览（`GET /camera/stream`）。 |
| **时间解析、忙碌与隐私交付** | 支持 `after_source`、`source_calendar`、`calendar`、`before_event` 等结构化时间意图与用户本地 IANA 时区；自动避让忙碌窗口，报告和交付件默认私聊 `owner_private`。 |
| **活体架构与状态监控面板** | 内置状态控制面板（`http://127.0.0.1:3084/`，按 `statusPort` 配置）展示各服务与内网穿透状态并提供一键 ESP32 实时画面预览；活体架构与记忆点云页面（`http://127.0.0.1:3084/architecture`）实时扫描源码、运行模型、Playbook 版本与 Trace 回放。 |
| **可选飞书与公网就绪的 ESP32-S3** | 单机无外设即可开箱运行；飞书桥（`scripts/feishu-bridge.mjs`）与 ESP32-S3（`scripts/esp32-device-gateway.mjs` + `firmware/lckfb-szpi-idf-minimal/`）均可独立启用，支持局域网热点或公网 TCP 内网穿透（如 ChmlFrp / `frpc`），并内置 NVS 多热点记忆与网页配网。 |

---

## 系统架构与活体视图

![Kairos x MemoProAgent x RSI 五大支柱架构图](docs/architecture-cover.svg)

公开仓库不再维护容易过时的静态长文档，而是直接以内置的 **活体架构与记忆点云视图**（`scripts/status/architecture/`，访问 `http://127.0.0.1:3084/architecture`）作为实时系统说明：

- **L1 · 宏观全景（五大支柱）**：实时展示 ESP32-S3 端侧、飞书/本地 Inbox、`dsh-kairos` 插件、`MemoProAgent × RSI` Sidecar 与 `DSH SuperAgent Harness` 的端口、在线状态和调用拓扑。
- **L2 · 子系统拆解**：点击任意模块即可查看对应 TypeScript/Python/C 源码文件、注册的 `kairos_*` 工具与 FastAPI 路由。
- **L3 · 机制深潜与记忆点云**：
  - 视觉采样与 VLM 分析漏斗（`AmbientObserver`）
  - 记忆与双世界上下文注入
  - 交互式记忆图谱与语义点云（`graph-canvas.js`）
  - 涌现服务与工作流工具固化（`emergent-services.ts`、`workflow.ts`、`discovery.py`）
  - RSI 双回路 Playbook 槽位（`gate`、`agenda`、`arbitration`、`action`）与版本回滚
  - 真实 Trace 决策与投递时光机回放

---

## 5 分钟快速开始（Windows）

### 环境准备

- **Windows 10/11**（PowerShell 5.1+）
- **Node.js** `^22.19 || >=24` 与 **pnpm**
- **Python** `>=3.11`（用于 `services/memo-rsi-service`）
- **Git**
- **DeepSeek Harness (DSH)** `>=0.2.1-alpha.2 <0.3.0`

### 1. 克隆仓库并运行一键初始化向导

```powershell
git clone https://github.com/DEYIF/dsh-kairos.git
cd dsh-kairos
.\scripts\kairos.cmd init
```

交互式初始化向导（`scripts/setup.ps1`）会自动完成以下工作：
1. 安装 Node.js 依赖并构建 Kairos 插件（`lib/index.js`）。
2. 在同级目录 `../dsh-superagent-prototype` 自动克隆官方 [`deepseek-ai/dsh-superagent-prototype`](https://github.com/deepseek-ai/dsh-superagent-prototype)（锁定 `8c32a9d`），应用仓库自带的 `patches/dsh-superagent-rsi.patch`（补齐跨会话校准 hook、遥测 sink、`localMode` 与 Windows `pwsh` 白名单）并完成构建与 `scripts/windows-portability.mjs` 兼容处理。
3. 将 `facebookresearch/Memo-Pro-Agent`（锁定 `8563e58`）克隆到 `services/memo-rsi-service/vendor/Memo-Pro-Agent`，并按 `services/memo-rsi-service/requirements.txt` 创建好 Python `.venv`。
4. 基于 `.env.example` 与 `scripts/kairos.config.example.json` 生成本机 `.env` 与 `scripts/kairos.config.json`（默认关闭飞书和 ESP32，确保新电脑零外设直接跑通）。
5. 若检测到 `dsh` 命令，自动创建 `kairos` profile 并链接本地插件。

> **无密钥离线体验：** 在 `init` 提示输入 `DASHSCOPE_API_KEY` 时直接回车跳过，Memo-RSI 服务会自动使用内置确定性 `fake` 后端。

### 2. 自检、安装与启动

```powershell
.\scripts\kairos.cmd doctor
.\scripts\kairos.cmd install
.\scripts\kairos.cmd start
.\scripts\kairos.cmd status
```

- 打开 `kairos.cmd status` 输出的 DSH 工作台链接（或运行 `.\scripts\kairos.cmd profile-url`）。
- 运行 `.\scripts\kairos.cmd status-ui` 打开独立监控面板与活体架构/记忆点云视图（`http://127.0.0.1:3084/` 与 `http://127.0.0.1:3084/architecture`）。
- 需要停止服务时运行 `.\scripts\kairos.cmd stop`。

---

## 可选接入与运维

### 1. 接入飞书消息桥

1. 本机安装并登录 `lark-cli`。
2. 在 `scripts/kairos.config.json` 中设置 `"feishuBridgeEnabled": true`、`"feishuChatId": "<默认会话 chat_id>"` 与 `"feishuAllowedChats": ["<chat_id_1>", ...]`。
3. 在 DSH `kairos` profile 的 `cordis.patch.yml` 中配置 `feishuUserId`（`ou_...`），用于 `owner_private` 私聊交付。
4. 重启 Kairos（`.\scripts\kairos.cmd stop` 后 `start`）。

### 2. 接入 ESP32-S3 多模态硬件终端（支持局域网热点或公网内网穿透）

ESP32 的全部双向实时语音（Opus 24kbps）、1Hz/按需 JPEG 感知帧、实时 MJPEG 视频流与控制信令均复用单条端到端加密 WebSocket（`wss://<host>:<port>/device` + 32 字节 Bearer Token），其余所有 Kairos 服务端口均只绑定 `127.0.0.1` 不暴露到公网。

1. **选择接入方式**：
   - **公网穿透模式（推荐，ESP32 连任意 2.4GHz Wi-Fi 或手机热点即用）**：使用支持 **L4 TCP 透传**的内网穿透服务（如 ChmlFrp 图形端或 `frpc`），仅将公网 `<节点域名>:<外网端口>` 转发到本机 `127.0.0.1:<esp32GatewayPort>`（默认 `8791`）。TLS 终结在本机网关，中转节点无法解密音视频流与 Token。如需由 Kairos Supervisor 统一守护 `frpc.exe`，可运行 `.\scripts\chmlfrp-setup.ps1` 并在 `scripts/kairos.config.json` 配置 `esp32TunnelEnabled`、`esp32TunnelExe`、`esp32TunnelArgs` 与 `esp32TunnelPublicUrl`（使用图形端启动器时保持 `esp32TunnelEnabled: false` 即可）。
   - **局域网 / Windows 移动热点直连**：开启 Windows 2.4 GHz 移动热点（`192.168.137.1`）或使用本机局域网 IP。
2. **一键签发多 SAN TLS 证书与 Bearer Token**（写入 `<dataDir>/device-gateway/`）：

   ```powershell
   # 同时支持公网穿透域名（如 your-node.chmlfrp.net）或局域网 IP（如 192.168.137.1）
   .\scripts\esp32-cert-gen.ps1 -PublicHost <穿透域名或局域网IP> -PublicPort <外网端口或网关端口>
   ```

   脚本自动签发包含 `<PublicHost>`、`127.0.0.1`、`192.168.137.1` 的多 SAN `server.cert.pem` / `server.key.pem`，默认保留现有 `device.token`（加 `-RotateToken` 可轮换），并在终端输出可直接粘贴进 `kairos_secrets.h` 的 `KAIROS_DEVICE_GATEWAY_URL` 与 `KAIROS_DEVICE_GATEWAY_CERT` 宏。
3. **编译并烧录固件（ESP-IDF 5.4.5）**：从 `firmware/lckfb-szpi-idf-minimal/main/kairos_secrets.h.example` 复制创建 `main/kairos_secrets.h`，填入默认 2.4 GHz Wi-Fi、`KAIROS_DEVICE_GATEWAY_URL`、`device.token` 与 `KAIROS_DEVICE_GATEWAY_CERT`，执行：

   ```powershell
   idf.py -C firmware\lckfb-szpi-idf-minimal -p <COMx> build flash
   # 如需双麦 MMR 对照，附加 -D KAIROS_DUAL_MIC=ON
   ```

4. **启用网关并重启服务**：在 `scripts/kairos.config.json` 中设置 `"esp32BridgeEnabled": true` 与 `"esp32GatewayHost": "0.0.0.0"`（同时兼容本机 `127.0.0.1` 穿透与局域网热点），重启 Kairos（`.\scripts\kairos.cmd stop` 后 `start`，状态面板如有更新再运行 `status-stop` 与 `status-start`）。若将电脑作为常驻服务器，可在 `kairos.config.json` 开启 `"autoStartOnLogon": true` 后重跑 `kairos.cmd install`，并执行 `powercfg /change standby-timeout-ac 0` 防止插电休眠。
5. **外出切换任意 Wi-Fi 与按需实时视频预览**：
   - **免重刷网页配网**：板子通过 NVS（`kairos_wifi`）记忆最多 4 组 Wi-Fi 凭证并自动扫描选强连接；连不上已知热点或**长按 `BOOT`（GPIO0）3 秒**时，会自动开启 `Kairos-Setup` 热点（`http://192.168.4.1`），用手机填入任意 2.4 GHz Wi-Fi 或手机热点即可保存上线。短按 `BOOT` 切换自主模式（`OFF` / `ON`）。
   - **按需 10–15fps MJPEG 画面预览**：访问 `http://127.0.0.1:<statusPort>/` 点击「**开启实时预览**」（或直接访问 `GET http://127.0.0.1:<esp32BridgePort>/camera/stream?fps=12&quality=60`）；关闭页面后 ESP32 自动停止推流，不浪费流量。

### 3. 数据归档与回滚

```powershell
.\scripts\kairos.cmd archive before-upgrade
.\scripts\kairos.cmd verify-archive "<snapshot-directory>"
.\scripts\kairos.cmd restore "<snapshot-directory>"
```

---

## 开发与测试

```powershell
# TypeScript 构建、类型检查与 Vitest 测试（自动查找 $env:DSH_SUPERAGENT_ROOT、../dsh-superagent-prototype 或 ../dsh-superagent-rsi）
pnpm check

# Python Memo-RSI 服务单元测试
.\services\memo-rsi-service\.venv\Scripts\python.exe -m pytest services\memo-rsi-service\tests

# 导出干净发布目录并执行隐私与敏感信息扫描门禁
.\scripts\export-release.ps1 -TargetDir .tmp-release-audit
```

---

## 开源协议与第三方声明

- **Kairos** 本体采用 [MIT License](LICENSE) 开源。
- 上游依赖 [`dsh-superagent-prototype`](https://github.com/deepseek-ai/dsh-superagent-prototype) 与 [`SCOPE`](https://github.com/JarvisPei/SCOPE)（`scope-optimizer`）均采用 **MIT** 协议。
- 可选的 Memo-RSI 记忆服务在安装时会动态拉取 [`facebookresearch/Memo-Pro-Agent`](https://github.com/facebookresearch/Memo-Pro-Agent)，该库采用 **CC-BY-NC-4.0（非商业性使用）** 协议。若有商业部署需求，请自行核查协议或在 `scripts/kairos.config.json` 中设置 `"memoRsiEnabled": false`。
