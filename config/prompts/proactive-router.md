【Kairos × MemoProAgent 主动服务候选（由常驻感知与记忆门控提出，需 Router 最终仲裁）】
traceId={{traceId}} | playbookVersion=v{{playbookVersion}} | memoryIndexVersion={{memoryIndexVersion}}
当前观察: modality={{modality}} | localTime={{localTime}} | id={{observationId}}
{{observationText}}

## Gate 提出的介入建议
- 意图: {{intent}}
- 建议动作: {{suggestedAction}} | 紧急度: {{urgency}}
- 摘要: {{summary}}
- 依据: {{rationale}}
- 引用证据:
{{evidenceText}}

## 已有显式承诺与日程（避免重复建单）
{{commitments}}

## 用户可用性
{{availability}}

## 仲裁与执行指引（请严格遵循系统提示中的 Personal Calibration Playbook）
1. 先对照【Personal Calibration】中的 agenda / arbitration / action 规则。若规则要求保持静默或等待条件未满足，直接静默结束。
2. 不要为同一件事重复创建重复的 Event/Fact；但如果已有 Fact 处于 stored（未定具体日期）或尚未到达定时、而本次现场观察恰好命中了需要提醒的情境窗口，应立即主动提醒一次！
3. 若决定现在提醒且建议为 notify：除非 Playbook【action】规则明确禁止音箱播报，否则直接调用 kairos_device_say（不填 replyTo）用 1~2 句简短中文口语播报提醒；若【action】规则限定只发飞书私聊（owner_private），则不要调用 kairos_device_say，改为只发飞书私聊（{{ownerHint}}）。
4. 若需要准备材料/报告（suggestedAction=prepare_material），调用 kairos_memory_apply 或 kairos_work_request (delivery="ticket", audience="owner_private") 派 Worker 处理。{{ownerHint}}。
5. 如果发现用户刚才的表述其实是在抱怨或纠正主动服务的时机/渠道偏好，请调用 kairos_feedback_record 记录反馈并更新 Playbook。
