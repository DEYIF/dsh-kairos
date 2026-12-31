# Run Kairos on Windows

[README](../../README.md) · [中文版](windows_zh.md) · [Developer instructions](../../AGENTS.md)

Run the offline checks in the README first. Use PowerShell from the repository root except for firmware builds. You can verify the Host, workbench and local App before connecting a model, board, phone, Feishu bot or Python service.

## 1. Prepare the independent profile

Install Git for Windows, Node 24, pnpm and DeepSeek Harness desktop. The declared DSH range is `>=0.2.1-alpha.2 <0.3.0`. CI uses `pnpm@12.23.0`. Review your workspace and tool permissions because Workers can run commands as your OS account.

```powershell
.\scripts\kairos.cmd init
.\scripts\kairos.cmd doctor -HostReady
```

`init` runs [setup.ps1](../../scripts/setup.ps1). It installs locked dependencies, builds Kairos, prepares `dsh-superagent-prototype` at `8c32a9dc`, applies the [patch](../../patches/dsh-superagent-rsi.patch), builds the upstream and adjusts Windows path handling. First setup needs network access. It defaults to a sibling checkout. **Setup patches and builds an existing checkout too.** If you have other work there, set `DSH_SUPERAGENT_ROOT` to an unused dedicated path first. Setup never resets an existing checkout. Use `.\scripts\setup.ps1 -SkipSuperagent` if you already have the matching patched build.

| Location | Purpose |
| --- | --- |
| `scripts/kairos.config.json` | Private paths, ports and optional Feishu settings from the [example](../../scripts/kairos.config.example.json). Setup preserves existing files |
| `$HOME\.dsh\profiles\kairos-duplex` | Independent DSH profile with junctions to both plugins. Its `cordis.patch.yml` is initialized once |
| `../Kairos/duplex` | Runtime root for `runs.sqlite`, Home, DSH state, local tokens, permissions and logs. Use the same `KAIROS_DUPLEX_ROOT` or `-Root` for all commands |
| `%LOCALAPPDATA%\Kairos\data` | Default `dataDir` for a new install. Holds `device-gateway` certificates, credentials and the optional `memo-rsi` snapshot. Existing installs keep their paths |

For a nonstandard desktop install set `DSH_EXE` to the full path of `DeepSeek Harness.exe` before first setup. In an existing private config verify `dshExe` and `dshCli`. The latter normally ends in `resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js`. Verify links with `.\scripts\duplex.ps1 setup`. If the junctions point to another clone, use the second profile example below. Setup works without a historical base profile, GitHub login or supervisor.

## 2. Run and test without hardware

```powershell
.\scripts\home.ps1 setup -Days 1
.\scripts\duplex.ps1 host
.\scripts\home.ps1 start
.\scripts\duplex.ps1 status
```

Home setup enables history for 1 or 7 days. Get consent first. For just the Host and workbench, skip both Home steps. When enabling Home, run its setup before starting the Host and gateway.

| Page | What to check |
| --- | --- |
| [DSH 3193](http://127.0.0.1:3193/) | For an initial 401 open the newest `host-*.out` under the runtime root's `logs` locally. Keep its sign-in link private. Select Kairos in the sidebar and check the status cards and links |
| [Workbench 3194](http://127.0.0.1:3194/) | An offline board is expected. Inspect activities and open the [architecture view](http://127.0.0.1:3194/architecture) |
| [App 3195](http://127.0.0.1:3195/) | Loopback pairs automatically. Send `记住：Spare key in the blue box #Rehearsal` and `记住：Rehearsal moved to Wednesday #Rehearsal` |
| [Global memory](http://127.0.0.1:3194/memory) | Click the tag to view both notes. Send `忘记：Spare key in the blue box #Rehearsal` to remove the first note. Deletion by text requires a unique exact match. You can also delete it locally |

After configuring a model in the current DSH profile, ask what changed about rehearsal. The private Router can `search` and `expand` via `kairos_home`. When it finds long-term memory it can only reply to the App. Shared tags indicate related evidence. Notes persist for this binding, while rebindings isolate prior records. Home retention, activity cleanup and long-term memory have separate lifetimes. See [Memo-RSI](../../services/memo-rsi-service/README.md).

## 3. Device and realtime models

Provide credentials in the launching terminal. The project does not load a repository `.env`. Keep keys out of arguments, Git, firmware and chat.

```powershell
$env:KAIROS_VLM_API_KEY = [System.Net.NetworkCredential]::new('', (Read-Host 'Qwen API key' -AsSecureString)).Password
```

| Setting | Use |
| --- | --- |
| `KAIROS_VLM_API_KEY`, `KAIROS_OMNI_URL` | Qwen gateway key and optional realtime WebSocket endpoint. Check access to `esp32OmniModel` and `esp32OmniVoice` |
| `KAIROS_VLM_URL`, `KAIROS_VLM_MODEL` | Compatible HTTP endpoint and model for gateway image tools |
| `KAIROS_HARNESS_VISION_MODEL` | Image-capable DSH model for continuous checks. Use DSH login or an appropriate `DEEPSEEK_API_KEY` |

The [current firmware](../../firmware/lckfb-szpi-idf-minimal) targets the LCKFB SZPI ESP32-S3 with ESP-IDF 5.4.5. Gateway control is on loopback port 8796. The TLS device listener uses 8799. Use a board-accessible LAN interface for `esp32GatewayHost`. Generate a certificate for the address the board connects to on a new installation. Keep an existing matched certificate and key.

```powershell
$lan = Read-Host 'PC LAN IPv4'
.\scripts\esp32-cert-gen.ps1 -PublicHost $lan
```

The script protects existing keys and certificates. Intentional rotation with `-RotateCertificate` or `-RotateToken` requires a matching board update. For wireless use copy `main/kairos_secrets.h.example` to the ignored `main/kairos_secrets.h` and privately set the 2.4 GHz network, WSS URL, certificate and local `device.token`. Keep builds private. Run the following from the firmware directory in an ESP-IDF terminal. Build just the chosen transport.

```powershell
$env:IDF_TARGET = 'esp32s3'
python -X utf8 rtc_components/kairos_rtc/prepare.py
idf.py -B build/rtc8b -D KAIROS_WEBRTC=ON -D KAIROS_USB_SERIAL=OFF build
```

WebRTC is the current transport. [Peer preparation](../../firmware/lckfb-szpi-idf-minimal/rtc_components/kairos_rtc/README.md) needs network access the first time. Two optional transports share the same project.

| Optional transport | Build command |
| --- | --- |
| Wi-Fi WebSocket | `idf.py -B build/wifi -D KAIROS_WEBRTC=OFF -D KAIROS_USB_SERIAL=OFF build` |
| USB serial | `idf.py -B build/usb -D KAIROS_WEBRTC=OFF -D KAIROS_USB_SERIAL=ON build` |

USB needs the local gateway certificate and a Python 3.11+ environment with `pyserial`, `websockets>=15` and `esptool`. Set `KAIROS_USB_PYTHON` to the interpreter path. Keep the board's `port`, `serial` and `device` (default `lckfb-szpi`) in the private runtime root's `usb.json`. Back up the device and match the binding before any flash. Never probe, reset or flash unrelated ports.

Return to the repository root and stop any separate test instance before connecting a board. The launcher remembers the last successful selection.

```powershell
.\scripts\duplex.ps1 start -Transport webrtc
.\scripts\duplex.ps1 status
```

Use `wifi` or `usb` for a matching alternative. Stop the previous gateway and USB relay before switching. `auto` may start an existing bound USB relay. Wireless modes need no USB connection. Check `connected`, `transport` and `firmwareBuild`. With consent, enable the board and check `autonomous` and `omniReady`. Ask a question, interrupt and resume. Start a short activity and confirm a reminder plays once. Follow a background request from Router to Ticket, Worker, Outbox and a device `played` receipt. Queued delivery alone does not confirm playback.

## 4. Optional connections

**Phone**   Stop Home with `.\scripts\home.ps1 stop`. Supply `-Address $lan` to both `home.ps1 setup -Days 1` and `home.ps1 start` on a trusted LAN. Generate a one-time code in the desktop App settings. Check the certificate fingerprint and pair over the phone HTTPS address. Stopping the server keeps capture settings. To disable capture use `.\scripts\home.ps1 disable` and restart Host and gateway. Existing history is preserved.

**Feishu**   Skipped by default. Use a dedicated authenticated `lark-cli` bot with message subscription, detail and private reply permissions. A nonempty `feishuAllowedChats` enables the bridge with `start`. You can also use `.\scripts\duplex.ps1 bridge`. Under the `*` grant all groups accessible to the bot are received, even when individual groups are configured. Restrict bot membership to limit intake. A private `chats.json` array of objects with `id` and `label` in the runtime root can name groups. Set `feishuUserId` before first setup or update the same field under `dsh-kairos` in the existing profile. Changing owners isolates previous memory. Group requests return privately to their sender. Device tasks default to the owner. Avoid two consumers for one bot.

**Memo-RSI**   Use the [standalone service instructions](../../services/memo-rsi-service/README.md) if needed. The main runtime and existing snapshot viewer work with the service offline.

## 5. Stop, upgrade or run a second clone

```powershell
.\scripts\home.ps1 stop
.\scripts\duplex.ps1 stop
```

Before upgrading, back up the runtime root, device data directory and DSH profile. Preserve the matched certificate, device token, binding, data and working Superagent junction. During a maintenance window update the checkout, run `pnpm install --frozen-lockfile` and `pnpm build`, then start with the same profile and root. Legacy scheduler entry points only display a migration message. The old status service and scheduled tasks are unnecessary.

In a separate clean clone use dedicated paths and free ports. This example is local only. After setup change the private `esp32BridgePort` and `esp32GatewayPort` to unused ports 8896 and 8897 before starting the Host to avoid contacting another gateway. Restore these variables and arguments in every new terminal.

```powershell
$lab = Join-Path $env:LOCALAPPDATA 'KairosLab'
$env:KAIROS_DUPLEX_ROOT = Join-Path $lab 'duplex'
$env:DSH_SUPERAGENT_ROOT = Join-Path $lab 'dsh-superagent-prototype'
.\scripts\setup.ps1 -DataDir (Join-Path $lab 'data') -ProfileName kairos-lab -ServerPort 3293
# Update the two private gateway ports before continuing.
$ports = @{ ProfileName='kairos-lab'; ServerPort=3293; UiPort=3294; HomePort=3295; BridgePort=8899 }
.\scripts\home.ps1 setup -Days 1
.\scripts\duplex.ps1 host @ports
.\scripts\home.ps1 start -HomePort 3295 -UiPort 3294
.\scripts\home.ps1 stop
.\scripts\duplex.ps1 stop-host @ports
```

## 6. Full checks

`pnpm check` needs the patched upstream source and dependencies. For integration tests alone, `.\scripts\setup.ps1 -NonInteractive -SkipDshProfile` prepares them. For browser tests set `KAIROS_STUDY_BROWSER` to the absolute path of an installed Playwright module with Chromium available. Run USB protocol tests with `& $env:KAIROS_USB_PYTHON tests\duplex_usb_test.py`. They use simulated ports. The [hardware test](../../tests/esp32-live.spec.ts) needs explicit opt-in and a specific board.
