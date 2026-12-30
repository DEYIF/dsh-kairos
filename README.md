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

## Try the session logic

With Git, pnpm and Node.js 22.19+ on the 22.x line or Node.js 24+, run the following in a terminal. The install downloads dependencies. The selected tests use a controlled clock, local SQLite and simulated observations. They need no model credentials, DSH installation or board.

```sh
git clone https://github.com/DEYIF/dsh-kairos.git
cd dsh-kairos
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm exec vitest run tests/episodes.spec.ts tests/run-companion.spec.ts tests/run-report.spec.ts
```

The build produces `lib/index.js`. The tests cover three questions that matter during a real session.

- **Did the same event happen twice?** A sustained observation counts once. Two clear observations let a new event begin.
- **What if the camera lost sight of the activity?** Gaps stay unknown in the report.
- **Was the reminder heard?** Kairos records device playback, interruptions and delivery separately. Playback alone cannot confirm someone heard it.

## Connect the pieces

```mermaid
flowchart LR
  board["ESP32-S3"] <-->|"USB · WSS · WebRTC"| gateway["PC gateway"]
  gateway <-->|"Voice and images"| omni["Qwen Omni Realtime"]
  gateway <-->|"Requests and playback"| kairos["Kairos on DSH"]
  kairos <-->|"Tasks and results"| worker["DSH Router / Worker"]
  kairos <-->|"Chat and history"| home["Kairos Home"]
  kairos <-->|"Requests and private reports"| feishu["Feishu bridge"]
```

| What you want to do | What you need |
| --- | --- |
| Talk, interrupt a reply and ask about the camera view | [Windows setup](docs/guide/windows.md), a compatible DSH installation, the patched SuperAgent, model access and a supported ESP32-S3 board |
| Track an activity and review its timeline | A DSH model with image input for visual checks. Open the [local workbench](http://127.0.0.1:3194/) while the host is running |
| Ask for background research or file work | A configured DSH Router and Worker with access to the requested tools |
| Review the day from a phone | [Kairos Home](docs/guide/windows.md#home) on a trusted LAN, paired from the PC |
| Receive a private report | [Feishu setup](docs/guide/windows.md#feishu) with an authorized bot and recipient |
| Change how Kairos speaks | Edit the [persona](config/KAIROS_PERSONA.md) or follow the [prompt guide in Chinese](config/PROMPTS.md) |

## Before a live session

- Supply model API keys through **environment variables**. Keep them out of files and command history. Review model endpoints before sending audio, images or text.
- Ask everyone in range before enabling capture. Home can retain conversation history and images. The Feishu bridge can receive messages from every group the bot can access.
- Keep credentials, recordings, logs and personal settings private. Review screenshots and diagnostics before sharing them.

## Development

Run `pnpm test:smoke` to check the session logic, workbench assets and release safeguards without a model account. After [setting up the upstream checkout](docs/guide/windows.md), run `pnpm check` for the build, type check and full Vitest suite. Vitest looks for `DSH_SUPERAGENT_ROOT`, then an installed sibling `dsh-superagent-prototype` or `dsh-superagent-rsi` checkout.

Use `pnpm hooks:install` once per clone to enable local commit and push checks. Run `pnpm privacy:check` to inspect the staged snapshot. Review `git diff --cached` as well.

The push check inspects every outgoing commit, including earlier versions of deleted files. If a credential has already been shared, revoke it with the provider before replacing it. Never attach private logs or recordings to a public issue.

Kairos uses the [MIT license](LICENSE). The optional classic memory service uses [Memo-Pro-Agent](https://github.com/facebookresearch/Memo-Pro-Agent), licensed separately under **CC BY-NC 4.0**. The duplex setup skips that dependency.
