# Kairos

English | [中文](README_zh.md)

**Turn DeepSeek Harness (DSH) into a full-duplex multimodal companion and proactive personal agent — with real-time voice & vision on ESP32-S3, natural Feishu group/DM loops, a customizable living persona, and native DSH Router → Worker orchestration.**

Kairos bridges a real-time multimodal front-end (**ESP32-S3 + Qwen Omni Realtime**) with a proactive companion engine (**`DuplexRuntime`**) and the **DeepSeek Harness (DSH) SuperAgent**. You talk naturally to one unified Agent on your desk — interrupting anytime, showing objects or worksheets to the camera, delegating deep research or coding tasks to background DSH Workers in ~22 ms without blocking live conversation, and receiving objective post-session summaries in Feishu.

---

## Architecture Overview

![Kairos Duplex x DeepSeek Harness Architecture](docs/architecture-cover.svg)

### End-to-End Flow

```mermaid
flowchart LR
  Feishu["Feishu Group / DM<br/>(Natural rules &amp; private summaries)"]
  ESP32["ESP32-S3 Edge Device<br/>(USB-Serial or TLS WS · Opus + 2FPS JPEG + LCD)"]
  GW["ESP32 Device Gateway (:8796)<br/>(Qwen Omni Realtime · Barge-in · Foreground Tools)"]
  RT["Kairos Duplex Runtime (:3194)<br/>(RunControl · RunVision · RunCompanion · HarnessBridge)"]
  DSH["DSH SuperAgent Host (:3193)<br/>(Explicit Trigger → Router → Ticket → Worker)"]

  Feishu <-->|"feishu-bridge (:8898)"| RT
  ESP32 <-->|"USB Relay / TLS WS"| GW
  GW <-->|"/utterance · /harness · /run · /say"| RT
  RT -->|"kairos-esp32 Trigger (explicit)"| DSH
  DSH -->|"Worker summary &amp; telemetry"| RT
  RT -->|"Spoken playback / Owner DM"| GW
```

---

## Key Capabilities

| Area | What Kairos Provides |
| --- | --- |
| **Full-Duplex Voice & Vision** | Bidirectional 24 kbps Opus audio and 2 FPS JPEG streaming between ESP32-S3 and Qwen Omni Realtime (`scripts/esp32-device-gateway.mjs`, `scripts/qwen-omni-realtime.mjs`) with cloud `semantic_vad_ec`, instant barge-in, 900 ms silence window, echo-isolated `/say` playback, and `<tts>` verbatim narrator wrapping. |
| **Universal Omni → DSH Bridge** | Foreground `ask_harness` tool (`scripts/duplex-tools.mjs`) delegates heavy research, coding, or file tasks to `HarnessBridge` (`src/harness-bridge.ts`) in ~22 ms. It submits an explicit `kairos-esp32` Trigger so **DSH Router** spawns an isolated **Ticket + Worker**, updates the ESP32 LCD (`THINKING...` / `WORKING...`), and speaks the summary aloud once finished. |
| **Domain-General Proactive Companion** | `DuplexRuntime` (`src/duplex-runtime.ts`) manages agreements, pause/resume timers, visual goal checks (`src/run-vision.ts`), and post-run summaries (`src/run-report.ts`) across any continuous activity (studying, piano, cooking, workouts, writing, etc.). |
| **Hot-Reloadable Living Persona** | `config/KAIROS_PERSONA.md` (loaded by `src/run-companion.ts` via file `mtime`) defines Kairos's personality and proactive emotional encouragement (stage cheers, clean-streak praise, personal-best congratulations) — edit and save with zero restart. |
| **Feishu Group & Private DM Loop** | `scripts/feishu-bridge.mjs` listens across Feishu groups with per-chat group nickname resolution (`chat.nickname.get` → `nicknames.json` → `chat.members.get`), turning natural messages into active agreements and delivering private summaries to the requester (or bound device owner for voice-initiated tasks). |
| **Dual-Transport ESP32-S3 Firmware** | `firmware/lckfb-szpi-idf-minimal/` supports both **USB-Serial Duplex Relay** (`scripts/duplex_usb.py` + `device_usb.c`, zero-Wi-Fi plug-and-play) and **Wi-Fi / LAN / WAN TLS WebSocket** (`wss://<host>:<port>/device`, NVS multi-Wi-Fi, 3s `BOOT` Captive Portal `Kairos-Setup`, and on-demand MJPEG preview). |
| **Classic Memory, Memo-RSI & Living UI** | Also includes the full classic `Event` → `ProactiveUnit` → `Fact` memory model, `EmergentServices` (`src/emergent-services.ts`), optional `Memo-RSI` Python sidecar (`services/memo-rsi-service/`), and the Living Architecture & Status UI (`scripts/status/`, `:3084/architecture`). |

---

## Repository Map

```text
├── config/
│   ├── KAIROS_PERSONA.md          # Hot-reloaded persona & emotional companion style
│   ├── duplex.html                # Kairos Live Duplex Workbench UI (:3194)
│   ├── kairos-memory-rules.md     # Memory & proactive delivery rules
│   └── prompts/                   # Voice front-end & tool prompts
├── firmware/
│   └── lckfb-szpi-idf-minimal/    # ESP-IDF 5.4.5 firmware (USB duplex, TLS WS, Opus, LCD, Wi-Fi NVS)
├── scripts/
│   ├── duplex.ps1                 # Full-Duplex stack launcher (gateway + usb + host + bridge)
│   ├── duplex_usb.py              # USB-Serial high-speed binary relay for ESP32-S3
│   ├── esp32-device-gateway.mjs   # Full-duplex gateway, Qwen Omni session, tools & TTS narrator
│   ├── duplex-tools.mjs           # Foreground tools (ask_harness, control_run, get_weather, inspect_view)
│   ├── feishu-bridge.mjs          # Feishu group/DM bridge with per-chat nickname resolution
│   ├── kairos.cmd / kairos.ps1    # Classic Windows Supervisor & setup wizard
│   ├── esp32-cert-gen.ps1         # Multi-SAN TLS cert & Bearer token generator
│   ├── chmlfrp-setup.ps1          # Optional L4 TCP tunnel helper for WAN ESP32 access
│   ├── export-release.ps1         # Clean open-source release exporter
│   ├── privacy-audit.mjs          # Secret, PII, and local-path leak gate
│   └── status/                    # Status console & Living Architecture UI (:3084)
├── src/
│   ├── index.ts                   # DSH Host plugin entry point
│   ├── duplex-runtime.ts          # Full-duplex orchestrator (runs, vision, companion, harness bridge)
│   ├── harness-bridge.ts          # Universal Omni → DSH explicit Trigger / Worker bridge
│   ├── run-control.ts             # SQLite run lifecycle, timers, pause/resume & voice suppression
│   ├── run-companion.ts           # Proactive cheers, clean-streak praise & personal-best milestones
│   ├── run-vision.ts              # Continuous VLM observation & occlusion gap detection
│   ├── run-planner.ts / report.ts # Intent planner & objective post-run summary generator
│   ├── esp32-kind.ts              # kairos-esp32 SourceKind (scope + outbox channel)
│   └── emergent-services.ts       # Classic Event/Unit/Fact memory & emergent workflows
├── services/
│   └── memo-rsi-service/          # Optional Python FastAPI Memo-Pro-Agent × SCOPE RSI sidecar
└── tests/                         # Vitest & Python regression suites
```

---

## Quick Start (Windows)

### Prerequisites

- **Windows 10/11** with PowerShell 5.1+
- **Node.js** `^22.19 || >=24` and **pnpm**
- **Python** `>=3.11` (for `duplex_usb.py` and optional `services/memo-rsi-service`)
- **Git** and **DeepSeek Harness (DSH)** `>=0.2.1-alpha.2 <0.3.0`

### 1. Clone and Initialize

```powershell
git clone https://github.com/DEYIF/dsh-kairos.git
cd dsh-kairos
.\scripts\kairos.cmd init
```

The `init` wizard (`scripts/setup.ps1`) installs dependencies, builds `lib/index.js`, clones and patches upstream `dsh-superagent-prototype` (into `../dsh-superagent-prototype`), prepares `.env` and `scripts/kairos.config.json`, and links the local DSH profile.

> **Offline / No-API-Key Mode:** Press Enter when prompted for `DASHSCOPE_API_KEY` during `init` to run Memo-RSI with its deterministic in-memory `fake` backend.

### 2. Run Mode A — Full-Duplex Mode (Recommended for Live Voice, Vision & DSH Delegation)

Ensure `KAIROS_VLM_API_KEY` (or `DASHSCOPE_API_KEY` in `.env`) is set, then start the isolated full-duplex stack:

```powershell
.\scripts\duplex.ps1 start
```

`duplex.ps1` automatically:
1. Starts the **ESP32 Device Gateway** (`:8796`) and, if `<Root>\usb.json` is configured, the **USB-Serial Relay** (`duplex_usb.py`).
2. Starts the isolated **DSH SuperAgent Host** (`:3193`) and **Kairos Live Workbench** (`:3194`), auto-syncing `kairos-esp32` into DSH policy so voice `ask_harness` tasks spawn real **Router → Ticket → Worker** flows.
3. Starts the **Feishu Bridge** (`:8898`) when configured.
4. Prints clickable URLs for both the **DSH Full Web UI** (with access token) and the **Kairos Live Workbench** (`http://127.0.0.1:3194/`).

Check status or stop anytime:

```powershell
.\scripts\duplex.ps1 status
.\scripts\duplex.ps1 stop
```

### 3. Run Mode B — Classic Supervisor Mode (With Optional Memo-RSI & Living Architecture UI)

```powershell
.\scripts\kairos.cmd doctor
.\scripts\kairos.cmd install
.\scripts\kairos.cmd start
.\scripts\kairos.cmd status
.\scripts\kairos.cmd status-ui   # http://127.0.0.1:3084/ and /architecture
```

Stop with `.\scripts\kairos.cmd stop`.

---

## Customizing Persona & Proactive Encouragement

Edit [`config/KAIROS_PERSONA.md`](config/KAIROS_PERSONA.md) directly to change Kairos's tone, speaking style, or add your own reference encouragement lines for stage cheers, clean-streak praise, and personal-best records. `RunCompanion` monitors the file's modification time and **hot-reloads changes immediately without restarting**.

---

## Hardware & Channel Setup

### 1. ESP32-S3 Multimodal Device (`firmware/lckfb-szpi-idf-minimal/`)

Two connection modes are supported on the same firmware (`ESP-IDF 5.4.5`):

- **Option A · USB-Serial Duplex Relay (Zero-Wi-Fi, lowest latency)**:
  Flash the board with `idf.py -C firmware\lckfb-szpi-idf-minimal -p <COMx> build flash`, create `<Root>\usb.json` binding your board's serial port, and run `.\scripts\duplex.ps1 start`. Audio (Opus), video (2 FPS JPEG), and LCD status (`THINKING...` / `WORKING...`) stream directly over USB.
- **Option B · Wi-Fi / LAN Hotspot / WAN L4 TCP Tunnel (`wss://<host>:<port>/device`)**:
  1. Generate a multi-SAN TLS certificate and 32-byte Bearer token:
     ```powershell
     .\scripts\esp32-cert-gen.ps1 -PublicHost <tunnel-domain-or-lan-ip> -PublicPort <port>
     ```
  2. Copy `firmware/lckfb-szpi-idf-minimal/main/kairos_secrets.h.example` to `main/kairos_secrets.h`, paste the generated macros and default 2.4 GHz Wi-Fi, then flash.
  3. **Field Wi-Fi switching**: the board remembers up to 4 Wi-Fi networks in NVS. Hold `BOOT` (`GPIO0`) for 3 seconds to open the `Kairos-Setup` Captive Portal (`http://192.168.4.1`). Short-press `BOOT` to toggle autonomous mode (`OFF` / `ON`).
  4. **On-demand MJPEG preview**: open `http://127.0.0.1:3084/` or `GET http://127.0.0.1:<esp32BridgePort>/camera/stream?fps=12&quality=60`.

### 2. Feishu Chat Bridge

1. Install and sign in to `lark-cli` for your Feishu app/bot.
2. Configure `feishuAllowedChats` in `scripts/kairos.config.json` and bind your owner `feishuUserId` (`ou_...`) in your DSH profile's `cordis.patch.yml`.
3. Voice-initiated tasks and reports default to private DM to the bound owner; group-initiated requests deliver private summaries back to the group member who asked.

---

## Development, Testing & Release Hygiene

```powershell
# TypeScript build, typecheck, and full Vitest suite
# Resolves @upstream via $env:DSH_SUPERAGENT_ROOT, ../dsh-superagent-prototype, or ../dsh-superagent-rsi
pnpm check

# Python Memo-RSI service tests
.\services\memo-rsi-service\.venv\Scripts\python.exe -m pytest services\memo-rsi-service\tests

# Export a clean public tree and run the privacy & secret leak gate
.\scripts\export-release.ps1 -TargetDir .tmp-release-audit
node .\scripts\privacy-audit.mjs .tmp-release-audit
```

---

## License & Third-Party Notices

- **Kairos** is released under the [MIT License](LICENSE).
- Upstream [`dsh-superagent-prototype`](https://github.com/deepseek-ai/dsh-superagent-prototype) and [`SCOPE`](https://github.com/JarvisPei/SCOPE) (`scope-optimizer`) are MIT-licensed.
- The optional Memo-RSI backend dynamically clones [`facebookresearch/Memo-Pro-Agent`](https://github.com/facebookresearch/Memo-Pro-Agent) during setup, which is licensed under **CC-BY-NC-4.0 (Non-Commercial)**. Review its license terms before commercial use, or set `"memoRsiEnabled": false` in `scripts/kairos.config.json` to run without it.
