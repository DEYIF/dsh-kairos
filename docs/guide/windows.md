# Run Kairos on Windows

[English README](../../README.md) · [简体中文](windows_zh.md)

Start with the build and three offline test suites in the README. The steps below connect the real services. They use PowerShell from the repository root unless a step says otherwise. The first session uses a Wi-Fi board and leaves Feishu and Home off.

## 1. Prepare DeepSeek Harness

Install DeepSeek Harness (DSH) desktop with the `dsh` CLI on your PATH. The plugin declares DSH `>=0.2.1-alpha.2 <0.3.0`. Check that a normal DSH conversation works. A Worker can run commands with your OS account’s access, so use an account and workspace appropriate for the tasks you allow.

```powershell
.\scripts\kairos.cmd init -SkipPython
```

Agree to link the two plugins to the `kairos` profile. The wizard builds Kairos, prepares the [upstream SuperAgent](https://github.com/deepseek-ai/dsh-superagent-prototype), applies the [Kairos patch](../../patches/dsh-superagent-rsi.patch), and creates a private `scripts/kairos.config.json`. It can modify an existing upstream checkout, so use a clean checkout. New installs use the sibling directory `dsh-superagent-prototype`. The optional Python memory service is skipped.

Check the generated paths for `dshExe` and `dshCli`. For a duplex-only installation set `memoRsiEnabled` to `false` in the private JSON. Confirm the two local plugin links under `$HOME\.dsh\profiles\kairos\node_modules`.

Merge the following entries into **the base profile’s** `$HOME\.dsh\profiles\kairos\cordis.patch.yml` before the first duplex setup. Keep existing unrelated entries and replace the placeholders with the absolute paths from the private JSON using forward slashes. Preserve the four spaces before each setting. The launcher uses these lines to create the separate `kairos-duplex` profile.

```yaml
- id: webserver
  config:
    host: 127.0.0.1
    port: 3083
- id: dsh-superagent
  config:
    stateDir: '<stateDir>'
    localMode: true
- id: dsh-kairos
  config:
    dataDir: '<dataDir>'
    configDir: '<configDir>'
    memoRsiUrl: ''
    ambientEnabled: false
    workspaceDir: ''
```

```powershell
.\scripts\duplex.ps1 setup
```

The default runtime directory is `../Kairos/duplex` beside the checkout. To change it, pass the same absolute `-Root` to every duplex and Home command. Keep the directory outside the checkout. If you see `Profile template mismatch`, check the fields and indentation above. Setup creates the duplex patch only once. Later changes such as the Feishu owner must also be made in the duplex profile. With the GitHub source disabled, the patched SuperAgent’s `localMode` lets you use Kairos without connecting a GitHub account.

## 2. Configure model access

Upgrading from a previous version? Move any settings from `.env` into the launcher’s environment and check that the service can read them before removing the old file. Kairos no longer reads a project `.env`.

Use your credential manager to inject environment variables into the launching terminal. For a one-session prompt, run this in the same PowerShell window.

```powershell
$env:KAIROS_VLM_API_KEY = [System.Net.NetworkCredential]::new('', (Read-Host 'Qwen API key' -AsSecureString)).Password
```

| Setting | Used for |
| --- | --- |
| `KAIROS_VLM_API_KEY` | Gateway access to Omni Realtime and image tools. The account must have access to the configured models |
| `KAIROS_OMNI_URL` | Provider’s realtime WebSocket endpoint. The model and voice are `esp32OmniModel` and `esp32OmniVoice` in the private JSON |
| `KAIROS_VLM_URL`, `KAIROS_VLM_MODEL` | Compatible HTTP endpoint and model for gateway image tools |
| `DEEPSEEK_API_KEY` | DSH vision authentication if you do not use a signed-in DSH account |
| `KAIROS_HARNESS_VISION_MODEL` | Image-capable DSH model for ongoing visual checks |

Review the [gateway defaults](../../scripts/qwen-omni-realtime.mjs) and [launcher defaults](../../scripts/duplex.ps1) first. Override them to match your provider and region before connecting. Keep API keys out of project files, profiles, URLs and firmware. Restart the affected process after changing its environment.

## 3. Connect a board

The [firmware](../../firmware/lckfb-szpi-idf-minimal) targets the LCKFB SZPI ESP32-S3 board. Use ESP-IDF 5.4.5 and OpenSSL or Git for Windows. For a new wireless installation, set `esp32GatewayHost` to a LAN interface reachable from the board. The certificate must match the hostname or address the board uses. Generating it again replaces the previous certificate and private key.

```powershell
$lan = Read-Host 'PC LAN IPv4 address'
.\scripts\esp32-cert-gen.ps1 -PublicHost $lan
```

In the firmware directory, copy `main/kairos_secrets.h.example` to the ignored `main/kairos_secrets.h`. Configure the 2.4 GHz network, generated WSS URL, certificate and device token locally. Keep the header and built images private. In an ESP-IDF terminal, from the firmware directory, build **one** transport.

| Transport | Build command |
| --- | --- |
| Wi-Fi WebSocket | `idf.py -B build/wifi build` |
| LAN WebRTC | Run `python -X utf8 rtc_components/kairos_rtc/prepare.py` first, then `idf.py -B build/rtc -D KAIROS_WEBRTC=ON build`. The board uses WSS signaling and direct UDP |
| USB serial | `idf.py -B build/usb -D KAIROS_USB_SERIAL=ON build`. The relay uses the local gateway certificate and token. Skip the Wi-Fi header |

Before flashing, back up the board and verify its port and serial number against your private `usb.json` in the duplex root. It holds `port`, `serial` and `device` (default `lckfb-szpi`). Flash only that bound board with the matching build. For USB, generate the gateway certificate for `127.0.0.1` on first setup, install `pyserial`, `websockets>=15` and `esptool` in a Python 3.11+ environment, and point `KAIROS_USB_PYTHON` at its Python executable.

## 4. Start and verify

Back at the repository root, start the gateway and host separately for a first session without Feishu.

```powershell
.\scripts\duplex.ps1 gateway -Transport wifi
.\scripts\duplex.ps1 host
.\scripts\duplex.ps1 status
```

For WebRTC substitute `webrtc`. For USB substitute `usb` and also run `.\scripts\duplex.ps1 usb` after starting the gateway. Stop before switching transports.

Open the [workbench](http://127.0.0.1:3194/). Check `connected`, then enable the device with a short BOOT press after everyone present agrees. Look for `autonomous` and `omniReady`. Ask a short question and listen for the reply. Try “开始排练两分钟，白板移出画面就提醒我” and look for a new activity in the workbench. The [DSH console](http://127.0.0.1:3193/) shows background work. Treat any first-login link in the host log as private.

If disconnected, compare the board’s firmware, configured port, certificate and selected transport. If voice works but checks stay unknown, verify the DSH model supports image input. Stop the duplex services with `.\scripts\duplex.ps1 stop`. Closing the browser leaves them running.

## Home

Home can retain images and conversation history for 1 or 7 days. With duplex stopped, run the following for one day of history.

```powershell
.\scripts\home.ps1 setup -Days 1
.\scripts\duplex.ps1 gateway -Transport wifi
.\scripts\duplex.ps1 host
.\scripts\home.ps1 start
```

Open [Home on this PC](http://127.0.0.1:3195/). For phone access, stop the Home server with `.\scripts\home.ps1 stop` and restart it with `.\scripts\home.ps1 start -Address $lan`. On a trusted LAN, open the HTTPS address displayed by the PC, verify the certificate fingerprint, and enter the one-time code from **设置 → 生成手机配对码** on the PC within five minutes.

Stopping the web server leaves capture enabled. To stop Home capture, run `.\scripts\home.ps1 disable` and restart the duplex gateway and host. Existing history is retained.

## Feishu

Use a dedicated bot with an authenticated `lark-cli` and permissions for message events, message details and private replies. Check exactly which groups the bot can access. The default duplex grant can include **all accessible groups**. Set `feishuUserId` in the private duplex profile under `dsh-kairos.config` for the device owner, then restart the host.

Start the bridge with `.\scripts\duplex.ps1 bridge`. With a configured bot, `.\scripts\duplex.ps1 start -Transport wifi` starts the full stack including the bridge. Voice reports default to a private message to the owner. Group requests route private reports to the requester when sharing is authorized.

## Classic supervisor

The classic service provides a [local status console](http://127.0.0.1:3084/) and optional memory processing. Stop duplex before running both modes against the same board or Feishu bot. The classic supervisor is a Windows scheduled task. Supply its credentials through the task’s environment or the Windows user environment. Variables set in an interactive shell may be unavailable to it.

Run `.\scripts\kairos.cmd doctor` to check prerequisites. To register the task, use `.\scripts\kairos.cmd install`. Then use `.\scripts\kairos.cmd start`, `.\scripts\kairos.cmd status-ui` and `.\scripts\kairos.cmd stop`. The optional Feishu bridge requires `KAIROS_FEISHU_SEND_TOKEN`.

To enable Memo-RSI, review the [separate license](../../README.md#development), rerun initialization without `-SkipPython` using Python 3.11+, set `memoRsiEnabled` to `true`, and set the base profile’s `memoRsiUrl` to the local service address (default `http://127.0.0.1:8795`). For a custom model endpoint, supply `MEMO_RSI_API_KEY` through the service environment.

For the optional ChmlFrp helper, supply `KAIROS_CHMLFRP_TOKEN` in the environment of the running client. The generated configuration references the variable by name. Check that your client supports [frp environment templates](https://gofrp.org/en/docs/features/common/configure/#template-rendering) before enabling a tunnel.
