# Working on Kairos

This repository is a DeepSeek Harness Host plugin on `main`. Start with [README](README.md) or [中文说明](README_zh.md) and the [Windows runbook](docs/guide/windows.md). Use [config/PROMPTS.md](config/PROMPTS.md) for the prompt map.

## Boundaries

- The runtime starts in [scripts/duplex.ps1](scripts/duplex.ps1) and [src/index.ts](src/index.ts). Without `KAIROS_DUPLEX_ROOT` the plugin remains idle. The DSH sidebar lives in [client.js](client.js). The launcher's `setup` command creates the profile and local credentials. `host` runs without hardware. `start` also starts the device gateway and any configured Feishu bridge.
- [src/duplex-runtime.ts](src/duplex-runtime.ts) owns the clock, grant, SQLite store, activity planning, vision, companion, delivery and background work. [src/run-panel.ts](src/run-panel.ts) serves the loopback workbench, architecture and memory pages. [scripts/home/server.mjs](scripts/home/server.mjs) handles App sessions. Keep pairing, origin, epoch and per-record visibility checks intact.
- [src/household-router.ts](src/household-router.ts) scopes each master turn. [src/household.ts](src/household.ts) opens long-term search only in private App requests. [src/global-memory.ts](src/global-memory.ts) links tagged notes with the visible scene. [src/memo-ledger.ts](src/memo-ledger.ts) checks a local read-only Memo-RSI snapshot. Exclude pre-binding, unscoped, revoked and mismatched data including indirect context. A long-term hit permits only a private reply. Never copy the graph into shared prompts or a Worker. Recheck authorization at execution and display.
- [scripts/esp32-device-gateway.mjs](scripts/esp32-device-gateway.mjs) handles WebRTC, Wi-Fi WebSocket and USB relay connections. [scripts/duplex-session.mjs](scripts/duplex-session.mjs) manages Omni. All three firmware variants share [one IDF project](firmware/lckfb-szpi-idf-minimal). Select one matching build directory and transport. Never flash, reset or probe a board unless specifically authorized and matched to the private `usb.json`. Preserve the current build, recovery material and credentials.
- Keep voice, proactive service, App and DSH work coherent as one Agent. Record foreground questions silently. Keep verbatim `<tts>` narration and anti-reply instructions. After awaiting planning, recheck `viaHarness`. Ignore unrelated `run-*` settlements in the Harness bridge. Keep DSH Router → Ticket → Worker completion independent of an activity's own delivery.
- Voice tasks and reports default to the bound owner's private DM. Group requests return privately to the requesting member. Handle `played`, interruption, cancellation and uncertain receipts separately. Preserve permission, cooldown, retry and duplicate-suppression rules. Keep general activity logic independent of the optional [study module](src/study).

## Development and checks

Use Node 24 or 22.x from 22.19 and pnpm. Use strict TypeScript, ESM, explicit `.ts` source imports, two spaces, single quotes and no statement terminators. Use four spaces and snake_case in C. Keep Windows PowerShell 5.1 compatibility and UTF-8 BOM for PowerShell files containing Chinese text.

```powershell
pnpm install --frozen-lockfile
pnpm hooks:install
pnpm build
pnpm typecheck
pnpm test:smoke
```

For full tests, install the pinned, patched Superagent using [setup](scripts/setup.ps1) in a dedicated checkout. Vitest uses `DSH_SUPERAGENT_ROOT` or a sibling `dsh-superagent-prototype` or `dsh-superagent-rsi`. Prefer an explicit path when multiple checkouts exist. A Node-only clone does not include Engine fixtures.

```powershell
pnpm check
pnpm exec vitest run tests/household.spec.ts tests/global-memory.spec.ts tests/duplex-runtime.spec.ts tests/harness-bridge.spec.ts
node --check client.js
```

- Run `node --check` for edited JS modules and parse edited PowerShell scripts with `System.Management.Automation.Language.Parser`. Use temporary state, controlled timestamps and synthetic devices. Test actual tool boundaries and playback receipts. Browser and hardware acceptance are distinct from model-free tests. The [guide](docs/guide/windows.md) covers browser, USB, Python and separate profile checks.
- Keep raw identifiers, access links, API keys, pairing data, private configuration, logs, snapshots, binaries and local notes out of Git and output. Never clean an ignored runtime directory by wildcard. Use a dedicated profile, root, data directory and ports to test a second checkout. Respect `.offline-only`.
- Stage only intended files. Run `git diff --cached --check` and `pnpm privacy:check`. Use short imperative conventional commit subjects. Publish only on explicit user authorization.
