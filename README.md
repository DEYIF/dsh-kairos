# Kairos

English | [中文](README_zh.md)

**Turn DeepSeek Harness (DSH) into a personal proactive agent that remembers context, self-evolves across sessions, and perceives the physical environment on demand.**

Kairos pairs a DeepSeek Harness host plugin (`dsh-kairos`) with a local Python memory & self-evolution sidecar (`Memo-RSI`), an optional Feishu chat bridge, and an optional ESP32-S3 multimodal edge device. From chat messages, voice conversations, and visual/audio sensing, Kairos structures long-term memory (`Event` → `ProactiveUnit` → `Fact`), schedules reminders and worker deliverables with strict privacy boundaries, and calibrates its proactive policy via dual-loop Recursive Self-Improvement (RSI).

---

## Key Capabilities

| Area | What Kairos v1.0.0 Provides |
| --- | --- |
| **Structured Proactive Memory** | Models user intentions as `Event` (memory root), `ProactiveUnit` (per-event service bundle with stale/review lifecycle), and `Fact` (`notify` reminders or `ticket` work requests). |
| **MemoProAgent × Dual-Loop RSI** | Local FastAPI sidecar (`services/memo-rsi-service`) combining `Memo-Pro-Agent` (Cold Graph PPR + Hot Buffer retrieval) and `SCOPE` (`scope-optimizer`) for fast/slow-loop prompt & playbook calibration with replay regression gating. |
| **Full-Duplex Voice & 1Hz Vision Funnel** | Optional Qwen Omni realtime voice (`scripts/qwen-omni-realtime.mjs`), anti-double-speaking safeguards, and `AmbientObserver` (`src/ambient-observer.ts`) 4-layer 1Hz visual change filtering. |
| **Time, Availability & Delivery** | Resolves relative, calendar, and event-relative intents (`after_source`, `source_calendar`, `calendar`, `before_event`) in the user's IANA time zone, respects busy windows, and defaults deliverables to `owner_private`. |
| **Living Architecture & Point-Cloud UI** | Built-in status console (`http://127.0.0.1:3084/`) and interactive live architecture + memory point-cloud explorer (`http://127.0.0.1:3084/architecture`) that inspects live code, active models, Playbook versions, and trace replays. |
| **Optional Feishu & ESP32-S3** | Standalone mode works out of the box without hardware or chat bots; Feishu (`scripts/feishu-bridge.mjs`) and ESP32-S3 (`scripts/esp32-device-gateway.mjs` + `firmware/lckfb-szpi-idf-minimal/`) can be enabled independently. |

---

## Architecture & Living Reference

![Kairos x MemoProAgent x RSI 5-Pillar Architecture](docs/architecture-cover.svg)

Rather than maintaining static architecture docs that drift from the codebase, Kairos ships a built-in **Living Architecture & Memory Point-Cloud UI** (`scripts/status/architecture/`) served on `http://127.0.0.1:3084/architecture`:

- **L1 · 5-Pillar Topology**: Live health, ports, and connections across ESP32-S3 Edge, Feishu Inbox, `dsh-kairos` Host Plugin, `MemoProAgent × RSI` Sidecar, and `DSH SuperAgent Harness`.
- **L2 · Subsystem Boundaries**: Clickable modules showing live TypeScript/Python/firmware source files, registered `kairos_*` tools, and FastAPI routes.
- **L3 · Deep Dive & Memory Point Cloud**:
  - 4-layer 1Hz Vision & Audio Gate funnel (`AmbientObserver`)
  - Dual-world memory & context injection
  - Interactive semantic memory graph & point cloud (`graph-canvas.js`)
  - Dual-loop RSI Playbook slots (`gate`, `agenda`, `arbitration`, `action`) & rollback state
  - Trace Time-Machine replay for end-to-end decision auditing

---

## 5-Minute Quick Start (Windows)

### Prerequisites

- **Windows 10/11** with PowerShell 5.1+
- **Node.js** `^22.19 || >=24` and **pnpm**
- **Python** `>=3.11` (for `services/memo-rsi-service`)
- **Git**
- **DeepSeek Harness (DSH)** `>=0.2.1-alpha.2 <0.3.0`

### 1. Clone and Run One-Command Setup

```powershell
git clone https://github.com/DEYIF/dsh-kairos.git
cd dsh-kairos
.\scripts\kairos.cmd init
```

The interactive `init` wizard (`scripts/setup.ps1`) automatically:
1. Installs Node.js dependencies and builds the Kairos plugin (`lib/index.js`).
2. Clones official [`deepseek-ai/dsh-superagent-prototype`](https://github.com/deepseek-ai/dsh-superagent-prototype) (pinned commit `8c32a9d`) into `../dsh-superagent-prototype`, applies `patches/dsh-superagent-rsi.patch` (adding cross-session calibration hooks, telemetry sink, `localMode`, and Windows `pwsh` allowlist), builds it, and applies `scripts/windows-portability.mjs`.
3. Clones `facebookresearch/Memo-Pro-Agent` (pinned commit `8563e58`) into `services/memo-rsi-service/vendor/Memo-Pro-Agent` and sets up the Python virtual environment (`.venv`) from `services/memo-rsi-service/requirements.txt`.
4. Creates `.env` (from `.env.example`) and `scripts/kairos.config.json` (from `scripts/kairos.config.example.json`) with standalone defaults (`feishuBridgeEnabled: false`, `esp32BridgeEnabled: false`).
5. Links both local bundles into the `kairos` DSH profile if `dsh` is on `PATH`.

> **Offline / No-API-Key Mode:** Press Enter when prompted for `DASHSCOPE_API_KEY` during `init` to run Memo-RSI with its deterministic in-memory `fake` backend.

### 2. Verify, Install, and Start

```powershell
.\scripts\kairos.cmd doctor
.\scripts\kairos.cmd install
.\scripts\kairos.cmd start
.\scripts\kairos.cmd status
```

- Open the DSH workbench URL printed by `kairos.cmd status` (or `.\scripts\kairos.cmd profile-url`).
- Open the live status, architecture, and memory point-cloud dashboard via `.\scripts\kairos.cmd status-ui` (`http://127.0.0.1:3084/` and `http://127.0.0.1:3084/architecture`).
- Stop services anytime with `.\scripts\kairos.cmd stop`.

---

## Optional Modules & Operations

### 1. Feishu Chat Bridge

1. Install and sign in to `lark-cli` for your Feishu bot.
2. In `scripts/kairos.config.json`, set `"feishuBridgeEnabled": true`, `"feishuChatId": "<primary_chat_id>"`, and `"feishuAllowedChats": ["<chat_id_1>", ...]`.
3. In your DSH `kairos` profile `cordis.patch.yml`, set `feishuUserId` (`ou_...`) for `owner_private` delivery routing.
4. Restart Kairos (`.\scripts\kairos.cmd stop` then `start`).

### 2. ESP32-S3 Multimodal Device

1. Enable Windows 2.4 GHz Mobile Hotspot (hotspot IPv4 is typically `192.168.137.1`).
2. Generate the gateway TLS certificate, private key, and bearer token under `<dataDir>/device-gateway/`:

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

3. Copy `firmware/lckfb-szpi-idf-minimal/main/kairos_secrets.h.example` to `main/kairos_secrets.h`, fill in Wi-Fi credentials, `wss://<hotspot-ip>:8791/device`, `device.token`, and `server.cert.pem`, then build and flash with **ESP-IDF 5.4.5** (`idf.py build` and `idf.py -p <COMx> flash`; pass `-D KAIROS_DUAL_MIC=ON` for dual-mic MMR comparison).
4. Set `"esp32BridgeEnabled": true` and `"esp32GatewayHost": "192.168.137.1"` in `scripts/kairos.config.json` and restart Kairos.

### 3. Snapshots & Rollback

```powershell
.\scripts\kairos.cmd archive before-upgrade
.\scripts\kairos.cmd verify-archive "<snapshot-directory>"
.\scripts\kairos.cmd restore "<snapshot-directory>"
```

---

## Development & Testing

```powershell
# TypeScript build, typecheck, and Vitest suite (uses ../dsh-superagent-prototype or $env:DSH_SUPERAGENT_ROOT)
pnpm check

# Python Memo-RSI service tests
.\services\memo-rsi-service\.venv\Scripts\pytest.exe .\services\memo-rsi-service\tests

# Privacy & leak audit before publishing
node scripts/privacy-audit.mjs
```

---

## License & Third-Party Notices

- **Kairos** is released under the [MIT License](LICENSE).
- Upstream [`dsh-superagent-prototype`](https://github.com/deepseek-ai/dsh-superagent-prototype) and [`SCOPE`](https://github.com/JarvisPei/SCOPE) (`scope-optimizer`) are MIT-licensed.
- The optional Memo-RSI memory backend dynamically clones [`facebookresearch/Memo-Pro-Agent`](https://github.com/facebookresearch/Memo-Pro-Agent) during setup, which is licensed under **CC-BY-NC-4.0 (Non-Commercial)**. Review its license terms before commercial use, or set `"memoRsiEnabled": false` in `scripts/kairos.config.json` to run without it.
