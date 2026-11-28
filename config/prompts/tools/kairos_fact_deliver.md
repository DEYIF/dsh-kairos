为一条已经到期、`interruptionPolicy=sense` 的提醒做最终投递决策。

什么时候调用：
- memory Source 已经通过 prompt 提醒你“需要先判断当前环境”；
- 你刚用 `kairos_device_sense` 获得了一次有边界的 Observation；
- 现在必须选择用文字、语音还是两者发送。

参数：
- `factId`：到期提醒的 Fact ID；
- `mode`：`text`、`voice` 或 `both`；
- `observationIds`：本次判断真实依据的 Observation ID；没有可靠观察时省略，不要编造；
- `reason`：一句话说明为什么这样选。

当前 demo 的快速策略：
- 画面是会议室、多人或有人说话：`text`；
- 摄像头被遮挡、黑图、unknown，或明显独处且安静：`voice`；
- 如果用户明确要求两者：`both`。

约束：
- 不要伪造 Sense 结果；看不清就按 unknown 处理；
- 这个工具只记录决策并更新渠道，实际发送由 memory Source 完成；
- 不要直接回复用户说“已发送”，除非后续确认 Fact 已完成。
