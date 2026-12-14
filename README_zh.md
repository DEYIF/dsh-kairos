# Kairos

[English](README.md) | 中文

**把 DeepSeek Harness（DSH）变成一个会记事、能跨会话自我演进，并在需要时主动感知现场环境的个人 Agent。**

Kairos 将 DeepSeek Harness Host 插件（`dsh-kairos`）与本地 Python 记忆和自演进伴生服务（`Memo-RSI`）、可选的飞书消息桥以及可选的 ESP32-S3 多模态硬件终端结合在一起。它能从聊天消息、全双工语音和音视频感知中沉淀结构化记忆（`Event` → `ProactiveUnit` → `Fact`），在严格的隐私与受众边界下调度提醒和交付物，并通过双环递归自改进（Dual-Loop RSI）持续校准主动服务策略。

---

## 核心能力

| 模块 | Kairos v1.0.0 能力说明 |
| --- | --- |
| **结构化主动记忆** | 以 `Event`（记忆根）、`ProactiveUnit`（事件服务单元与重审边界）和 `Fact`（`notify` 提醒 / `ticket` 工单请求）管理完整生命周期。 |
| **MemoProAgent × 双环 RSI** | 本地 FastAPI 伴生服务（`services/memo-rsi-service`）结合 `Memo-Pro-Agent`（冷图谱 PPR + 热缓冲检索）与 `SCOPE`（`scope-optimizer`），提供快/慢双回路提示词和策略校准以及回放回归门禁。 |
| **全双工语音与 1Hz 视觉漏斗** | 支持 Qwen Omni 实时全双工语音交互（`scripts/qwen-omni-realtime.mjs`）、防重复播报保护，以及 `AmbientObserver`（`src/ambient-observer.ts`）四层 1Hz 视觉变化过滤漏斗。 |
| **时间解析、忙碌与隐私交付** | 支持 `after_source`、`source_calendar`、`calendar`、`before_event` 等结构化时间意图与用户本地 IANA 时区；自动避让忙碌窗口，报告和交付件默认私聊 `owner_private`。 |
| **活体架构与记忆点云面板** | 内置状态控制面板（`http://127.0.0.1:3084/`）和交互式活体架构与记忆点云图谱页面（`http://127.0.0.1:3084/architecture`），实时扫描代码、运行模型、Playbook 版本与 Trace 回放。 |
| **可选飞书与 ESP32-S3 扩展** | 开箱即可在无硬件、无飞书机器人的单机模式下运行；飞书桥（`scripts/feishu-bridge.mjs`）与 ESP32-S3（`scripts/esp32-device-gateway.mjs` + `firmware/lckfb-szpi-idf-minimal/`）均可独立启用。 |

---

## 系统架构与活体视图

![Kairos x MemoProAgent x RSI 五大支柱架构图](docs/architecture-cover.svg)

公开仓库不再维护容易过时的静态长文档，而是直接以内置的 **活体架构与记忆点云视图**（`scripts/status/architecture/`，访问 `http://127.0.0.1:3084/architecture`）作为实时系统说明：

- **L1 · 宏观全景（五大支柱）**：实时展示 ESP32-S3 端侧、飞书/本地 Inbox、`dsh-kairos` 插件、`MemoProAgent × RSI` Sidecar 与 `DSH SuperAgent Harness` 的端口、在线状态和调用拓扑。
- **L2 · 子系统拆解**：点击任意模块即可查看对应 TypeScript/Python/C 源码文件、注册的 `kairos_*` 工具与 FastAPI 路由。
- **L3 · 机制深潜与记忆点云**：
  - 视觉 Gate 四层漏斗（`AmbientObserver`）
  - 记忆与双世界上下文注入
  - 交互式记忆图谱与语义点云（`graph-canvas.js`）
  - RSI 双回路 Playbook 槽位（`gate`、`agenda`、`arbitration`、`action`）与版本回滚
  - 真实 Trace 时光机回放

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

### 2. 接入 ESP32-S3 多模态硬件终端

1. 开启 Windows 2.4 GHz 移动热点（热点网卡 IPv4 通常为 `192.168.137.1`）。
2. 在 `<dataDir>/device-gateway/` 生成设备网关 TLS 证书、私钥与 Bearer token：

   ```powershell
   $cfg = Get-Content .\scripts\kairos.config.json -Raw | ConvertFrom-Json
   $dataDir = if ($cfg.dataDir) { $cfg.dataDir } else { Join-Path $env:LOCALAPPDATA 'Kairos\data' }
   $gatewayHost = '192.168.137.1'
   $gatewayDir = Join-Path $dataDir 'device-gateway'
   $null = New-Item -ItemType Directory -Force -Path $gatewayDir
   openssl req -config NUL -x509 -newkey rsa:2048 -nodes -days 365 -sha256 `
     -subj "/CN=$gatewayHost" -addext "subjectAltName=IP:$gatewayHost" `
     -keyout (Join-Path $gatewayDir 'server.key.pem') `
     -out (Join-Path $gatewayDir 'server.cert.pem')
   $tokenBytes = [byte[]]::new(32)
   $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
   try { $rng.GetBytes($tokenBytes) } finally { $rng.Dispose() }
   [Convert]::ToBase64String($tokenBytes) | Set-Content -Encoding ascii (Join-Path $gatewayDir 'device.token')
   ```

3. 从 `firmware/lckfb-szpi-idf-minimal/main/kairos_secrets.h.example` 复制创建 `main/kairos_secrets.h`，填入热点凭证、`wss://<热点IP>:8791/device`、`device.token` 与 `server.cert.pem` 内容，使用 **ESP-IDF 5.4.5** 编译烧录（`idf.py build` 与 `idf.py -p <COMx> flash`；如需双麦 MMR 对照则附加 `-D KAIROS_DUAL_MIC=ON`）。
4. 在 `scripts/kairos.config.json` 设置 `"esp32BridgeEnabled": true` 与 `"esp32GatewayHost": "192.168.137.1"` 并重启服务。

### 3. 数据归档与回滚

```powershell
.\scripts\kairos.cmd archive before-upgrade
.\scripts\kairos.cmd verify-archive "<snapshot-directory>"
.\scripts\kairos.cmd restore "<snapshot-directory>"
```

---

## 开发与测试

```powershell
# TypeScript 构建、类型检查与 Vitest 测试（自动查找 ../dsh-superagent-prototype 或 $env:DSH_SUPERAGENT_ROOT）
pnpm check

# Python Memo-RSI 服务单元测试
.\services\memo-rsi-service\.venv\Scripts\pytest.exe .\services\memo-rsi-service\tests

# 隐私与敏感信息扫描门禁
node scripts/privacy-audit.mjs
```

---

## 开源协议与第三方声明

- **Kairos** 本体采用 [MIT License](LICENSE) 开源。
- 上游依赖 [`dsh-superagent-prototype`](https://github.com/deepseek-ai/dsh-superagent-prototype) 与 [`SCOPE`](https://github.com/JarvisPei/SCOPE)（`scope-optimizer`）均采用 **MIT** 协议。
- 可选的 Memo-RSI 记忆服务在安装时会动态拉取 [`facebookresearch/Memo-Pro-Agent`](https://github.com/facebookresearch/Memo-Pro-Agent)，该库采用 **CC-BY-NC-4.0（非商业性使用）** 协议。若有商业部署需求，请自行核查协议或在 `scripts/kairos.config.json` 中设置 `"memoRsiEnabled": false`。
