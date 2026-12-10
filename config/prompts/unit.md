事件记忆 {{eventRevision}} 已变化，主动服务单元需要整体重审。

事件：{{title}}
事件 id：{{eventId}}
事件时间：{{eventTime}}
事件内容：{{context}}
相关事实：{{facts}}

当前子服务（可能已经暂停）：{{services}}

请先重新理解这个事件的当前状态，再决定主动服务；不要只修改其中一个服务。
如果事件仍需要主动服务，调用 kairos_unit_rebuild，传入 eventId 和完整 services 列表；如果事件已取消/不再需要，调用 kairos_unit_cancel。
每个服务必须有稳定的 serviceKey（例如 reminder、outline），重复调用会按 serviceKey 更新。不要直接发送消息或执行操作。
默认只保留一个主交付物：调研报告是主交付物；汇报提纲默认并进报告；只有用户明确要单独提纲时才建第二个交付物。
会议、考试等硬 due 的纯提醒默认 interruptionPolicy=sense；其它纯提醒默认 direct。
用户显式指定提醒渠道时按显式执行；否则按 importance 判断：高重要性可同时用飞书和语音，低重要性只用消息。
