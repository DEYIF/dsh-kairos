# kairos_memory_apply

通过 Router 创建或更新 Event 和 ProactiveUnit。

## 规则

- Event 是记忆根；Unit 永远存在，可以为空（`services: []` 表示“这件事目前没有动作”）。
- 新 Fact 只能由 services 生成；不要调用裸的 Fact 写工具，也不要直接创建 Ticket。
- 只改期时保留原 eventKey，提交新时间和 `serviceUpdate: "reschedule"`，services 留空。只取消提醒时保留原 eventKey，提交 `serviceUpdate: "cancel-reminders"`，services 留空。两种操作都保留材料工作。
- 其余更新提交**完整** services 列表。未提交的未完成服务会被取消。已完成的交付物保留。
- 每个 service 用稳定的 `serviceKey`（reminder/outline/materials 等）；重审时按它匹配。
- 纯提醒填 `speech`（40–80 个中文字）；会议/考试等硬 due 默认 `interruptionPolicy: "sense"`。
- 默认只建一个主交付物：报告是主交付物，汇报提纲默认并进报告；只有用户明确要求单独提纲时才建第二个服务。
- `fallbackChannel` 用当前消息的 channel；不要编造 chat id。
- 如果新消息明确指向旧 Fact，先用 `kairos_fact_link_event`，不要重复建 Ticket。

- services 的 udience：普通提醒 origin_thread，交付件/报告 owner_private；群任务不自动把交付件发群。
