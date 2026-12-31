<div align="center">
  <img src="docs/guide/kairos.svg" width="100%" alt="Kairos">
  <p><strong>A voice companion that can follow an activity from the first instruction to the final recap.</strong></p>
  <p>English · <a href="README_zh.md">简体中文</a> · <a href="docs/guide/windows.md">Windows setup</a> · <a href="LICENSE">MIT</a></p>
</div>

> “I’m rehearsing for ten minutes. If the whiteboard goes out of frame, let me know.”
>
> “Pause for a second. What’s a clearer way to explain this diagram?”
>
> “Okay, resume. At the end, tell me how many reminders you played.”

Kairos is a **DeepSeek Harness (DSH) plugin**. An ESP32-S3 streams audio and camera frames to a gateway on your PC. Qwen Omni handles the live conversation. Kairos keeps track of the session, checks the visual conditions you set and can hand longer tasks to a DSH Worker while you keep talking.

The example above illustrates a request you can try. The bundled prompts and interfaces are primarily in Chinese.

## Check a clean clone

Use Git, Node.js 24 and pnpm. Node 22.x from 22.19 is also supported. These checks need no hardware, model credentials or neighboring repository.

```powershell
git clone https://github.com/DEYIF/dsh-kairos.git
cd dsh-kairos
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm test:smoke
```

Expect `lib/index.js` and passing offline checks for playback receipts, proactive behavior, permissions, linked memory, the workbench and setup. Browser and Windows checks skip when their prerequisites are absent.

## Run the Host, workbench and App

Install DeepSeek Harness desktop on Windows. Run the following in your own PowerShell window from the repository root. Setup downloads, patches and builds a neighboring [Superagent](https://github.com/deepseek-ai/dsh-superagent-prototype). If you already have a checkout there, select a dedicated path in the [Windows guide](docs/guide/windows.md) first.

```powershell
.\scripts\kairos.cmd init
.\scripts\kairos.cmd doctor -HostReady
.\scripts\home.ps1 setup -Days 1
.\scripts\kairos.cmd host
.\scripts\home.ps1 start
```

1. Open [DSH](http://127.0.0.1:3193/) and select **Kairos** in the sidebar. Use the private sign-in link in the local Host log if prompted.
2. Check the [workbench](http://127.0.0.1:3194/). An offline device is expected without a board.
3. In the [Kairos App](http://127.0.0.1:3195/), send `记住：Spare key in the blue box #Rehearsal`. Look for the note in [global memory](http://127.0.0.1:3194/memory). Send `忘记：Spare key in the blue box #Rehearsal` to remove it. These exact commands work without a model.
4. With a model configured in DSH, save the note again and ask where the spare key is. The private Router can search notes and expand a tag to related notes and recent, visible records. Natural language answers depend on model tool use.

The two `home.ps1` steps enable the optional App with one day of Home history. Stop with `.\scripts\home.ps1 stop` and `.\scripts\kairos.cmd stop`. See the [Windows guide](docs/guide/windows.md) for WebRTC, phone pairing, Feishu and optional services.

## Code map

| Task | Start here |
| --- | --- |
| Follow one Agent across foreground and background | [Live architecture](http://127.0.0.1:3194/architecture) · [Host entry](src/index.ts) · [Runtime](src/duplex-runtime.ts) |
| Trace audio, video, interruptions and narration | [Gateway](scripts/esp32-device-gateway.mjs) · [Session](scripts/duplex-session.mjs) · [ESP-IDF project](firmware/lckfb-szpi-idf-minimal) |
| Track proactive services, study and delivery | [Runs](src/run-control.ts) · [Vision](src/run-vision.ts) · [Study](src/study) · [DSH bridge](src/harness-bridge.ts) |
| Understand the App and memory | [UI](config/home) · [Server](scripts/home/server.mjs) · [Router](src/household.ts) · [Global memory](src/global-memory.ts) |
| Edit prompts or run all tests | [Prompt guide](config/PROMPTS.md) · [Developer instructions](AGENTS.md) |

Long-term notes belong to the current device binding. The paired App's Router can only reply privately after reading them. Public voice, groups, automatic reviews and Workers cannot directly query those notes. The historical Memo-RSI graph stays local. Rebinding isolates previous records. Ordinary activity and conversation keep their existing retention periods.

Kairos uses the [MIT license](LICENSE). The optional [Memo-RSI service](services/memo-rsi-service/README.md) uses [Memo-Pro-Agent](https://github.com/facebookresearch/Memo-Pro-Agent), licensed separately under CC BY-NC 4.0. Default setup skips it.
