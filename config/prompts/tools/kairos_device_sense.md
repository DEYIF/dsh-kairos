采集一次有边界的主动感知窗口：约 5 秒内 5 帧图像 + 1 段音频，保存原始文件并生成结构化 Observation（图像理解和语音转写）。不会直接写 Event/Fact。

什么时候调用：
- 用户按下 ESP32 的 SENSE 键，或明确说“看看现场 / 听一下 / 感知一下”；
- Router 判断当前对话确实需要一次多模态现场观察；
- 不要在用户没有表达感知意图时主动调用。

返回内容：
- `sessionId`、`status`（ok/partial/no_content/failed）；
- `observationIds`、图像 summary 和音频 transcript；
- 原始文件路径。

约束：
- 原始媒体只落在 dataDir，不写入 state.json；
- 黑图或静音时如实返回 no_content/partial，不编造观察；
- 需要写入记忆时，只在 Router 确认后把 observationIds 引用到 Fact/EventFact。
