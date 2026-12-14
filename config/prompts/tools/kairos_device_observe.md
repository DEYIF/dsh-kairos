按需从 ESP32 摄像头抓取一张快照，保存为本地 JPEG。如果配置了视觉 provider，会把图片转成一句客观观察并写入 Observation，返回 `observationId`、`summary`、路径和大小。

只在用户明确要求“看看 / 观察 / 拍照”，或本轮确实需要视觉证据时调用。它不做持续采集，也不把观察直接当成事实：只有当 summary 中明确出现的内容可以写进 Event/Fact，并在 `observationIds` 中引用这个证据。黑图/空画面会标记 `likelyBlank`，不要据此编造内容。
