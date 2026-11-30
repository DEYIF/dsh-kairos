把已到期的 `interruptionPolicy=sense|plan` 事实落到实际渠道。此工具只更新 Fact 的 channels 和策略，不直接发送；下一轮 `watchMemory` 会发送。

- `mode=text`：发到原文字渠道；`voice`：发到 ESP32 语音渠道；`both`：两者都发。
- `reportId` 可选：把该报告最新版本复制到 bridge 文件根，并作为附件随文字消息发送。
- 用户明确要文字/语音时按其选择；否则按环境判断。
- 不要在没有文字渠道时选 text；系统会拒绝。

- 目标位置用 udience 表达：交付件默认 owner_private；普通回复 origin_thread；只有用户明确要求才用 owner_approved_group。没有私聊绑定时会 fail closed，不要退回原群。
