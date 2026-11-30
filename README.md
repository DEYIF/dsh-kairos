# Kairos

**把 DSH 变成会记事、会主动推进、也能在需要时感知现场的个人 Agent。**

Kairos 是 DeepSeek Harness 的 Host 插件。它不重写 agent runtime，而是在
`dsh-superagent` 之上增加长期记忆、主动服务、到期决策、Ticket/Worker 和通知
Channel。当前版本的重点不是“做一个聊天窗口”，而是回答：

> 用户在聊天里说“下周三下午三点评审，我还没准备材料”。
> 系统记住这件事，在合适的时间提醒、准备交付物，并把结果送回原会话；
> 如果用户改期或取消，相关服务要一起调整。

## News

- **2026-11-28 · Sense 多模态窗口**：ESP32 的一次 Sense 是 5 秒窗口，采集 5 帧图像和 1 段
  音频；原始文件落在 dataDir，Qwen VLM/ASR 生成带 `sessionId` 的 Observation。
- **2026-11-28 · 设备到提醒的闭环**：`Fact.interruptionPolicy = sense` 的提醒到期后不直接
  播放，而是先让 Router 调用 `kairos_device_sense`，再由 Router 用
  `kairos_fact_deliver` 选择语音或文字。摄像头遮挡时默认语音。
- **2026-11-28 · 最小 ESP-IDF 固件**：`firmware/lckfb-szpi-idf-minimal` 只保留摄像头、
  麦克风、扬声器，共用一条新 I2C 总线；不再依赖完整官方 LVGL 工程。

## 当前状态

| 领域 | 状态 |
|---|---|
| 事件记忆 | Event + facts/cues/links，更新递增 revision |
| 主动服务单元 | 一个事件可派生多个服务；事件变化后 Unit stale，Router 全量重建 |
| 提醒投递 | `direct` 立即发送；`sense` 先感知再决定语音/文字/两者 |
| 多 Channel | 飞书、ESP32 语音、文件 Outbox；按 importance/targets 选择 |
| Ticket/Worker | 上游 Policy/Eval/Ticket/Worker，完成后回投文字和附件 |
| 多模态理解 | Qwen VLM/ASR 或 OpenAI-compatible provider；空内容不伪造 Observation |
| 设备固件 | 最小 IDF 固件：真实摄像头、录音、5 秒 Sense、TTS 播放 |
| 屏幕/触控 | 最小固件不含屏幕/触控；官方 BSP 仍在未来工作里 |
| 持续感知 | 不支持；Sense/observe/listen 都必须显式触发 |

### 诚实边界

- 最小固件没有屏幕、触摸、LVGL 或物理按钮，不能拿它演示屏幕 UI。
- Sense 是显式窗口，不是“一直开着的摄像头”；也没有唤醒词。
- 麦克风只负责录音，ASR 在 Host 侧完成；安静环境下转写可能为空，这是合法结果。
- 摄像头已经由最小固件输出真实 RGB565 画面；旧 ESPHome 路线的黑图问题不再代表当前固件。
- `data/` 只应保存运行状态和原始 media；可编辑 prompt 在 `configDir`。

## 架构

```text
              飞书群 / 聊天入口
                    │
                    ▼
          kairos-inbox Source（去重、批处理）
                    │
                    └── Sessions.prompt(masterId, ..., "queue")
                                      │
                                      ▼
                                   Router
                     ┌────────────────┼────────────────┐
                     │                │                │
                     ▼                ▼                ▼
              Event/Fact/Unit   ObservationStore   Ticket/Worker
              长期记忆与调度      感知证据            执行与回投
                     │
                     │ due / stale
                     ▼
          watchMemory / watchUnits / watchAgenda
                     │
                     ├── direct：立即 Channel.send
                     │
                     └── sense：先 prompt Router
                              │
                              ▼
                    kairos_device_sense
                              │
                              ▼
              ESP32 bridge :8790  ──────────────┐
                /snapshot /record /sense         │
                              │                   │
                              ▼                   │
              最小 IDF 固件 :8080                 │
              camera + mic + speaker              │
                              │                   │
                              ▼                   │
              5 帧 + 5 秒音频 → Qwen VLM/ASR      │
                              │                   │
                              ▼                   │
              Observation（summary/transcript）   │
                              │                   │
                              ▼                   │
              Router 调 kairos_fact_deliver ──────┘
                 ├── voice → ESP32 /say
                 └── text  → 飞书 / Outbox
```

### 目录边界

| 目录 | 内容 | 是否进 Git |
|---|---|---|
| `src/` | Host 插件、记忆、调度、Channel、工具 | 是 |
| `client.js` | DSH 只读面板 | 是 |
| `config/` | 可编辑 prompt、规则、工具说明 | 是 |
| `firmware/` | ESP32 固件源码和说明 | 是 |
| `scripts/` | 宿主启动、飞书 bridge、ESP32 bridge | 是 |
| `tests/` | Node 单元/集成测试 | 是 |
| `dataDir` | `state.json`、work、tts、voice、observations、logs、run | 否 |
| `configDir` | 运行时可编辑配置副本；默认用仓库的 `config/` | 运行数据 |

`dataDir` 和 `configDir` 都可以在 DSH 插件设置里指定。默认位置：

- Windows data：`%LOCALAPPDATA%\Kairos\data`
- Windows config：`%APPDATA%\Kairos\config`
- macOS：`~/Library/Application Support/Kairos/{data,config}`
- Linux：`$XDG_DATA_HOME/kairos` 和 `$XDG_CONFIG_HOME/kairos`

当前开发机使用 `E:\Kairos\data` 和仓库内的 `E:\dsh-kairos\config`。

## 记忆模型

```text
Event
 ├── EventFact（事件里的事实，可带 observationIds）
 ├── cues（时间/条件线索）
 └── revision

ProactiveUnit（事件的服务边界）
 ├── reminder  Fact(delivery=notify)
 ├── outline   Fact(delivery=ticket)
 └── 其他 serviceKey

Observation（证据，不是确定性记忆）
 ├── sessionId
 ├── frames[] / audio
 ├── summary / transcript
 └── model/confidence

Fact（可调度动作）
 ├── delivery = notify | ticket
 ├── interruptionPolicy = direct | sense
 ├── channels[]
 └── observationIds[]
```

几条规则：

1. **Router 是唯一记忆写入者**。模型只输出 Observation，事件/事实/服务的写入通过工具完成。
2. **Observation 是证据，不是事实**。是否从观察变成 Fact，由 Router 决定。
3. **Unit 是重审边界**。事件更新时 Unit 先 stale，所有子服务暂停；Router 重建后旧服务按 `serviceKey` 取消/更新。
4. **到期只在一个地方发生**。`watchMemory` 负责 Fact 到期；`sense` 只是把“发不发/怎么发”推迟到 Router 决策，不新增第二套调度器。

## 主要能力

- Event 记忆、事件关联修改、向前 links 的有限跳检索。
- 一个事件派生多个主动服务；`serviceKey` 稳定更新。
- `interruptionPolicy=sense` 的提醒：先 Sense，再选 voice/text/both。
- 飞书入站、文字/文件回投；ESP32 TTS；文件 Outbox。
- 显式 `kairos_device_observe` / `kairos_device_listen` / `kairos_device_sense`。
- Qwen `qwen3-vl-plus` 多图理解、`qwen3-asr-flash` 音频转写；兼容 OpenAI ASR。
- Ticket/Worker 的完成回投。

## 快速开始

1. 安装并构建 Host 插件：

   ```powershell
   cd E:\dsh-kairos
   pnpm install
   pnpm build
   ```

2. 在 DSH profile 中启用 bundle，并设置 `dataDir`、`configDir` 和 Qwen 配置。
   API key 只放环境变量：

   ```powershell
   setx KAIROS_VLM_API_KEY "..."
   setx KAIROS_ASR_API_KEY "..."
   ```

3. 启动/检查服务：

   ```powershell
   E:\dsh-kairos\scripts\kairos.cmd start
   E:\dsh-kairos\scripts\kairos.cmd status
   ```

   `status` 会给出 3083 的带 token URL；token 每次重启会变化。

4. 固件与 bridge：

   ```powershell
   # 固件
   . E:\Espressif\frameworks\esp-idf-v5.4.5\export.ps1
   idf.py -C E:\dsh-kairos\firmware\lckfb-szpi-idf-minimal -B E:\Kairos\idf-minimal-build build
   idf.py -C E:\dsh-kairos\firmware\lckfb-szpi-idf-minimal -B E:\Kairos\idf-minimal-build -p COM7 flash

   # bridge
   set KAIROS_DEVICE_URL=http://192.168.1.50:8080
   set KAIROS_DATA_DIR=E:\Kairos\data
   E:\dsh-kairos\scripts\esp32-idf-bridge.cmd
   ```

## 配置

Host 插件配置（`cordis.patch.yml` 或 DSH 设置）：

| 键 | 默认 | 说明 |
|---|---|---|
| `dataDir` | 系统 data 目录 | 运行状态和原始 media；不要放代码 |
| `configDir` | 系统 config 目录 | 可编辑 prompt/规则；默认指向仓库 `config/` |
| `voiceMaxChars` | `60` | ESP32 语音摘要上限 |
| `vlmUrl` | 空 | OpenAI-compatible 视觉端点 |
| `vlmModel` | 空 | 例：`qwen3-vl-plus` |
| `asrUrl` | 空 | ASR 端点；Qwen 用 `/v1` 基址 |
| `asrModel` | 空 | 例：`qwen3-asr-flash` |

Qwen 示例：

```yaml
vlmUrl: https://maas.qianwenaiapi.com/compatible-mode/v1
vlmModel: qwen3-vl-plus
asrUrl: https://maas.qianwenaiapi.com/compatible-mode/v1
asrModel: qwen3-asr-flash
```

密钥从 `KAIROS_VLM_API_KEY` / `KAIROS_ASR_API_KEY` 读取，不写入仓库。

## 设备 API

最小固件（`:8080`）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | 设备状态 |
| GET | `/snapshot` | 320×240 BMP 快照 |
| GET | `/record` | 5 秒 16 kHz mono WAV |
| POST | `/audio` | 16 kHz/16-bit mono PCM，完整读取 body |
| GET | `/tone` | 3 秒 440 Hz 测试音 |

本地 bridge（`127.0.0.1:8790`）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | bridge 与设备 URL |
| GET | `/snapshot` | 取图并转 JPEG |
| POST | `/say` | 文本 → SAPI WAV → 设备 `/audio` |
| POST | `/sense` | 并发 5 帧 + 5 秒音频，写入 `data/perceptions/sense-*` |

Host 入口：

```text
POST /kairos/api/esp32/event
{"action":"sense"}
```

## 工具

| 工具 | 作用 |
|---|---|
| `kairos_event_upsert/list` | 写/查事件 |
| `kairos_fact_record/update/list` | 写/改/查事实 |
| `kairos_fact_deliver` | `sense` 决策后选择 text/voice/both |
| `kairos_unit_rebuild/cancel` | 重建/取消主动服务单元 |
| `kairos_device_sense` | 触发 5 秒多模态 Sense |
| `kairos_device_observe` | 单帧快照 + VLM 描述 |
| `kairos_device_listen` | 录音 + ASR |
| `kairos_device_say` | 直接让 ESP32 说一句 |
| `kairos_observation_list/get` | 查 Observation 证据 |

## 开发与测试

```powershell
pnpm typecheck
pnpm test
pnpm build
pnpm check
```

当前规模：28 个 Host 源文件、约 4,590 行；`client.js` 349 行；17 个测试文件、
约 2,242 行、103 个测试；构建产物约 159 kB。版本历史和逐版本证据在
[STAGE-SUMMARY.md](STAGE-SUMMARY.md)，未来方向在
[docs/FUTURE-WORK.md](docs/FUTURE-WORK.md)。

## 边界与后续

- 最小固件是 demo 端点，不承担完整 UI；屏幕/触控/官方 BSP 另开工作。
- 没有持续视频/音频、唤醒词或常驻监听。
- 摄像头遮挡/黑图会作为 `no_content` 记录，不生成编造的 Observation。
- 下一步：把 bridge 和固件完全脚本化、补设备侧自动化测试、评估官方 BSP 的新 I2C 迁移、再考虑多模态视觉检索与评测。
