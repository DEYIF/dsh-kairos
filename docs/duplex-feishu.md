# 飞书群接入与本人私信验收

## 首次设置

1. 使用飞书应用机器人，发布并加入已获授权的目标群。订阅 `im.message.receive_v1`，申请 `im:message.group_msg` 以接收无 @ 消息，申请 `im:message:send_as_bot` 用于本人私信。桥按消息 ID 核对发送者和原文，也需要具备读取相应消息的能力。若使用单聊回复核对收件，需开通单聊接收权限。外部用户先按平台要求建立单聊。见[接收消息](https://open.feishu.cn/document/server-docs/im-v1/message/events/receive.md)、[发送消息](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/create?lang=en-US)和[外部群与单聊](https://open.feishu.cn/document/develop-robots/add-bot-to-external-group?lang=zh-CN)。
2. 在本机独立配置中绑定本人的飞书 `open_id`。本地 `chats.json` 保存候选群的 `[{ "id": "oc_…", "label": "群名称" }]`。有效群还须出现在桥接启动参数 `--chats` 中。群成员已知情同意后，在[工作台](http://127.0.0.1:3194/)的「管理授权」中选择一个群，按需设置现场称呼、画面观察、本人私信和提问主题。
3. 保存后选择「对话与主动服务」。仅绑定本人可通过选定群委托服务。其他群成员的话仅提供同群上下文，不能修改服务或指定收件人。群内不发消息。
4. 「调整私信范围」可单独关停分享。「仅对话」停用群收件与私发，保存的授权可在恢复联合模式后使用。「撤销授权」使原约定失效。已经交给平台的消息无法通过本地撤权撤回。

## 取得真实群昵称

本机 `lark-cli 1.0.93` 的 `lark-cli schema im.chat.nickname.get` 标明[群昵称接口](https://open.feishu.cn/api-explorer?from=op_doc_tab&apiName=get&project=im&resource=chat.nickname&version=v1)只支持用户本人，查询结果为空字符串表示未设置。机器人消息事件没有发送者群昵称。[群成员列表](https://open.feishu.cn/document/server-docs/group/chat-member/get.md)的 `name` 也没有群昵称保证。头像、通讯录姓名、被提及者姓名均不能代替群昵称。

- 在同一飞书应用中开通用户身份权限 `im:chat.nickname:read` 并按要求发布。由需要展示群昵称的每位发言者授权本人读取。机器人凭证无法代替用户授权。
- 单用户可使用同应用默认 CLI 用户身份。多用户在受信任的本机配置独立的同应用用户身份，分别授权登录。每个 profile 的应用 ID 必须与接收事件的应用一致。授权由账号本人在飞书内完成，勿把访问令牌、登录链接或应用密钥写进仓库或共享日志。
- 对已配置的 profile，可在本机使用以下命令登录和核对。将示例名称和群 ID 替换为本地配置。只向受信任的本地人员展示查询结果。

```powershell
lark-cli auth login --profile member1 --scope im:chat.nickname:read
lark-cli im chat.nickname get --profile member1 --as user --chat-id "oc_实际群ID" --json
```

在桥进程启动前设置 `$env:KAIROS_FEISHU_NICKNAME_PROFILES='member1,member2'`。桥会先尝试默认身份，随后按配置查询。每次只在应用 ID 和本人 `open_id` 匹配时请求当前群的昵称。请求后再次核对账号，避免切换登录导致归属错误。身份缺失、跨应用、未授权或接口失败会显示「群昵称未取得」。用户没有设置昵称时显示「未设置群昵称」。

群昵称只保存获取当次的快照。模型收到本次授权内稳定的发言者代号、绑定本人或群成员角色、群昵称及来源。最近上下文仅选取同应用、同租户、同群、同授权阶段的较早消息。跨租户外部群中的其他租户成员会被过滤。现场语音的最近上下文单独按授权设备筛选，跨端依靠已登记约定和场次衔接。

## 核查清单

- 向目标群正常发言，无需 @。确认群中其他成员插话时，控制台标注「已绑定本人」和「群成员」，约定归属不变。验证另一群的消息没有混入。
- 同一发言者在两个群中设置不同群昵称，分别选群并发言。再在一个群中改名，核对每条消息保留对应快照。同名、改名、无昵称都不能改变授权。仅看到「群昵称未取得」时，真实昵称测试仍未通过。
- 报告按本地动作 ID 对账。平台返回有效消息 ID 后才能标记受理。已读或匹配的定向回复分别保留。结果不明时只在已确认的私聊、同一应用、对应时间窗内核对唯一匹配的正文，不盲目补发。仍需指定账号客户端现场核对内容。附件单独记录。
- 私信排队时切至仅对话或撤销授权，再切回联合模式。核对旧请求不会发出，界面刷新后显示当前授权。清空授权后不得再接收群消息或发件。
- 本地回归可运行 `pnpm exec vitest run tests/feishu-scope.spec.ts tests/feishu-runs.spec.ts tests/run-report.spec.ts`。这些测试采用隔离状态与替代接口。真实权限、群事件推送、真实昵称和客户端收件各自需要独立证据。
