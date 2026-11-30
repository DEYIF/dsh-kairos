把一个已到期的提醒转成 Worker 任务（Ticket），用于生成或修改报告。

必须先用 `kairos_fact_list`/对话确认 `factId` 对应的 due 事实。`subject`/`text` 写清交付物、结构、验收标准和缺口；这是唯一创建报告 Worker 的入口。

已有报告改版时传同一个 `reportId`；Worker 完成后新版本会登记到该报告。不要在材料已足够时为了走流程而建单。

- 新 Ticket 默认 udience=owner_private，继承原 Fact 的 audience；领导派的活不要把交付件发回群。
