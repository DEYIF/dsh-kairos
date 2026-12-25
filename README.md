# Kairos

English | [中文](README_zh.md)

**Turn DeepSeek Harness (DSH) into a personal proactive agent that remembers context, self-evolves across sessions, and perceives the physical environment on demand.**

Kairos pairs a DeepSeek Harness host plugin (`dsh-kairos`) with a local Python memory & self-evolution sidecar (`Memo-RSI`), an optional Feishu chat bridge, and an optional ESP32-S3 multimodal edge device. From chat messages, voice conversations, and visual/audio sensing, Kairos structures long-term memory (`Event` → `ProactiveUnit` → `Fact`), schedules reminders and worker deliverables with strict privacy boundaries, and calibrates its proactive policy via dual-loop Recursive Self-Improvement (RSI).

---

## Key Capabilities

| Area | What Kairos Provides |
| --- | --- |
| **Proactive Memory & Emergent Services** | Models intentions as `Event` → `ProactiveUnit` → `Fact` (`notify` / `ticket`) and supports C-level autonomous **Emergent Services & Workflow Tool Synthesis** (`src/emergent-services.ts`, `src/workflow.ts`, `services/memo-rsi-service/discovery.py`) from natural conversations and observations. |
| **MemoProAgent × Dual-Loop RSI** | Local FastAPI sidecar (`services/memo-rsi-service`) combining `Memo-Pro-Agent` (Cold Graph PPR + Hot Buffer retrieval) and `SCOPE` (`scope-optimizer`) for fast/slow-loop prompt & playbook calibration with replay regression gating. |
| **Full-Duplex Voice, 1Hz Vision & Live MJPEG** | Optional Qwen Omni realtime voice (`scripts/qwen-omni-realtime.mjs`), anti-double-speaking safeguards, `AmbientObserver` (`src/ambient-observer.ts`) 1Hz visual change funnel, and on-demand 10–15fps MJPEG live video streaming (`GET /camera/stream`). |
| **Time, Availability & Delivery** | Resolves relative, calendar, and event-relative intents (`after_source`, `source_calendar`, `calendar`, `before_event`) in the user's IANA time zone, respects busy windows, and defaults deliverables to `owner_private`. |
| **Living Architecture & Status Console** | Built-in status console (`http://127.0.0.1:3084/`, configurable via `statusPort`) with service/tunnel health and on-demand ESP32 live video preview, plus interactive live architecture & memory point-cloud UI (`http://127.0.0.1:3084/architecture`). |
| **Optional Feishu & WAN-Ready ESP32-S3** | Standalone mode works without hardware or chat bots; Feishu (`scripts/feishu-bridge.mjs`) and ESP32-S3 (`scripts/esp32-device-gateway.mjs` + `firmware/lckfb-szpi-idf-minimal/`) enable independently, supporting LAN hotspots or WAN L4 TCP tunnels (e.g. ChmlFrp / `frpc`) with NVS + Captive Portal Wi-Fi provisioning. |

---

## Architecture & Living Reference

![Kairos x MemoProAgent x RSI 5-Pillar Architecture](docs/architecture-cover.svg)

Rather than maintaining static architecture docs that drift from the codebase, Kairos ships a built-in **Living Architecture & Memory Point-Cloud UI** (`scripts/status/architecture/`) served on `http://127.0.0.1:3084/architecture`:

- **L1 · 5-Pillar Topology**: Live health, ports, and connections across ESP32-S3 Edge, Feishu Inbox, `dsh-kairos` Host Plugin, `MemoProAgent × RSI` Sidecar, and `DSH SuperAgent Harness`.
- **L2 · Subsystem Boundaries**: Clickable modules showing live TypeScript/Python/firmware source files, registered `kairos_*` tools, and FastAPI routes.
- **L3 · Deep Dive & Memory Point Cloud**:
  - 1Hz Vision Sampling & VLM analysis funnel (`AmbientObserver`)
  - Dual-world memory & context injection
  - Interactive semantic memory graph & point cloud (`graph-canvas.js`)
  - Emergent Services & synthesized workflow tools (`emergent-services.ts`, `workflow.ts`, `discovery.py`)
  - Dual-loop RSI Playbook slots (`gate`, `agenda`, `arbitration`, `action`) & rollback state
  - Trace Time-Machine replay for end-to-end decision & delivery auditing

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

### 2. ESP32-S3 Multimodal Device (LAN Hotspot or WAN TCP Tunnel)

All ESP32 audio (Opus 24 kbps bidirectional), 1Hz/on-demand JPEG frames, live MJPEG preview, and control messages share a single end-to-end TLS WebSocket (`wss://<host>:<port>/device`) authenticated with a 32-byte Bearer token. All other Kairos services remain bound to `127.0.0.1`.

1. **Choose a connection mode**:
   - **WAN access from any 2.4 GHz Wi-Fi or phone hotspot (Recommended)**: create a single **L4 TCP tunnel** (e.g., ChmlFrp GUI Launcher or `frpc`) forwarding `<tunnel-domain>:<remote-port>` → `127.0.0.1:<esp32GatewayPort>` (default `8791`). End-to-end TLS terminates on your PC; the relay cannot decrypt audio/video or tokens. To let Kairos Supervisor manage `frpc.exe` automatically, run `.\scripts\chmlfrp-setup.ps1` and configure `esp32TunnelEnabled`, `esp32TunnelExe`, `esp32TunnelArgs`, and `esp32TunnelPublicUrl` in `scripts/kairos.config.json` (leave `esp32TunnelEnabled: false` if you run a GUI launcher).
   - **Local LAN / Windows 2.4 GHz Mobile Hotspot**: enable Windows Mobile Hotspot (`192.168.137.1`) or use your PC's LAN IP.
2. **Generate a multi-SAN TLS certificate & Bearer token** under `<dataDir>/device-gateway/`:

   ```powershell
   # Works for both WAN tunnel domains (e.g. your-node.chmlfrp.net) and LAN IPs (e.g. 192.168.137.1)
   .\scripts\esp32-cert-gen.ps1 -PublicHost <tunnel-domain-or-lan-ip> -PublicPort <remote-or-gateway-port>
   ```

   This generates `server.cert.pem` and `server.key.pem` with `subjectAltName` covering `<PublicHost>`, `127.0.0.1`, and `192.168.137.1`, preserves any existing `device.token` (pass `-RotateToken` to rotate), and prints ready-to-paste `KAIROS_DEVICE_GATEWAY_URL` and `KAIROS_DEVICE_GATEWAY_CERT` macros.
3. **Build and flash firmware (`ESP-IDF 5.4.5`)**: copy `firmware/lckfb-szpi-idf-minimal/main/kairos_secrets.h.example` to `main/kairos_secrets.h`, fill in a default 2.4 GHz Wi-Fi, `KAIROS_DEVICE_GATEWAY_URL`, `device.token`, and `KAIROS_DEVICE_GATEWAY_CERT`, then run:

   ```powershell
   idf.py -C firmware\lckfb-szpi-idf-minimal -p <COMx> build flash
   # Optional dual-mic MMR comparison profile: pass -D KAIROS_DUAL_MIC=ON
   ```

4. **Enable gateway & restart services**: in `scripts/kairos.config.json`, set `"esp32BridgeEnabled": true` and `"esp32GatewayHost": "0.0.0.0"` (serves both local `127.0.0.1` tunnels and LAN hotspots). Restart with `.\scripts\kairos.cmd stop` → `start` (and `status-stop` → `status-start` if updating the Status UI). For always-on Windows server usage, optionally set `"autoStartOnLogon": true` before `kairos.cmd install` and run `powercfg /change standby-timeout-ac 0`.
5. **Field Wi-Fi switching & live MJPEG preview**:
   - **Switch Wi-Fi without reflashing**: the board remembers up to 4 Wi-Fi networks in NVS (`kairos_wifi`). If none are reachable—or whenever you **hold `BOOT` (`GPIO0`) for 3 seconds**—it starts the `Kairos-Setup` SoftAP (`http://192.168.4.1`) so your phone can configure any 2.4 GHz Wi-Fi or mobile hotspot. Short-pressing `BOOT` toggles autonomous mode (`OFF` / `ON`).
   - **Live 10–15fps MJPEG preview**: open `http://127.0.0.1:<statusPort>/` and click **开启实时预览** (or fetch `GET http://127.0.0.1:<esp32BridgePort>/camera/stream?fps=12&quality=60`). Streaming is on-demand and stops automatically when the last viewer disconnects.

### 3. Snapshots & Rollback

```powershell
.\scripts\kairos.cmd archive before-upgrade
.\scripts\kairos.cmd verify-archive "<snapshot-directory>"
.\scripts\kairos.cmd restore "<snapshot-directory>"
```

---

## Development & Testing

```powershell
# TypeScript build, typecheck, and Vitest suite (uses $env:DSH_SUPERAGENT_ROOT, ../dsh-superagent-prototype, or ../dsh-superagent-rsi)
pnpm check

# Python Memo-RSI service tests
.\services\memo-rsi-service\.venv\Scripts\python.exe -m pytest services\memo-rsi-service\tests

# Export a clean public tree and run the privacy & leak audit gate
.\scripts\export-release.ps1 -TargetDir .tmp-release-audit
```

---

## License & Third-Party Notices

- **Kairos** is released under the [MIT License](LICENSE).
- Upstream [`dsh-superagent-prototype`](https://github.com/deepseek-ai/dsh-superagent-prototype) and [`SCOPE`](https://github.com/JarvisPei/SCOPE) (`scope-optimizer`) are MIT-licensed.
- The optional Memo-RSI memory backend dynamically clones [`facebookresearch/Memo-Pro-Agent`](https://github.com/facebookresearch/Memo-Pro-Agent) during setup, which is licensed under **CC-BY-NC-4.0 (Non-Commercial)**. Review its license terms before commercial use, or set `"memoRsiEnabled": false` in `scripts/kairos.config.json` to run without it.
