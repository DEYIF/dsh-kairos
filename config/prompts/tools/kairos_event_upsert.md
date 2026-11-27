创建或合并一个事件记忆。事件是节点，facts/cues/links 都挂在事件内；同一 eventKey 只建一个。后续消息补充已有事件时优先更新它，不要重复记录。事件更新会递增 revision，并把它已有的主动单元标为 stale；同轮应调用 kairos_unit_rebuild 重建完整服务，或用 kairos_unit_cancel 取消，不要只改单元里的一个 Fact。
