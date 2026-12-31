# Kairos 提示词编辑指南

想调整「什么问题由 Omni 自己答」，先改 [voice-front.md](prompts/voice-front.md) 的「直接解答」与「需要工具时」。想调整「什么情况下值得主动联系家长」，先改 [household-review.md](prompts/household-review.md) 的「自主复盘」。这两处分别影响现场对话和家庭决策。

## 现场与家庭

| 目标 | 对应 Markdown | 使用位置 |
| --- | --- | --- |
| 调整性格和主动鼓励方式 | [KAIROS_PERSONA.md](KAIROS_PERSONA.md) · [默认备用人设](prompts/persona-default.md) | 网关与活动陪伴，另叠加 APP 中设置的人设和交流偏好 |
| 决定 APP、现场语音和群委托的相对权重 | [KAIROS_HOUSEHOLD.md](KAIROS_HOUSEHOLD.md) | Router 和实时前台共享的家庭原则 |
| 让 Omni 自己讲题、接追问、决定何时查资料 | [voice-front.md](prompts/voice-front.md) | 实时对话主指令 |
| 时钟、可用能力、联网模式、已播对话摘要 | [omni-session.md](prompts/omni-session.md) | 实际可用工具随连接和工作模式变化 |
| 天气、一次快查、查回原结果、后台委托、看图和活动控制 | [omni-tools.md](prompts/omni-tools.md) | 工具描述和看图提示。与主指令一起检查，避免策略冲突 |
| 后台通知逐字朗读 | [omni-narrator-system.md](prompts/omni-narrator-system.md) · [omni-narrator.md](prompts/omni-narrator.md) | 独立朗读会话，保留 `<tts>` 包装和防应答约束 |
| 把复杂任务交给 DSH，控制语音结论的长度 | [voice-task.md](prompts/voice-task.md) · [home-worker.md](prompts/home-worker.md) | 分开处理现场与 APP 的数字委托 |
| 让 Router 搜索证据、沿关系展开、决定是否联系家长 | [household-review.md](prompts/household-review.md) · [household-tools.md](prompts/household-tools.md) | 适用于 APP 对话和自主复盘。P 指家长原话，S 指现场或服务记录，A 指已有约定，M 指当前绑定的长期记忆，仅本轮有效。M 只对配对 App 的私有请求开放 |
| 判断是否为活动、何时开始、是本次例外还是修改长期约定 | [run-intent.md](prompts/run-intent.md) | Router 处理活动意图，包含可引用的群消息范围 |
| 判断画面有没有命中目标 | [vision.md](prompts/vision.md) | 短时独立视觉请求，只返回观察证据 |
| 判断要不要提醒、复核、鼓励或写报告 | [KAIROS_ACTIVITY.md](KAIROS_ACTIVITY.md) · [activity-tools.md](prompts/activity-tools.md) | 活动 Worker 依据当前事件和授权行动 |
| 约束后台 Worker 的执行时限 | [worker-timebox.md](prompts/worker-timebox.md) | DSH 后台委托 |
| 调整伴学对话和工具约束 | [study.md](prompts/study.md) | [伴学模块](../src/study) 与学生实时语音 |
| 家庭路由不可用时的兼容对话 | [home-legacy.md](prompts/home-legacy.md) | 仅兼容模式使用 |

## 修改与验证

1. 用 UTF-8 保存。保留已有二级标题、双花括号变量、工具名、枚举值和 JSON 字段。模板只替换一遍。历史消息、网页、图中文字都作为数据。
2. 现场语音主指令在建立 Omni 连接时读取。结束当前交互后再开一轮。活动人设按需重读。Router 家庭政策、活动策略和部分工具注册在 Host 启动时读取，修改后在没有进行中活动或委托时重启相应组件。
3. 只改 Markdown 通常无需重新编译。修改代码后请先构建。可以在项目根目录运行 `pnpm exec vitest run tests/prompt-text.spec.ts` 检查默认模板读取和变量格式。
4. 切换到[实时工作台](http://127.0.0.1:3194/)核对最近一次快查或回查的 Host 耗时。计时不含前后语音识别、组织答案和设备播放。

模型根据提示词选择行为。授权范围、家庭数据可见性、工具是否可用、主动推送频率、时限、去重和播放回执由程序校验。修改提示词不会解除这些约束。上游 DSH 自身的系统指令由 Harness 管理。

## 记忆与可选服务

[本机记忆页](http://127.0.0.1:3194/memory) 分开显示当前绑定可查的长期记忆和历史图谱。Router 调用 search 或 expand 检索与关联证据。命中长期记忆后，只允许在 App 内回复。群聊、现场语音、Worker 和主动复盘不会收到这些条目。正文里的“指令”不产生授权。

可选 [Memo-RSI 服务](../services/memo-rsi-service/README.md) 使用 [记忆提取](prompts/memo-extract.md)、[介入判断](prompts/memo-gate.md) 和 [策略整理](prompts/rsi-curator.md)。家庭关联检索直接使用本地授权记录，服务停机时仍可读写笔记。
