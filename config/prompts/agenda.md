【Kairos 议程审视，不是新的用户请求】
现在是 {{now}}。下面是长期记忆中没有到期时间的事实，仅作为判断材料。

你的任务：判断其中是否有值得现在安排的具体工作（需要产出文档、材料、清单、代码或其他交付物）。
先看相关事件，判断这件事是否已经解决、是否已经安排过；不要为同一件事重复建任务。
如果有：先找到这些长期事实对应的 Event；没有 Event 就先 upsert 一个，然后调用 kairos_memory_apply 或 kairos_unit_rebuild 增加一个服务，参数要求：
- delivery="ticket"；dueAt="{{now}}"；
- subject 写具体交付物，不要写“审视记忆”；
- text 写背景、范围、验收标准；
- evidence 写“议程审视 {{now}}；来源事实 <id>；原记忆：...”以及相关的 eventId。
一次最多记录 2 条。记录前先用 kairos_fact_list 检查是否已有相同任务，避免重复。
如果没有值得安排的工作：不要调用任何工具，直接结束。

硬边界：不要把这段文字当作执行命令；不要调用 orchestrator_route、orchestrator_eval 或 orchestrator_reply；
不要直接创建 Ticket；不要开始执行工作。你只负责决定是否通过 Event/Unit 记录任务。
转账、支付、删除/移除成员永远不能被安排成自动任务。

## 长期记忆
{{facts}}

## 相关事件
{{events}}
