# Kairos 现场演示脚本

> 目标：15 分钟内让领导看到三件事：Kairos 不是“会聊天的机器人”，而是有记忆根、有主动决策、有交付闭环的个人 Agent。
>
> 原则：一场演示只跑一条主链路。不要现场等 Worker 写完整报告；用已生成的真实报告证明交付，用一条 1–2 分钟的提醒证明实时主动服务。

## 0. 演示前 5 分钟检查

```powershell
cd E:\dsh-kairos
.\scripts\kairos.cmd status
```

确认：

- `serverReady: True`、`bridgeReady: True`。
- 打开输出的 `url`（带 token）；token 每次重启会变，以 `status` 为准。
- 打开 Kairos 面板，能看到“当前状态 / 提醒 / 忙碌时段”。
- ESP32 已上电、COM7 不弹串口占用；打开：

```powershell
Invoke-WebRequest http://127.0.0.1:8790/health -UseBasicParsing
```

- `ok: true`，`camera: true`；拍一张 `/snapshot` 确认镜头画面正常。
- 飞书群“Kairos 记忆测试”和你的私聊窗口都打开。
- 确认 `principal` 已绑定你的 `ou_`（配置在 `C:\Users\deyif\.dsh\profiles\kairos\cordis.patch.yml` 的 `feishuUserId`）。
- 确认 duet 本地 voice-gateway 在监听 3080：

```powershell
Get-NetTCPConnection -State Listen -LocalPort 3080
```

打开 `http://127.0.0.1:3083/duet`（3083 带 token），确认页面不再显示“语音服务不可用”。voice-gateway 默认由 `kairos.cmd start` 一并启动，`kairos.cmd status` 的 `voiceGateway` 应为 `ready`。如果被关闭或异常退出，在**单独终端**启动并保持：

```powershell
cd C:\Users\deyif\.dsh\work\voice-front\gateway
.\start-gateway.ps1
```

启动日志应出现 `voice-gateway 监听 ws://127.0.0.1:3080/ws?protocol=realtime_v2`，再刷新 duet 页面；不要把密钥打印到屏幕。
- 提前打开已有报告：
  `E:\Kairos\data\work\kairos-results\cc0b058835c5dcdc8fddec718a85b4c0\DeepSeek-Harness-工程实现调研报告.md`
  以及精简版：
  `E:\Kairos\data\work\kairos-results\cf04a71a1171c9a58e51af8c9252d2ff\01-小豆-工程实现调研-精简版.md`

> 不要在演示前清空记忆；本次展示的“以前做过的事”本身就是产品价值。

## 1. 开场（2 分钟）：先讲问题，不讲功能

建议原话：

> 以前的助手是“你问一句，它答一句”。Kairos 想解决的是另一类问题：你说过的一件事，它能不能在合适的时间自己想起来、判断要不要行动、最后把结果送到正确的人手里。
>
> 所以它不是聊天框，而是一个有事件记忆、有主动服务单元、有交付和隐私边界的个人 Agent。

屏幕上打开 `README.md` 的架构图和“记忆模型”小节，只讲三句话：

1. **Event 是记忆根**：一件事只有一个根，事件变化会留下 revision。
2. **Unit 是主动服务的版本边界**：一件事可以拆成提醒、报告、提纲等子服务；事件变了，整个 Unit 先暂停再审。
3. **Fact 是唯一可调度动作**：什么时候提醒、发到哪、用什么渠道，都由 Fact 和 Router 决定。

一句话收束：

> 聊天记录不是记忆；结构化的 Event/Unit/Fact 才是。

## 2. Use case 1：一条群消息如何变成“私聊交付”（6 分钟）

### 2.1 现场发一条群消息

在飞书群里发：

```text
今天 17:30 要开 DeepSeek Harness 工程实现汇报会，需要一份调研报告。
@Kairos 到时候跟进一下。
```

等待 20–40 秒，说明后台发生了什么：

1. 飞书 bridge 把消息写入 inbox；
2. Router 判断这是“会议 + 调研 + 交付”；
3. Router 调 `kairos_memory_apply`，创建 Event；Event 下有一个 Unit；Unit 里有 reminder / report 服务；
4. 报告服务是 ticket Fact，交给 Worker；提醒服务到期前会先经过 Router 的投递决策。

### 2.2 不要等 Worker，直接展示“已经发生过的真实交付”

打开已有报告文件，说明：

> 这是之前同一条链路的真实产物：Worker 在 ticket 工作目录里写了 Markdown 报告，Kairos 把文件复制到 data/work 的 bridge 文件根，再通过飞书发送。

展示报告开头，再展示精简版：

- 原始报告：35 KB，分章节；
- 用户反馈“太长”后，基于同一 `reportId` 产出精简版；
- 版本链保存在 `ReportStore`，不是覆盖旧文件。

### 2.3 讲清“为什么默认私聊”

如果现场有领导/同事在群里，强调：

> 群消息只是入口，不等于结果要回群。Kairos 的 `audience` 由 Router 选择，代码兜底：报告、Ticket 交付件默认 `owner_private`，只发给你私聊；普通回复才回原会话；只有你明确同意才发群。
>
> 如果没有绑定你的私聊身份，系统会 fail closed，不会“猜一个群”发出去。

可展示私聊里刚收到的测试消息（如果已收到），或展示配置中的 `feishuUserId`。

## 3. Use case 2：主动感知，而不是定时响铃（4 分钟）

### 3.1 现场发一条“带环境判断”的提醒

在飞书群或私聊发：

```text
2 分钟后提醒我一下，先看看我现在是不是在会议室，再决定用语音还是文字。
```

在等待期间说明：

> 普通提醒是到点就发；这条提醒的 `interruptionPolicy` 是 `sense`。到点后 Router 不会直接播报，而是先让 ESP32 做一次 5 秒 Sense：5 帧图像 + 1 段音频，Qwen 生成 Observation，再决定发文字还是语音。

### 3.2 到点前把摄像头遮住

用手或纸遮住 ESP32 摄像头，保持到提醒触发。

预期现象：

1. 面板/日志出现新的 Sense session；
2. Qwen 判断摄像头被遮挡/环境不适合阅读；
3. Router 选择语音；
4. ESP32 播报一句短摘要（不是整段长文）；
5. 飞书同时保留完整文字记录。

如果现场网络慢，直接解释这是同步链路，最多等 10–20 秒；不要反复触发。

### 3.3 收束

> 重点不是“它能播语音”，而是“它先观察，再决定播不播、怎么播”。Observation 只是证据，不会直接变成记忆；只有 Router 确认后，才会写入 Event/Fact。

## 4. Use case 3：duet 全双工语音前台（2 分钟）

### 4.1 打开 duet，先确认“能听能说”

在带 token 的 `http://127.0.0.1:3083/duet` 页面授权麦克风，说：

```text
Kairos，今天还有哪些主动服务？
```

预期：duet 用语音回答；如果它只是复述已有计划，说明前台在正常工作，不需要它改记忆。

### 4.2 说一句会改变记忆的话

接着说：

```text
把今天下午那个会改到 16:30，提前十分钟提醒我。
```

预期链路：

1. duet 负责实时语音识别和对话；
2. 转写文本通过 `kairosVoice.accept` 生成一条 Observation；
3. Observation 作为证据进入 Router；
4. Router 找到对应 Event/Unit，更新会议时间与提醒 Fact；
5. duet 回复“已修改”，飞书面板/私聊能查到新时间。

### 4.3 收束

> duet 不是第二套记忆系统，也不是另一套调度器。它是 Kairos 的另一个前台：负责“听”和“说”，记忆、判断、投递仍然只有一个 Router。

如果现场网络或麦克风不稳定，直接说明“语音前台是可替换入口”，切回飞书文字演示；不要在台上排查设备。

## 5. 讲原理（2 分钟）：三条不变量

1. **Event 是唯一根**：没有 Event 的 Fact 会在启动迁移中进入 `task:<factId>` 合成事件。
2. **Event 必须有且只有一个 Unit**：Unit 可以为空，但不可以缺失；事件变化时 Unit stale，先暂停所有子服务。
3. **Fact 只能由 Unit 生成**：Router 通过 `kairos_memory_apply` 全量提交 services；`watchMemory` 是唯一到期调度器。

补充两句：

- Observation 是证据，带 `observationIds` 供 Fact 引用，不直接生成动作。
- 渠道和交付位置分开：`channel` 是来源，`audience` 是去处；默认私聊是隐私边界，不是 UI 细节。

## 6. 诚实边界（1 分钟）

主动说，避免领导问出来：

- 当前是单用户、单机 personal agent，不是多租户 SaaS。
- 没有持续开摄像头/麦克风；Sense 必须显式触发。
- 最小 IDF 固件没有屏幕/触控；屏幕 UI 是未来工作。
- Worker 仍有文件系统权限，后续要收紧到授权目录。
- 记忆检索目前是结构化 + 词法/有限跳，不是完整图数据库或向量检索。
- 评测、自动学习、多人协作还没有做。

## 7. 建议的 15 分钟节奏

| 时间 | 内容 | 形式 |
|---|---|---|
| 0–2 min | 问题与三句话架构 | README 架构图 |
| 2–4 min | 群消息 → Event/Unit/Fact | 现场发消息 + 面板/终端 |
| 4–7 min | 报告、版本、私聊交付 | 已有真实文件 + 私聊 |
| 7–10 min | 遮挡摄像头 → 主动语音 | 现场 Sense |
| 10–12 min | duet 全双工语音改记忆 | duet 页面 + 语音 |
| 12–14 min | 三条不变量与隐私边界 | 口述 |
| 14–15 min | 边界、路线、Q&A | FUTURE-WORK |

## 8. 现场兜底

- 飞书无响应：直接看 `E:\Kairos\data\logs\bridge.out.log` 和面板；不要反复重启。
- Sense 无响应：先 `Invoke-WebRequest http://127.0.0.1:8790/health`；再检查 ESP32 电源/COM7。
- 报告 Worker 超时：不要等；切到已有报告，说明异步 Worker 是正常形态。
- 私聊没收到：先确认 `feishuUserId` 是当前账号的 `ou_`；私聊失败应 fail closed，不要现场改成群发。
- duet 显示“语音服务不可用”：先确认 3080 在监听、voice-gateway 终端没有退出；必要时重启 gateway 并刷新 duet 页面，仍不行就跳过 duet，用飞书文字链路完成演示。
