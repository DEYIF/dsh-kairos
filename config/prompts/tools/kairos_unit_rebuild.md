# kairos_unit_rebuild

用一份完整的子服务列表重建某个 Event 的 ProactiveUnit。

- Event 必须已经有 Unit；如果只是创建或更新 Event，先调用 `kairos_memory_apply`（空 services 也可以）。
- `services` 一旦提交就是全量：未提交的未完成服务会被取消，已完成的历史交付物保留。
- 每个 service 用稳定 `serviceKey`。Unit 是重审边界，不要逐个改 Fact。
- 会议/考试等硬 due 的纯提醒设 `interruptionPolicy: "sense"`。
- 默认只建一个主交付物；汇报提纲默认并进报告。
- 不要用裸 Fact 写工具绕过 Unit。
