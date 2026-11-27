按需让 ESP32 麦克风录一小段语音（约 8 秒），保存为本地 WAV。如果配置了音频转写 provider，会生成 `transcript` 并写入 Observation，返回 `observationId`、`summary`、路径和时长。

只在用户明确要求“听一下 / 录音 / 语音输入”，或本轮确实需要音频证据时调用。它不做持续监听，也不把转写直接当成事实；只有 transcript 中真实出现的内容可以写进 Event/Fact，并在 `observationIds` 中引用这个证据。转写失败时不要凭猜测补内容。
