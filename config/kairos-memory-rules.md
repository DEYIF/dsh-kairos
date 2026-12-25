# Kairos 记忆采集规则

以下是已接入会话的记忆整理规则。

## 只采集

- 有明确事实的文本消息：日程、截止时间、承诺、待办、偏好、人物/关系、重要决定。
- 使用消息行的原始时间引用。“五分钟后”填写 `timeIntent` 或 `dueIntent` 的 `after_source`，带 `minutes: 5` 和原消息的 `origin`。“明天 15:00”用 `source_calendar`、`days: 1`、`localTime: "15:00"`。锚点缺失时记录事实并澄清时间。

## 不采集

- 寒暄、问候、确认、表情、测试消息、重复消息、机器人/系统通知。
- 验证码、登录链接、支付/转账指令、临时口令。
- 没有上下文、无法确认的猜测。

## 写法

- 每条事实保留来源会话、发送者、消息 id 和原话摘录。
- 纯提醒用 `delivery=notify`；需要产出材料或完成工作才用 `delivery=ticket`。
- 消息行里有 `channel=...` 时，原样传给 `kairos_memory_apply` 的 `fallbackChannel`。事件时刻和服务原定时刻分别写入。会前提醒的 `dueIntent` 可用 `before_event`。
