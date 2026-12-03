# Kairos 记忆重构开发环境

开发入口为 `scripts/kairos-dev.ps1`。脚本用本 worktree 的 `.tmp-dsh` 存放 DSH home、`kairos-dev` profile、插件数据、工作目录和日志，默认绑定 `127.0.0.1:3183`。启动前检查生产保留端口和监听冲突，停止时校验独立实例的 PID 和启动时间。

~~~powershell
pnpm install --frozen-lockfile
$env:KAIROS_DSH_SOURCE_DIR = 'E:/dsh-superagent-prototype/src'
pnpm check
pwsh -File scripts/kairos-dev.ps1 -Action Start
pwsh -File scripts/kairos-dev.ps1 -Action Status
pwsh -File scripts/kairos-dev.ps1 -Action Stop
~~~

`KAIROS_DSH_SOURCE_DIR` 用于在任意 worktree 找到现有的上游源码测试依赖。相邻检出的上游仓库可继续使用默认路径。`kairos-dev.ps1` 的 `DshInstallDir`、`SuperagentDir` 和 `Port` 参数可覆盖本机默认路径。

### 回到原有 Kairos

本机原版从 `E:/dsh-kairos` 的 `main` 加载插件，使用 DSH 的 `kairos` profile，服务端口为 `3083`。重构版从 `codex/kairos-memory-refactor` 的独立 worktree 加载插件，使用其 `.tmp-dsh` 下的 `kairos-dev` profile 和独立数据库。若要结束试用，在重构 worktree 执行 `pwsh -File scripts/kairos-dev.ps1 -Action Stop`。若试用时传了 `-RuntimeName` 或 `-Port`，停止时沿用原值。随后从原项目打开 `3083` 上的 Kairos。原实例仍在运行时可以直接使用。

Git 分支切换只处理代码与被 Git 跟踪的文件。试用默认使用独立投递和测试凭据。若手动让同一块 ESP32 改连开发网关，回到原版时要恢复它原来的网关配对。若将真实账号或共享数据目录接到开发实例，外部消息和数据改动需分别处理。

### 在开发实例内演练迁移与回退

停止命名开发实例后，可用同一个 `-RuntimeName` 和 `-Port` 启动并指定 `-MemoryV2Mode legacy`、`shadow` 或 `active`。三种模式复用该实例的旧数据、V2 SQLite 和 DSH Outbox。启用 `-LegacyInboxFixturePort` 可把该实例的旧私聊投递指向独立回环测试端点。

同一份数据切到 `active` 后，旧版已接收或入队的飞书私聊仍可形成 V2 记忆，其一次性提醒候选保留为提案，沿用旧版提醒流程。在 `shadow` 收到的同类候选也按这条规则处理。`node scripts/memory-v2-native-smoke.mjs --legacy-history` 用隔离 DSH 和模拟飞书回放，验证原请求切换前只送达一次，切换后保留证据和来源时间，随后同一成员的新请求正常送达。对于升级前已经生成的 V2 动作，仍需核对原消息、目标成员、到期时刻和投递回执。

`active` 在调度前根据飞书会话和消息 ID 持久化唯一归属。已登记成员通过本人私聊提交「一分钟后提醒我喝水」这类完整的单条相对时间请求时，V2 核验原消息时刻、成员及投递权限，并在同一个 SQLite 事务内保存证据、提醒和归属。混合请求、历史消息、无法精确解析的时间和未授权的请求交给旧 Router，V2 仍可从获准的内容提取记忆。切回 `legacy` 时，旧 Router 会查询已持久化的 V2 归属，原动作由 V2 继续管理。

`node scripts/memory-v2-feishu-ownership-smoke.mjs` 使用实际 DSH、隔离 profile 和本地飞书替身。一次性提醒在重启后只送达一次，回退后重放原文件也只保留原回执。混合请求通过实际旧 Router 注册工具产生独立回执。

在登记的同一飞书私聊中，成员可按原提醒正文发出「把喝水提醒改到十分钟后」或「取消喝水提醒」。Kairos 只修改该会话及成员下能唯一定位的 V2 定时提醒，沿用意图 ID，并保存修订版本和更正证据。改期以更正消息发送时刻为锚点。已送达、正在投递或结果不明的提醒不会生成替代投递。升级前缺少私聊归属的提醒，需从仍在收件箱中的原消息恢复归属。绝对时间、代词指代和群消息仍需分别迁移验证。

`node scripts/memory-v2-feishu-ownership-smoke.mjs --correction` 核对两条已进入 DSH 的待发提醒。改期与取消各撤回原回执，两条提醒保留原 ID 和更正版本，只有改期后的版本送达。另一名成员提交相同更正时，原提醒继续有效。重启、回退再恢复以及重放旧指令时延续已有归属。

同一 `RuntimeName` 的启动和停止会按顺序执行。两个并发启动命令若分别指定 `active` 和 `shadow`，后一个会等前一个完成并报告当前模式冲突。`-MemoryFixturePort` 也会拒绝生产保留端口和当前实例监听端口。

~~~powershell
node scripts/memory-v2-rollback-smoke.mjs --native-shadow
~~~

回放用临时开发实例和模拟私聊端点，校验切换模式后的历史记忆、待发回执和发件去重。在旧模式中，普通旧提醒照常送达，已由 V2 接管且撤权的提醒拒绝投递。原生 V2 的待发消息在 `legacy` 和 `shadow` 中等待，返回 `active` 后再次校验授权并投递。

~~~powershell
$env:KAIROS_DSH_SOURCE_DIR = 'E:/dsh-superagent-prototype/src'
node scripts/memory-v2-rollback-smoke.mjs --legacy-work
node scripts/memory-v2-rollback-smoke.mjs --legacy-work-after-rollback
~~~

工单回放通过独立 DSH 实例创建旧 Trigger，再经 DSH Engine 模拟 Worker 回调。重启时，DSH 为原会话不可恢复的执行分配新 Assignment，沿用原 Ticket 和 Trigger。两条回放都在 `active` 中批准私聊交付，分别验证切回 `legacy` 前暂存已完成报告，以及切回后才首次暂存。旧模式复用已批准工单及私聊路由，在发送时复核授权和文件摘要。原群回执被拒绝，私聊正文及附件只提交一次。私聊出口为本机模拟端点。

`node scripts/memory-v2-wechat-smoke.mjs` 经本机微信桥和独立 `active` DSH 验证原消息时间、未知时间和重复入站。即使微信与飞书消息使用相同的合成标识，旧收件箱也分别记录两个来源，飞书 V2 入口只接收飞书文件中的消息。

`node scripts/memory-v2-legacy-sense-smoke.mjs` 在独立 `active` DSH 中调用旧版 ESP32 手动 Sense 入口。模拟板通过实际 TLS 网关返回五帧 JPEG 与五秒合成 PCM。本机 SmolVLM 和 Whisper 生成两条 Observation，均关联原始 PerceptionSession。旧入口完成后把结果提交给 Router 队列。

`node scripts/memory-v2-legacy-voice-restart-smoke.mjs` 中断已保存的旧版 ESP32 话轮交付。重启后 Kairos 用同一个请求 ID 和原始采集时间向 Router 提交一次，复用已保存的转写。回放使用实际 WSS 网关、模拟板和本地 ASR 替身。

`node scripts/memory-v2-legacy-duet-restart-smoke.mjs` 从 Duet 的实际连接入口提交测试转写，再模拟 Router 暂时不可用。重启后原请求只进入 Router 一次。回放以源话轮的香港时间 23:55 为锚点，通过记忆工具将「明天九点」解析为次日 09:00。

### 旧状态离线迁移演练

~~~powershell
node --experimental-transform-types scripts/memory-v2-migration-rehearsal.mjs 'D:/path/state.json'
~~~

脚本用只读文件句柄读取一份完整的旧状态，再在内存 SQLite 中导入两次。它校验证据与主张的对应关系、来源时间、撤销状态、重复导入和旧版查询读回，只输出统计。事实的原提醒文案、受众、投递结果和时间策略作为历史记录保留。已撤回证据及其派生事件和事实会跳过，后续无关记录仍可导入。

离线演练覆盖 `Observation`、`Event` 和 `Fact`。报告文件、工作区附件、原始媒体和 DSH Outbox 使用独立验收路径。演练结束时三张 V2 提醒表须为空，SQLite 完整性和外键检查须通过。

Windows 可用 `scripts\kairos.cmd status-ui-dev` 打开独立开发状态页，默认由 `127.0.0.1:3185` 管理 `3183` 上的开发实例。状态页可以在 DSH 停止时启动。使用命名实例时，运行 `pwsh -File scripts/kairos-dev-status.ps1 -Port 3194 -StatusPort 3196 -RuntimeName demo -Open`。状态页只控制指定开发实例。用相同的端口和名称加 `-Action Stop` 可单独关闭状态页。

现有 DSH 安装的启动检查要求 GitHub 仓库身份。脚本为开发 profile 在 `.tmp-dsh/superagent-bundle` 生成可离线运行的上游构建副本。该副本使用原 Engine 和 Outbox，使用离线部署身份，禁用 GitHub、飞书和设备桥。开发实例的投递目标是 `.tmp-dsh/data/memory-v2/deliveries` 中按动作 ID 幂等写入的文件。

开发控制 API 为 `/kairos/api/memory-v2`。持有 `.tmp-dsh/run/memory-v2-control.token` 中的本地 token 才能通过 `x-kairos-control-token` 发送管理命令。`project` 需要为此 profile 配置语义提取模型。开发 API 用于可信测试来源和回放。正式连接器会从已验证账号、设备和来源配置得到作用域及归属。

## 接入原生信号

1. 用 `scope` 和 `person` 建立分区与成员，再用 `grant` 授权来源和使用目的。
2. 用 `native-bind` 将飞书会话或指定设备映射到分区。飞书发送者用稳定的 open ID 绑定到成员。Duet 和 ESP32 原生信号带设备标识。只有经人工确认的个人设备才配置固定成员，房间活动可用 `native-activity` 登记已确认的参与者与有效区间。
3. 以相同的 `episodeId` 登记参与同一活动的多个来源。数字测试信号可通过 `connector-event` 进入相同的队列。来自同一个采集源的衍生信号共用 `sourceKey`。
4. 启用了旁听提醒的成员关系可配置 `ambientReminders`。持续性约定另配置 `futureEpisodeWindowMs`，有效期从原始证据发生时间起算。没有已确认说话者或受话者的语音可留作后续判断；确认的成员、来源和权限满足时，系统才激活长期约定。

`native-room-utterance` 是开发控制接口，用于登记已确认说话者、受话者和原始采集时间。`native-activity-group` 将相机和独立的数字信号绑定到同一人和时间窗。

### 来源接入凭据

管理员通过 `source-credential-issue` 为已登记的数字连接器或房间语音签发凭据。签发请求包含 `source` 和 `endpointId`。房间语音还须提供已绑定的 `speakerKey` 和 `addresseeKey`。接口只在签发和轮换时返回原始令牌。

提供方用 `x-kairos-source-token` 请求头向 `POST /kairos/api/memory-v2/ingress` 提交 `source`、`externalId`、`text`、`capturedFrom` 和可选的 `capturedTo`。服务端从凭据解析已登记的来源及成员。复用同一来源事件 ID 返回 HTTP 202 和 `queued:false`。绑定变更、`source-credential-rotate` 或 `source-credential-revoke` 均使旧令牌失效。开发实例只监听本机，实际部署由装配环境提供受保护的网络入口。

飞书的独立 V2 游标允许收件箱在旧 Router 无法响应时继续接收有稳定来源标识的记录。已写入脚本的先行验证可由 `node scripts/memory-v2-native-smoke.mjs --voice` 重跑。该命令会在独立的临时 profile 中启动本地模型替身，送入飞书文件与 ESP32 合成转写，检查真实 DSH Outbox 和本地投递结果。

旧 Router 的收件箱先登记本批消息 ID 和 DSH 请求 ID，再提交消息。DSH 确认接收后，Kairos 一次性更新整批已读标记。中断后按照原批次重试，后来进入收件箱的消息另起一批。如果旧批次中有文件被撤下或消息改为私有请求，Kairos 先向 DSH 核对接收状态，再决定如何处理仍可整理的消息。

`node scripts/memory-v2-legacy-inbox-restart-smoke.mjs` 在独立 DSH 内暂停旧收件箱的已读标记写入，保留实际 Router 收件记录。脚本在停机期间追加一条带原时间的迟到消息，重启后核对两个来源各交给 Router 一次。

`node scripts/memory-v2-legacy-agenda-restart-smoke.mjs` 在旧议程审视批次被 Router 接收后中断本地状态写入。切回 legacy 后，原批次按同一个请求 ID 恢复，停机期间补录的长期记忆在下一次审视时交给 Router。实际会话归档中两条各出现一次，已排程事项不进入议程审视。

### 房间原始音频接入

语义提取和 ASR 都配置后，Kairos 注册 `POST /kairos/api/memory-v2/room-audio`。开发实例可用 `-RealModel -DevicePerception` 启动。房间采集端须先确认这一段的说话人，再选择绑定到该人的来源凭据。`native-bind` 为同一房间登记设备侧的说话人和可能受话人键，键对应同一家庭分区中的成员。

签发 `source-credential-issue` 时，在房间输入中加入 `audio.addressees`，例如 `[{"key":"voice-child","aliases":["小宇"]},{"key":"voice-sibling","aliases":["苗苗"]}]`。列表包含 `addresseeKey`，每个键对应不同的已登记成员。每位候选受话人及说话人都需要覆盖采集时刻且仍有效的 `capture`、`remember` 授权。`capture` 需在 `restrictions.sourceKeys` 和 `restrictions.kinds` 分别限定该房间来源及 `asr`。现有文本凭据继续经 `/kairos/api/memory-v2/ingress` 提交已归因文本。启用音频的凭据通过音频入口执行上述授权校验。

音频请求体直接传 WAV，使用 `Content-Type: audio/wav`。请求头还包括 `x-kairos-source-token`、`x-kairos-source-event-id`、`x-kairos-captured-from` 和 `x-kairos-captured-to`。时间使用带偏移的 ISO 时间，最长 30 秒，音频不超过 2 MiB。采集端用稳定的事件 ID 重试。转写开头清楚点名一位已登记受话人时，系统把该段作为环境对话送入语义提取。受话人不明、多人并称和已入队的重复提交都返回 HTTP 202 和 `queued:false`。转写完成后再次检查凭据和授权。音频调用结束后删除临时文件，符合条件的转写按分区证据规则保存。

房间来源可为同一段对话提供 `x-kairos-conversation-id`，并在续话中用 `x-kairos-previous-event-id` 指向紧邻的上一条来源事件。已接收的明确点名可以为同一房间、同一凭据、同一说话人的下一句明确单数第二人称续话提供一次归因。采集间隔上限和续话接收时限均为 30 秒。转场、换人、歧义、重叠或乱序都会阻断这种归因。续话证据引用提供成员归属的前一条证据，前一条被撤回时，其派生内容也进入现有的撤回流程。会话中的短时归因保存在运行内存中，重启后从下一次明确点名开始。

采集端能确认话轮顺序时，可在每轮提交同一个 `x-kairos-conversation-id`，并用 `x-kairos-previous-event-id` 引用紧邻的上一轮。首次明确点名确定两位参与者。一方接着以单数第二人称说话时，可沿用上一轮的对象。另一方使用自己的凭据接话，并且凭据允许把前一位说话人作为受话人时，可根据单数第二人称或独立的简短回应（例如「我知道了」）推断对话方向。Kairos 最多关联六轮，且从首次明确点名结束起最多 30 秒。出现第三人、歧义或无法核对上一轮时，当前关联中断，需要重新点名。每轮保留上一轮的证据引用，便于沿因果关系撤回。

`node scripts/memory-v2-native-smoke.mjs --room-audio` 在独立 DSH profile 中，验证 WAV 原始字节提交给 ASR、两名受话人歧义保持静默、令牌撤销、稳定事件去重，以及未再次点名的续话经两路后续观察产生一条真实 DSH 本地投递。此用例使用可控转写和语义响应。

`node scripts/memory-v2-native-smoke.mjs --room-dialogue-turns` 验证两名角色分别持各自的凭据交替发言。用例检查数据库中的说话人、受话人与上一轮证据，验证其他对话和第三人的未点名回应保持静默，并检查两路后续观察满足约定后只向被提醒成员投递一次。音频、转写和观察使用合成样本。

启用 `KAIROS_DEV_COMPACT_STANDING=1` 后，同一条房间对话链上的原说话人可补充一项持续适用的许可。例如先约定做作业时别用手机，等孩子回应后再说「你如果要查资料，可以用手机」。只有链上存在一条可唯一确定、仍有授权的原约定，且模型引用的许可及条件都能在原话中核对时，系统才给原约定追加例外。修订保留约定 ID、原有效期、暂停与静音状态。待发旧版提醒随修订撤回，已送达记录可继续追溯。规则的新依据是补充话轮，其前序引用连到原始约定。后续缺少证据排除例外时，系统继续观察。

`node scripts/memory-v2-native-smoke.mjs --room-standing-amendment` 用合成输入和真实隔离 DSH 验证同一约定的版本递增、例外成立时保持静默以及条件满足且例外明确不成立时的单次本地投递。回放中模型对补充话轮返回空结果，系统仍能依据原话中完整的条件句和逐字相同的行为提取例外。

同一对话链内，原说话人也可明确追加「今天可以做」的临时许可，随后用「今天还是不能做」撤销许可。已核实的原说话人在连续话轮中可省略「你」。系统核对受话人、正在修订的唯一约定和原行为，并按原话轮结束时间判断当天哪次说明较新。同一时刻有明确冲突时，按撤销许可处理。许可到成员所在时区的次日零点或原约定到期时结束，以较早者为准。期间系统撤回可撤回的待发提醒。

另一次对话也可补充当天许可。例如原说话人稍后单独说「小雨，今天可以玩手机」。Kairos 要从原话中核实开头称呼，并能找到同一房间绑定、同一说话人与受话人之间唯一一条仍有效且行为明确匹配的约定。原约定缺少房间绑定记录时，继续沿用同一次对话中核实的关联。记忆 V2 面板会显示当前临时许可的截止时间和证据编号。

运行 `powershell.exe -NoProfile -File tests/fixtures/fused-media/generate-room-stream-voices.ps1` 生成合成话轮，再用 `node scripts/memory-v2-fused-media-smoke.mjs tests/fixtures/fused-media/fixture-room-stream.json --independent-permission` 回放。它分别核对家长转述老师的话和直接补充许可，随后用新的活动验证撤回许可证据后的正常送达。

转写的原字形保留在证据中。比较同一行为时，OpenCC 的繁简两个方向必须得出一致结果，例如「玩手機」与「玩手机」。`node scripts/memory-v2-native-smoke.mjs --room-temporary-permission` 用录音期间的安静约定验证同日许可。 [OpenCC JavaScript](https://github.com/nk2028/opencc-js)

`node scripts/memory-v2-native-smoke.mjs --room-temporary-reversal` 在独立 DSH 中回放四轮对话。活动先因当天许可保持静默。原说话人撤销许可后，原约定依据该活动中仍有效的两路观察发送一次提醒，重放同一个话轮保持去重。

### 家庭一次性交接

家人在日常对话中说「小宇，等妈妈开完会，记得告诉她借阅证在玄关的抽屉里」，Kairos 可以保留原话中的事项，等妈妈的已登记来源确认会议结束后，向妈妈交付一次。语音入口确认爸爸是说话人、小宇是现场受话人。最终收件人通过原话中的唯一别名和已登记的三方关系确认。Kairos 直接核对这一类明确转告句式，正文沿用原话，条件用原话绑定到收件人的结构化来源。

房间语音凭据里登记的昵称可以与成员显示名不同。语音入口核对开头称呼后，保留原话中的称呼及对应的成员 ID，供约定和转告提取使用。Whisper 将称呼与正文用句号分隔时，同一条转写仍可还原称呼。重复别名指向不同成员或同一称呼列出多人时，入口无法唯一归因。

在房间 `native-bind` 中配置 `ambientHandovers`。每条登记填写 `speakerId`、`addresseeId`、`recipientId`、收件人 `aliases`、`channel` 和 `validForMs`，有效期从原话结束计。最终收件人另须授权与同一用途和房间来源相关的记忆与投递。将「开完会」这样的条件别名登记在收件人的独立 `connector` 的 `predicateCatalog` 中，用带凭据的状态报告核对活动。旧状态、其他成员的相似状态和无法定位的条件不足以触发投递。发送时复核原始话轮、授权、状态和房间绑定版本。

`node scripts/memory-v2-family-handover-smoke.mjs` 通过已归因的合成房间语音和结构化状态验证三方关系、忙碌状态、迟到证据、来源重放、实际 DSH 回执与跨活动去重。

转告的时机也可以是「等妈妈有空的时候」。Kairos 从原话引用时机部分，再与唯一获准的收件人连接器绑定。`node scripts/memory-v2-family-handover-smoke.mjs --availability` 回放这类说法。添加 `--whisper-wav <path>` 可用本机 Whisper 转写已获准的 WAV，再核对该原话与状态来源。状态未知时继续等待。

### 本机说话人识别连接器

`scripts/room-speaker-source.mjs` 接收房间采集端已分段的 16 kHz 单声道 PCM16 WAV，并在本地调用 Sherpa-ONNX。每位已登记成员至少提供两段可用样本，系统以样本嵌入的中心作比较。录音太短、近似静音、最高相似度不足或前两名分差不足时，连接器只输出 `unattributed`。成功匹配后，连接器从对应成员的环境变量读取房间凭据，再把原始 WAV 和采集区间送入房间音频入口。原始录音的分段由采集端负责，嵌入在连接器进程启动时计算并保留于内存。

在开发 worktree 外置或忽略目录中保存 `room-source.json`。先用房间音频入口的流程登记成员和授权，分别签发绑定于说话人的凭据。`speakerId` 使用同一组 `speakerKey`，`tokenEnv` 只填写环境变量名。配置中的相对路径以配置文件目录为起点。

~~~json
{
  "version": 1,
  "baseUrl": "http://127.0.0.1:3183",
  "runtimePath": "runtime/node_modules/sherpa-onnx-node",
  "modelPath": "campplus.onnx",
  "minScore": 0.60,
  "minMargin": 0.10,
  "people": [
    {"speakerId":"voice-adult","tokenEnv":"KAIROS_ROOM_ADULT_TOKEN","samples":["enrollment/adult-a.wav","enrollment/adult-b.wav"]},
    {"speakerId":"voice-child","tokenEnv":"KAIROS_ROOM_CHILD_TOKEN","samples":["enrollment/child-a.wav","enrollment/child-b.wav"]}
  ]
}
~~~

在当前 PowerShell 进程提供开发房间凭据。`runtimePath` 指向本机安装的 Sherpa-ONNX Node 包，`modelPath` 指向兼容的说话人嵌入模型。可填 `modelSha256` 固定权重版本。源进程按行读取 NDJSON，复用同一模型。每行包含 `wavPath`、`externalId`、`capturedFrom`、`capturedTo`，可加 `conversationId` 和 `previousExternalId`。`previousExternalId` 使用采集端实际上一轮的事件 ID，即使那一轮未能归因。响应通过标准输出返回，`queued` 表示 Kairos 已入队，`quiet` 表示端点保持静默或识别出重复，`error` 表示该行需处理后重试。

~~~powershell
$kairosRoomSourceConfig = 'C:/path/to/room-source.json'
Get-Content -LiteralPath 'C:/path/to/room-turns.ndjson' | node scripts/room-speaker-source.mjs --config $kairosRoomSourceConfig
node scripts/memory-v2-native-smoke.mjs --room-speaker
~~~

`node scripts/room-speaker-source.mjs --config $kairosRoomSourceConfig --check` 在采音之前检查本地声纹登记、各成员凭据的房间授权，以及开发网关对指定 ESP32 的音频和时钟能力。它以同一网关凭据对采音路径发出只读 GET，区分凭据拒绝、未启用房间采音、设备未连接、设备不同和能力不满足。预检不采音，输出一条 JSON，失败返回退出码 `1`。

`--room-speaker` 在隔离 DSH profile 中使用真实 CAM++ 权重和留出的合成声音。本地夹具默认位于 `.tmp-dsh/speaker-probe`，可以通过 `KAIROS_SPEAKER_FIXTURE_DIR` 指向同结构的目录。它需要 `campplus-pinned.onnx`、`npm/node_modules/sherpa-onnx-node`，以及 `english-slt-0.wav` 到 `english-slt-5.wav`、`english-rms-0.wav` 到 `english-rms-2.wav` 和 `english-awb-3.wav`。验证覆盖已知声音选择正确凭据、未知声音在上传前拒识，以及约定由后续观测触发一次 DSH 本地送达。转写、语义抽取和观测使用测试替身。

### ESP32 房间音频试用

在独立开发实例中用 `-DeviceGateway -RoomAudioGateway -RealModel -DevicePerception` 启用房间音频，配对开发板并在设备上打开自主模式。按房间音频入口流程登记参与者，房间 `endpointId` 使用该板的完整 `deviceId`。按本机说话人识别连接器的做法为成员建立声纹登记和凭据。在 `room-source.json` 中增加以下 `gateway` 配置。`tokenEnv` 指向当前进程中提供开发网关令牌的变量，`captureSpeakerId` 选择该房间的采音授权凭据。凭据对应的说话人与受话人名单应覆盖本次采样的参与者。

~~~json
{
  "url": "http://127.0.0.1:18790",
  "deviceId": "dev-room-esp32",
  "tokenEnv": "KAIROS_ROOM_GATEWAY_TOKEN",
  "captureSpeakerId": "voice-adult",
  "seconds": 8,
  "intervalMs": 9000,
  "segmentTurns": true
}
~~~

~~~powershell
$kairosRoomEnds = [DateTimeOffset]::Now.AddMinutes(5).ToString('o')
node scripts/room-speaker-source.mjs --config $kairosRoomSourceConfig --capture --until $kairosRoomEnds
node scripts/memory-v2-esp32-room-smoke.mjs
node scripts/memory-v2-esp32-room-smoke.mjs --turns
node scripts/memory-v2-esp32-room-smoke.mjs --continuous
node scripts/memory-v2-esp32-room-smoke.mjs --streaming
~~~

连接器在每次采音前后检查授权。网关按设备会话采集 2–8 秒的音频，只返回完整 WAV 和采集区间，原始采样留在内存。设备关闭自主模式、断开或当前采集不完整时，本次请求结束。采样客户端断开时，网关取消仍在进行的采集。开启房间模式时，房间语音通过已归因的采样入口进入记忆，设备正在播放时仍可打断播放。

`segmentTurns` 默认为关闭。启用后，连接器在单份授权录音中根据低音量间隔切出完整话轮，逐轮使用本地 CAM++ 匹配说话人，再次检查授权后依次提交。至少 2.4 秒的话轮还会在重叠窗口内复核声纹一致性。对话标识和上一轮标识由连接器生成。身份不明、无法确认受话人、被丢弃的声音片段或较长停顿都会中断关联。

支持采样时钟的固件会在设备握手报告 `roomPcmClock`。开发配置同时启用 `segmentTurns` 和 `continuousAudio` 时，单次采样可设置为 2–24 秒。网关校对每个 PCM 帧的采样代次和偏移。连接器用 4 秒的块处理同一次采集，保留跨块的话轮和对话关系。每次重新采音都开始新的关联。旧固件继续使用关闭 `continuousAudio` 的 2–8 秒采集。

需要边采边处理时，在同一配置中加 `"streamAudio": true`。网关每累计 4 秒连续采样就发送一个可校验的块。连接器每块复核采音授权，把完成的话轮按顺序交给本地声纹匹配和 Kairos。小于 4 秒的末块只有设备完成采集后才会发送。偏移跳变、断线或积压会结束音频流。此前已完整收到且通过授权检查的块仍可用于归因。未启用 `streamAudio` 时，网关在整次采集完整后一次返回 WAV。

ESP32 回归使用模拟板、真实 TLS 网关、真实 CAM++ 和隔离 DSH。普通模式验证房间语音入口、未知声音拒识、采音后撤权以及本地送达。`--turns` 验证单段音频切分和两名已登记说话人的独立匹配。`--continuous` 验证 12 秒采集里跨块的话轮归属。`--streaming` 验证采集尚未结束时首轮已进入记忆，以及断流后只保留缺口之前的合格话轮。分段使用 PCM 能量和静音边界，家庭远场、重叠讲话及实际 ESP32 麦克风需实地验收。

同一块板按顺序处理采音和取帧。采音遇到相机占用时本轮返回 `busy`，连接器在下一轮重新核对授权。连续采样的两轮之间至少留出 500 毫秒，给等待中的取帧请求留出机会。定时取帧遇到板端采集占用时，在剩余采集窗口内最多重试 30 秒，每次发出请求前核对成员、活动和授权。任一条件失效后停止重试。设备断线和其他采集错误沿用各自的处理路径。

### 家庭场景回放

~~~powershell
node scripts/memory-v2-native-smoke.mjs --household
node scripts/memory-v2-native-smoke.mjs --ingress
~~~

回放使用独立的临时 profile 与本地模型替身。先通过已登记的房间对话入口提交一条长期家庭约定，再配置书桌观察和手机状态两个独立连接器，将它们关联到同一成员的活动。读回 SQLite，核对约定和有效期使用原始对话时间，并验证成员不匹配、课程视频例外、单源观察、过期书桌观察以及当前仅有书桌观察都保持静默。两路当前证据到齐后，检查投递决定引用的证据、DSH Outbox `sent` 回执和本地投递文件。重放相同来源事件后仍是一次投递。

`--ingress` 通过独立来源凭据重跑相同家庭场景，并核对越权字段、来源类别、令牌轮换和撤销。

### 连接器开启和结束活动

管理员可为已登记的连接器签发带 `activity` 能力的来源凭据，绑定成员、参与活动的其他来源和最长活动时长。连接器使用该凭据向 `POST /kairos/api/memory-v2/activity` 发送 `start` 或 `end`，提交稳定的 `activityId` 和原始事件时刻。批准范围中的来源自动归入这次活动。结束或超时会关闭活动，系统会撤回依赖它的待发提醒。

连接器也可以用已登记的结构化状态自动开启活动。为 `source-credential-issue` 的连接器凭据配置 `activity.observed`，并在同一个凭据的 `evidence` 列出完全相同的键和值。下面是已登记专注会话来源的配置片段。

~~~json
{
  "source": "connector",
  "endpointId": "study-session",
  "activity": {
    "actorId": "child",
    "endpoints": [
      { "source": "esp32-sense", "endpointId": "desk-camera" },
      { "source": "connector", "endpointId": "child-phone" }
    ],
    "maxDurationMs": 1800000,
    "observed": { "key": "focus.session", "value": true }
  },
  "evidence": [{ "key": "focus.session", "values": [true] }]
}
~~~

连接器按原始采集时间将结构化事实送到 `/connector-evidence`。如事实是 `{"key":"focus.session","value":true,"truth":true}`，Kairos 在同一事务中开启活动并记录证据。后续为真时沿用该活动。将同一键和值的 `truth` 上报为 `false` 会结束活动，之后新的真值才可开启下一次。原始时间较早的更新以及重复事件不能改变较新的活动。达到最长时长时活动关闭，持续的真值不会自行打开下一次。这个凭据的活动控制由该字段决定。

活动使用已登记的成员、用途和端点版本，活动来源需要在采集时和处理时获得记忆授权。报告的 `validUntil` 决定该报告能否被采用及其作为证据的期限，活动窗口由 `maxDurationMs` 约束。活动开始后，各来源仍须符合各自的记忆、采集及投递要求。ESP32 可使用手动采集计划或经下述授权随活动自动取帧。

`node scripts/memory-v2-native-smoke.mjs --family-observed-activity` 在独立 DSH 中用同一条家庭约定跑两次活动。每次由结构化来源开启和结束，分别验证手机条件为假、仅有单路观察、旧结束事件重放和两次独立投递。该回放使用合成输入与模型替身，投递经过实际 DSH Outbox。另以本地 Qwen3-4B 复验自然家庭约定、合成视觉摘要和带凭据的结构化状态，正例产生一条待发提醒，活动结束后取消。

### 结构化数字证据

能直接给出类型和值的连接器可以通过 `POST /kairos/api/memory-v2/connector-evidence` 提交事实。签发连接器凭据时，在 `source-credential-issue` 的 `input` 里提供 `evidence`，列出允许的键和具体值。例如天气连接器用 `[{"key":"weather.rain_soon","values":[true]}]`。提交时用 `x-kairos-source-token`，请求体形状如下。

~~~json
{
  "externalId": "weather-grid-sample-1",
  "capturedFrom": "2026-12-02T09:00:00+08:00",
  "validUntil": "2026-12-02T09:10:00+08:00",
  "facts": [{ "key": "weather.rain_soon", "value": true, "truth": false }]
}
~~~

`truth:false` 表示来源明确反驳这个键值对。当来源确认某个已登记字段现在无法观测时，可以上报 `unknownKeys`。纯未知报告使用 `facts: []`，其他字段可以同时提交有值的事实。该报告让同一成员、活动、绑定版本和端点中同一字段的较早及同时间读数退出触发判断。在上报前的历史时点仍可查询先前读数。未知报告不产生新的真假断言。需要开启或结束活动的专用字段沿用活动控制协议。

Kairos 依据凭据和活动窗口解析来源与成员，校验当时及当前的记忆授权，再将带时间和来源的结构化证据交给同一个决策层。同一活动里，同一来源对同一键值对的更新取最新观测时间，同一时刻相互冲突的断言继续保留为冲突。有效期和既有证据时效取更早的截止点。历史记录继续保留关联来源。响应的 `status` 为 `recorded`、`duplicate` 或 `ignored`。普通文本事件继续通过 `/ingress` 提交。

外部结构化报告还保留签发凭据的 ID。凭据撤销或轮换后，相关旧报告失去支持提醒的资格。其时间仍用于阻止更早的读数回填同一字段。旧版未记录凭据的外部报告也需要新采样。使用新凭据提交的报告，其采集起点须在凭据签发时或之后。本地日程继续沿用其独立来源校验。

管理员可在 `native-bind` 的 `connector` 配置中指定 `devicePersonId` 和原话目录 `predicateCatalog`，并给该成员批准相同用途的来源。以下是预报来源的目录片段。

~~~json
{
  "devicePersonId": "traveler",
  "predicateCatalog": [
    {
      "key": "weather.rain_soon",
      "value": true,
      "aliases": ["公司附近接下来一小时会下雨"]
    }
  ]
}
~~~

启用紧凑抽取后，Kairos 核对从原话引出的条件和例外。本人请求解析到发起者。家庭旁听先核验说话人与受话人的提醒许可，再查找同一作用域、同一用途下由受话人授权的连接器。说话人的许可仅覆盖发起提醒的关系，连接器仍要获得受话人的当前记忆授权。

条件经过 Unicode、空白和大小写规范化后与目录短语完整匹配，并保留原句。有一个获准匹配时，约定同时记录键值、来源、端点和绑定版本。存在目录匹配且缺少唯一获准来源时，保留为提案。没有目录匹配时沿用文本观察。已绑定条件由指定版本的端点提交的结构化证据判断。普通文本以及其他端点提交的同名字段无法满足该条件。重新登记来源会使旧绑定失效，待发动作会在送达前重新核对。

开发用 `scripts/room-realtime-weather.mjs` 将 Open-Meteo 的公开城市网格预报写入这条入口。适配器读取下一个完整 UTC 小时的降雨与阵雨总量，以 0.1 毫米为阈值，证据最长十分钟。它需要已登记的天气来源正在参与一个活动，以及进程环境里配置的 `KAIROS_WEATHER_SOURCE_TOKEN`。经纬度参数使用试验城市网格。 [Open-Meteo 参数说明](https://open-meteo.com/en/docs)

预报缺失、提供方失败或响应无效时，连接器明确上报该字段未知，先前的降雨证据随更新失效。报告沿用采样开始时刻排序，迟到的旧结果保留按时间核对。预报恢复时会写入新的观测，即使其内容恰好与故障前一致。

一次真实来源复验使用香港和伦敦的公开网格预报，分别接入临时 DSH 的两个个人作用域。活动开始前和结束后均忽略天气提交，活动中识别相同报告的重放。香港无雨时保持静默。伦敦预报有雨且独立玄关观察支持正在出门时，实际 DSH Outbox 向本地渠道投递一次。出门约定和玄关观察使用合成夹具。

~~~powershell
node scripts/room-realtime-weather.mjs --base-url http://127.0.0.1:3183 --latitude 22.3 --longitude 114.2
node scripts/memory-v2-native-smoke.mjs --structured-connector
node scripts/memory-v2-native-smoke.mjs --bound-connector
node scripts/memory-v2-native-smoke.mjs --family-bound-connector
~~~

`node scripts/memory-v2-native-smoke.mjs --holdout` 复验个人出门带伞的条件提醒。玄关和天气使用同一套记忆与判断接口。回放覆盖活动前静默、补齐独立证据、结束后撤回，以及另一个作用域继续送达。

`node scripts/memory-v2-personal-proactive-smoke.mjs` 使用隔离 DSH、配置中的语义模型和本地投递。默认经绑定到本人的模拟飞书私聊提交原话，并分别给玄关与天气连接器签发凭据。校验个人约定包含两个独立条件。另一个个人作用域的雨天报告、缺少本人的天气证据和本人明确无雨均保持静默。本人玄关与雨天证据齐备后，DSH 只投递一次。玄关与天气均使用可重复的合成状态。

为房间来源登记本人的 `addressedReminders` 投递渠道后，可用带 `audio.addressedRequests: true` 的已登记说话人凭据，通过 `room-audio` 建立同类个人约定。仅用于本人请求的凭据省略 `addresseeKey`，并设置 `audio: { "addressees": [], "addressedRequests": true }`。同一凭据同时用于环境对话时，仍须登记受话人并为他们提供采音、记忆授权。音频需先明确称呼 Kairos。说话人身份沿用已登记采集端的凭据。语音转写只以请求本人为记忆主体。

`node scripts/memory-v2-personal-proactive-smoke.mjs --audio <wav>` 从同一路径回放实际转写。在本机 Whisper base 和 Qwen3-4B 上，测试音频说「凯罗斯，以后如果我正准备出门去公司，而且公司附近接下来一小时会下雨，就提醒我拿雨伞」。可用 Windows Huihui 合成 16 kHz 单声道 PCM16 WAV。同一句话的另一条合成录音曾把称呼转写成「开螺丝」，该轮未排队。后续现场验证要覆盖不同麦克风、音色和距离下的称呼识别。

房间音频凭据可在 `audio` 中用 `addressAliases: ["小管家"]` 登记额外的助理称呼。录音开头需要完整称呼，之后有停顿转出的标点或空格。别名与该凭据的家庭成员称呼分开登记，沿用原来的本人请求、记忆查询与提醒管理权限。以下命令将同一段合成 WAV 分别交给有别名和默认凭据。本机 Whisper、Qwen 和 DSH 回放仅在已登记别名时生成提醒，并只投递一次。

~~~powershell
powershell.exe -NoProfile -File tests/fixtures/fused-media/generate-room-stream-voices.ps1
node scripts/memory-v2-personal-proactive-smoke.mjs --audio .tmp-dsh/two-voice-real-stream/personal-assistant-address.wav --address-alias 小管家
~~~

`node scripts/memory-v2-personal-proactive-smoke.mjs --colloquial` 回放「以后我准备出门去公司，如果公司附近接下来一小时会下雨，提醒我带伞」。遇到可从同一句原话完整核对的并列或承接条件时，编译器会补齐模型遗漏的前提。缺少其中任何一项观察时，规则继续等待证据。回放检查即使活动已经开启，单独收到降雨报告也不会生成投递。

带「以后」的原生条件提醒以请求的来源时间生效。已登记活动以真实开启时间判断是否在生效之后，新到达的观察沿用活动的原始开启时间。回放在接收请求前开启一项活动，随后补齐两路条件，系统保持静默。再开启一项相同活动，两路条件齐备时只投递一次。升级时可以从旧提醒的可信请求恢复生效时间，撤回此前尚可撤回的动作。

开发实例以 `active` 模式启动时，会在恢复投递前核对旧版原生个人约定的原话、候选和当前约定。若原话可证明漏了一项前提，且补回的条件能绑定到当前获准的来源，系统在同一约定 ID 上生成新版本。无法确认绑定的约定会暂停，记忆面板显示「触发条件待复核」，可取消该约定后重新建立。修订或暂停会撤回旧版本中尚可撤回的动作，已经送达或结果不明的记录保留。

`node scripts/memory-v2-personal-proactive-smoke.mjs --upgrade` 在隔离实例中暂停发件队列，模拟数据库保留了漏掉前提的旧规则，再重启同一份数据。脚本校验旧回执在恢复发件前被撤下、规则 ID 保持一致，并验证只有雨天与玄关条件齐备才投递新提醒。

`--bound-connector` 在独立 DSH 中经私聊 Inbox 提交原话，使用模型替身和合成数据。回放核对约定中的目录绑定、普通文本与其他端点保持静默、无雨状态构成反证、有雨且玄关观察独立时只投递一次，以及待发动作因预报过期而取消。

`--family-bound-connector` 通过房间凭据提交母子对话，用另一位同名成员、错误端点和正确端点的文本报告做对照。三个对照均保持静默。已确认成员的书桌观察与获准手机端点的结构化状态齐备时，实际 DSH Outbox 向开发用本地渠道送达一次。重新提交同一手机事件仍只有一条送达。语音转写、书桌观察、手机状态和语义响应为合成夹具。

另用真实 Qwen3-4B、本地 SQLite 与带凭据的 HTTP 入口回放一段独立的合成家庭对话。相机描述单独到达时静默，登记手机报告条件为假时静默，错误端点报告为真时仍缺证据，登记端点报告为真且书桌描述支持同一成员正在做功课时排队一次。单人和多人归属对照覆盖四条合成描述。模型仍可能把目标出画误判为反驳，从而漏掉提醒。

书桌和手机输入是合成的语义数据，房间输入使用已绑定的合成说话人和受话人，投递文件在 `.tmp-dsh/native-smoke-*`。硬件实拍、自由语音身份归因和外部终端仍按各自的实地验收记录确认。

### 文本观测的来源范围

管理员可在 `native-bind` 中为 `esp32-sense` 和 `connector` 设置 `observationPredicates`。每项由条件键和具体值组成，必须与活动意图中的条件键值一致。例如，相机可登记 `[{"key":"condition","value":"写作业"}]`，手机连接器可登记 `[{"key":"condition","value":"刷娱乐视频"},{"key":"condition","value":"播放课程"}]`。部署者可按来源能力为其他场景配置自己的键值。

系统先按来源范围给模型提示，再逐条检查生成的支持和反驳。已关联活动且没有任何适用条件时，系统记录空观测并重新评估活动。省略该字段沿用原有文本抽取方式，空数组禁用该来源的文本事实。成员、用途、时间范围、记忆授权和投递授权仍分别校验。新写入活动的原生文本观测带有来源绑定版本。来源绑定变更后，带旧版本号的观测会退出触发判断和待发提醒校验，已留存的历史证据仍可审计。结构化事实使用连接器凭据中的 `evidence` 和对应的绑定版本。

当一个自然语言条件同时需要看得见的动作和已确认的活动语义时，可在成员的相机绑定中登记 `observationCompositions`。`aliases` 匹配长期约定中的原话条件，`observation` 指定相机能判断的条件，`context` 指定另一个获准连接器的结构化状态。部署者按来源能力登记条件。例如可用以下字段描述「做作業的時候」。

~~~json
{
  "observationPredicates": [{ "key": "visible.action", "value": "writing" }],
  "observationCompositions": [{
    "aliases": ["做作業的時候"],
    "observation": { "key": "visible.action", "value": "writing" },
    "context": { "endpointId": "study-desk", "key": "activity.purpose", "value": "homework" }
  }]
}
~~~

同一个条件编译为两个都必须满足的事实，沿用同一成员、用途、活动和时效检查。相机模型只收到可见动作，活动语义由指定的结构化来源另行核验。每条证据保留自己的来源与绑定版本。相机重新绑定、上下文过期、证据撤回或条件冲突会影响触发。登记匹配有歧义、缺少来源或缺少记忆授权时，约定停留在提案。结构化来源的凭据必须允许提交登记的键值对。

使用 `node scripts/memory-v2-scheduled-vision-smoke.mjs --family-source-scoped` 回放相机、手机与无关的第三来源。模型与设备数据采用合成夹具，提醒由隔离 DSH 的实际发件队列投递。

给语义评测的 `--observations-only` 回放增加 `--source-scoped-observations`，可以在固定的已批准意图上测试来源范围。启用来源范围后，本地 Qwen3-4B 在 13 个合成语义用例上的结果从 9/13 变为 10/13。补齐文本连接器的条件判断与不确定反证复核后达到 13/13，覆盖明确有雨、有雨并夹带无关否定、明确无雨、预报缺失、地点和时段不同。同一模型从原话开始的基础回放为 9/9，两条长期约定均由模型从合成原话提取并通过激活校验。可提供结构化状态的天气源使用结构化证据接入。

### 本地日程作为活动上下文

在独立开发实例设置 `KAIROS_DEV_CALENDAR_FEEDS_FILE` 为本地 JSON 文件的绝对路径。启动后可原子替换该文件及 `.ics` 全量快照。每个来源字段为 `filePath`、`uid`、`endpointId`、`scopeId`、`actorId`、`purpose` 和 `token`。其中 `filePath` 是快照的本地绝对路径，`uid` 是获准读取的单个事件标识，`token` 使用该连接器的独立来源凭据。配置文件包含凭据，应存放在私有 runtime 目录。开发 profile 以外也可通过插件选项 `memoryV2CalendarFeedsFile` 配置。

1. 在 `native-bind` 中登记 `source: "connector"`、确切的作用域、成员和用途，并设 `providerActivityWindow: true`。为相同成员和用途登记相机与其他联合输入来源。
2. 使用 `source-credential-issue` 签发该来源凭据。将 `activity.observed` 设为 `{"key":"calendar.window_active","value":true}`，在 `evidence` 给同一个键配置 `values: [true]`，并在 `activity.endpoints` 列出需要加入该活动的输入。`activity.maxDurationMs` 仍限制活动最长时长。自动取证还要在同一凭据指定 `activity.capture`，并持有独立的 `capture` 授权。日程来源本身需要成员的 `remember` 授权。
3. 若某个口头条件需要同时证明日程计划与现实行为，在 `observationCompositions` 中将 `context` 指向日程来源及 `calendar.window_active=true`，将 `observation` 指向相机可判断的动作。其他数字信号可以作为独立条件或例外继续使用。

读取范围限定为精确 UID 的单次事件，目前支持 UTC 或可明确解析的 IANA 时区以及明确的 `DTSTART` 和 `DTEND`。快照保留事件起止和版本作为窗口依据，写入记忆的日程证据只有结构化状态和时间。活动在日程结束与授权的最大时长中较早的时刻失效。取消、将事件移出全量快照或来源失效会撤回活动和仍可撤回的投递。改期递增 `SEQUENCE`，重启保留已接受版本，忽略较低版本。仅更新版本且起止时间相同会保留原活动。实际改期创建新的活动窗口，条件再次具备时可能再次投递。来源读取失败后会关闭已开启的窗口，同一个已关闭版本恢复后保持关闭。当前适配范围为本地 `.ics`，循环事件、全天事件和云日历账号还需独立接入。 [iCalendar RFC 5545](https://www.rfc-editor.org/rfc/rfc5545.html#section-3.8.7.4)

使用下面的命令在独立 DSH 中回放。该用例生成专用日程，覆盖计划开启、取消、旧版本重放和从完整快照移除。相机、语音和手机输入使用合成夹具，ASR、VLM、语义模型和 DSH 投递均通过运行中的实际服务。

~~~powershell
node scripts/memory-v2-fused-media-smoke.mjs tests/fixtures/fused-media/fixture-calendar.json
~~~

既有作业回放曾把「手持笔和本子」画面判成正在写字。开启观测证据核对时，Kairos 会先检查视觉描述的引用是否仅描述物件持有、姿态或位置，再复核候选引文与条件的语义关系。明确发生的动作可以使用同义表达和跨语言描述。已确认动作的目的仍需来自能说明目的的证据，例如同一个伴学条件下获准的日程状态。定时单帧保留采集时间作为证据时间，不把绝对时钟混入模型的视觉描述提示。

下面的回放检查视觉引用与触发结果，涵盖持笔、拿钥匙、同义动作、明确否定与成员归属。模型输入来自合成案例。日程、视觉模型和模拟板的联测使用上面的独立命令。

~~~powershell
node --experimental-transform-types scripts/memory-v2-semantic-eval.mjs --configured --json-schema --observations-only --ground-observations --source-scoped-observations --observation-holdouts --trace-observations
~~~

### ESP32 实地试用与定时视觉

`Get-Help ./scripts/kairos-dev.ps1 -Full` 提供独立网关启动与配对步骤。使用 `-DeviceGateway -RuntimeName board-lab` 将开发设备令牌、TLS 证书及采集目录放入该 runtime。设备指向对应的 WSS 入口。开发 profile 的 `-DevicePerception` 读取专用的 `KAIROS_DEV_VLM_URL`、`KAIROS_DEV_VLM_NAME` 和可选 `KAIROS_DEV_VLM_API_KEY`，ASR 可用同样方式独立配置。

为真实设备登记 `esp32-sense` 来源和已确认活动，再为该成员登记同一用途的 `capture` 和 `remember` 授权。定时采集的授权限制使用 `sourceKeys` 和 `kinds:['vlm']`。调用 `capture-schedule-arm` 时传入 `scopeId`、`endpointId`、`grantId`、`startsAt`、`endsAt` 和 `intervalMs`。采集计划必须落在已登记的活动窗口内。设备处于自主模式且 ID 匹配时，每次默认采集一帧，音频请求为零秒。`capture-schedule-status` 查看结果，`capture-schedule-stop` 停止采集。设备解绑、活动关闭、授权结束或撤销也会使采集失效。

停止计划会中断当前取帧请求。活动、授权或在场条件在取帧期间失效时，Kairos 会关闭请求，网关随即取消该次采集。关闭 Kairos 宿主也会取消当前请求，重启后再按已保存的计划和届时的授权判断是否继续。

需要短时序对照时，在 `capture-schedule-arm` 或来源凭据的 `activity.capture` 指定 `frameCount` 为 `2` 或 `3`，并在成员采集授权的 `restrictions.maxFrames` 明确允许相应帧数。网关沿用 ESP32 的 `sense` 协议，严格检查同一设备会话返回的帧数和网关接收时间。Kairos 按相对首帧的时间顺序将一个完整序列交给视觉模型，用实际首尾时间记录为一条证据。缺帧、时间重复或越过采集窗口的序列会被拒绝，JPEG 通过内存处理。服从来源独立性条件的规则仍将这一序列视为同一个来源。

~~~powershell
node scripts/memory-v2-fused-media-smoke.mjs tests/fixtures/fused-media/fixture-calendar-burst.json
~~~

联测使用实际 ASR、VLM、语义模型和 DSH 发件队列。模拟板分别返回缺帧序列、缺少写字证据的完整序列和写字正例的完整序列。它验证采集、证据合并和一次送达，动作识别的现场验收需要实际连续画面。

本地 SmolVLM-256M 对照用同一末帧分别测试末帧单张、三帧序列和末帧重复三次。小球移动、灯光变化和纸上书写变化三种合成画面均未获得明确的帧间变化描述。单帧和真实三帧序列的中位耗时分别约 2.22 秒和 4.79 秒。多帧按需启用，模型是否能支撑时序条件需逐场景验证。

为同一个结构化活动凭据加入 `activity.capture`，可以随活动自动安排取帧。相机须列在该活动的端点中，且其 `devicePersonId` 与活动成员一致。多人轮流使用同一位置时，可在相机的 `native-bind` 增加 `audienceEndpointId`，指向同一作用域、用途、成员和板 ID 下独立登记的在场连接器。Kairos 在采集前检查成员独处，在送入视觉模型前核对独处状态覆盖整个采集时间窗，在记忆投影前后重新核对。当新报告无法覆盖较早画面的采集时间时，本次画面放弃归因。

`node scripts/memory-v2-fused-media-smoke.mjs tests/fixtures/fused-media/fixture-calendar.json --shared-camera` 使用相同的合成画面验证三个对照。在场状态未知或显示有人同处时，无采集请求和提醒。取帧期间状态改变时，收到的画面不进入视觉证据。确认目标成员独处且手机状态吻合时，实际 DSH 只投递一次，模拟 ESP32 确认播放。

~~~json
{
  "endpointId": "desk-camera",
  "grantId": "child-desk-capture",
  "intervalMs": 6000,
  "maxWindowMs": 24000
}
~~~

取帧窗口从活动的原始开始时间计，最长不超过活动本身。每次取帧前后检查活动、开启它的来源凭据、原始开启证据、连接器记忆权限，以及摄像头的采集和记忆权限。活动结束、凭据轮换或撤销、证据撤回及授权失效都会停止取帧。轮换后的凭据可以为后续活动授权。设备退出自主模式或摄像头 HTTP 请求提前断开时，网关会取消尚在进行的取帧。

V2 定时取帧通过带凭据的 `/sense/vision-frame` 在内存中向视觉模型传递单张 JPEG。网关和 Kairos 进程都不写入定时取帧的原图，持久记忆使用带来源时间的视觉摘要。此入口最多返回 256 KiB，采集音频时长为零。旧的按需感知继续按原用途保存媒体。

`node scripts/memory-v2-scheduled-vision-smoke.mjs` 使用独立 DSH、真实 TLS 网关、合成 WSS 设备和两个本地模型替身。它检查一帧无音频、真实来源时间、已绑定成员和 V2 记忆写入。

`node scripts/memory-v2-scheduled-vision-smoke.mjs --automatic` 复验三个活动，各由结构化报告自动触发一次取帧。活动结束、撤销取帧授权和撤销发起活动的凭据分别使后续周期静默。重新授权并开启新活动后恢复取帧。模型与板端响应均使用测试替身。

`node scripts/memory-v2-scheduled-vision-smoke.mjs --family` 通过房间凭据提交成员的原话约定，由结构化报告开启活动，再经真实网关从模拟设备取帧。回放核对手机状态与视觉依据、DSH 投递状态，以及推理期间和结束后的感知目录。图像、对话与模型响应使用合成夹具。

### Android 前台应用试用

开发机可通过 `scripts/android-foreground-source.mjs` 将已授权 USB 调试的 Android 测试设备接入隔离 Kairos。脚本按配置的设备序列号调用 ADB，核对已登记的 `androidUserId`，读取 ActivityTaskManager 的 resumed activity，再将包名在本机映射成已登记的类别。发送给 Kairos 的字段为类别事实或未知字段、采集时间和有效期。其他用户、多个候选应用、锁屏、息屏、未登记应用以及读取失败会产生未知报告。前台应用类别只支持应用是否在前台的判断。 [Android ADB](https://developer.android.com/tools/adb) · [AOSP 活动输出](https://android.googlesource.com/platform/frameworks/base/+/f8c50163a02f1a815cb3e56ea1c251a4c56aa16f/services/core/java/com/android/server/wm/Task.java#5755)

为指定成员登记 `connector` 来源，给该来源记忆授权，并在对应凭据的 `evidence` 中登记字段及全部允许类别。需要和其他来源共同判断时，将手机端点加入相关活动。试用配置可以存放在 worktree 的 `.tmp-dsh` 下。

~~~json
{
  "baseUrl": "http://127.0.0.1:3183",
  "tokenEnv": "KAIROS_ANDROID_SOURCE_TOKEN",
  "serial": "TEST_DEVICE_SERIAL",
  "androidUserId": 0,
  "adbPath": "adb",
  "pollIntervalMs": 3000,
  "evidenceTtlMs": 8000,
  "fieldKey": "digital.phone.foreground_category",
  "packageCategories": {
    "org.fixture.player": "short-video",
    "org.fixture.study": "study"
  }
}
~~~

按测试手机实际安装的应用替换示例包名。将签发的令牌设到配置指定的进程环境变量，再运行 `node scripts/android-foreground-source.mjs --config .tmp-dsh/android-foreground.json --once`。省略 `--once` 可持续采样。开发入口只接受本机环回地址。

接入前可运行 `node scripts/android-foreground-source.mjs --config .tmp-dsh/android-foreground.json --check`。命令通过 ADB 查询指定设备当前的 Android 用户，并向独立 Kairos 实例执行带凭据的 GET。输出的 `android` 和 `endpoint` 分别报告设备和来源状态，包括等待活动、授权失效及类别未登记。预检只返回状态码，不读取前台应用，也不写入证据。 [AOSP 当前用户查询](https://android.googlesource.com/platform/frameworks/base/+/08e20afd61c8/services/core/java/com/android/server/am/ActivityManagerShellCommand.java)

ADB 读取从发起时开始计入证据有效期。一次读取占用部分时限时，类别只保留剩余的有效时间。读取已超过时限、无法完成或本机时钟倒退时，连接器上报未知状态。读取跨越已登记活动边界时，等下一条落在有效活动内的样本。

`node scripts/memory-v2-scheduled-vision-smoke.mjs --family-android` 使用 ADB 输出夹具和真实隔离 DSH，验证已登记的不同类别可以支持或反驳同一条件，未登记应用保持静默。相机证据和登记类别齐备后只投递一次。本机尚未发现可用于 USB ADB 联测的 Android 测试设备。

`node scripts/memory-v2-fused-media-smoke.mjs tests/fixtures/fused-media/fixture-calendar-android.json` 通过同一适配器摄入合成 ADB 输出，联通本地日程、实际语音和视觉模型、DSH 发件队列和模拟 ESP32。验收还要求未知报告到达时旧类别尚未过期，Kairos 撤回基于旧类别的待发提醒。

上述命令加 `--android-outage-recovery` 会让本地 Android 查询暂时失败，再经实际 DSH 接口补送一条较早的报告。已撤回的提醒保持撤回。相同活动重新收到当前手机状态后会更新判断，下一项独立活动在证据齐备时可提醒一次。

### 用真实模型串联语音、视觉和投递

在独立 worktree 根目录为 `KAIROS_DEV_ASR`、`KAIROS_DEV_VLM` 和 `KAIROS_DEV_MODEL` 分别设置私有环回 `_URL` 及 `_NAME`，先构建，再运行下面的命令。脚本启动和关闭一个临时 `kairos-dev` 实例，使用 DSH 3184 和模拟板网关 18990、18991。

~~~powershell
pnpm build
node scripts/memory-v2-fused-media-smoke.mjs tests/fixtures/fused-media/fixture.json
node scripts/memory-v2-fused-media-smoke.mjs tests/fixtures/fused-media/fixture-homework.json
~~~

随附的音频由 SAPI 合成，相机帧为生成的插画。Whisper base 从 WAV 转写「小雨，写字的时候别玩手机，可以查资料」。已登记受话人的实际转写成为家庭约定的来源，Qwen3-4B 提取触发条件和例外。独立的结构化来源开启后续活动，模拟 ESP32 经真实 TLS 网关交回 JPEG，SmolVLM-256M 描述画面中的写字动作，再由 Qwen 核对活动条件。手机状态来自带凭据的合成结构化报告。

联测覆盖缺少手机状态、另一位成员的手机、允许查资料、活动外报告及重复报告。目标成员的娱乐状态与视觉依据齐备时，只形成一条 DSH Outbox `sent` 回执。模拟板收到实际合成的 PCM 后回报匹配样本数的 `played`。动作解释可查到原 WAV 的转写证据和触发依据。

作业联测使用另一段合成原话。活动标为作业但画面只有孩子坐在桌前时保持静默。相同写字画面出现在自由写作时也保持静默。作业上下文、写字动作和手机娱乐齐备时，动作解释分别引用三路证据。活动语义和手机状态由登记的测试连接器提供。现场采音、实拍、手机上报和可听播放按真机验收。

也可以让两名成员的声音都经过流式采音入口。运行方式与上面的联测相同，再准备 CAM++ 模型和 Sherpa-ONNX 运行库，路径与 `fixture-room-stream.json` 中的设置一致。音频生成脚本使用 Windows OneCore 的 Huihui 和 Kangkang 普通话语音，在默认目录 `.tmp-dsh/two-voice-real-stream` 保存测试录音和登记样本。两个音色均为合成成人声，其中一位在回放里扮演孩子。原始合成语音的较长停顿经过压缩，手机与作业活动使用合成状态。

~~~powershell
powershell -NoProfile -File tests/fixtures/fused-media/generate-room-stream-voices.ps1
node scripts/memory-v2-fused-media-smoke.mjs tests/fixtures/fused-media/fixture-room-stream.json
~~~

该用例检查真实 CAM++ 分别归属两轮、Whisper 转写原话和回应、证据链接进入 SQLite，以及 Qwen 根据监护人的原话提取作业条件和查资料例外。实际 SmolVLM 处理合成书桌画面。系统分别验证坐着但没写字、自由写作、手机空闲和查资料，最终只在作业、写字和手机娱乐齐备时向目标成员投递一次。模拟板校验播报的 PCM 样本数。

沿用同一套音频生成与联测命令，将清单换成 `tests/fixtures/fused-media/fixture-borrowed-notebook.json`，可回放家庭成员讨论借来的笔记本怎么收纳。借用状态与柜子状态分别来自授权的模拟连接器。手机画面和手持自有笔记本的活动均保持静默。手持画面、借用来源和柜子状态齐备后，系统只向约定对象投递一次，模拟板回执为 `played`。语音身份、转写、视觉和语义均使用本机模型，音频与画面为合成素材。

在第二条命令末尾加 `--shared-camera`，可同时检查共享摄像头归因。成员未知或目标成员并非独处时不取帧。取帧期间在场状态变化时，已取得的画面不写入记忆。

在第二条命令末尾加 `--temporary-permission`，可回放家长在孩子回应后追加的「你今天可以玩手机」。脚本核对两种字形的真实转写、许可的原始时间和后续静默，并验证撤回许可证据后，下一次活动可按原约定提醒。

房间称呼允许逗号或冒号。长期约定编译接受简繁体时间标记和指令，同时保留原始转写字形作为引文。手机目录中的简体和繁体别名按各自原词登记。

### 使用专用模型复验

在运行脚本的 PowerShell 进程中设置 `KAIROS_DEV_MODEL_URL` 和 `KAIROS_DEV_MODEL_NAME`。模型端点需支持 OpenAI 兼容的 Chat Completions 及 JSON 对象输出，地址可写完整 URL 或以 `/v1` 结尾的基址。使用 HTTPS 地址，或本机 HTTP 回环地址。端点需要鉴权时，通过现有的开发凭据管理方式为该进程提供 `KAIROS_DEV_MODEL_API_KEY`。

开发 profile 的 `KAIROS_DEV_MODEL_RESPONSE_FORMAT` 默认是 `json_object`。对于明确支持 `json_schema` 的端点，可将其设为 `json_schema`。Kairos 仍校验候选结构、成员、证据引用和绝对时间。`KAIROS_DEV_MODEL_TIMEOUT_MS` 默认 15000，可按本地模型实测延迟调整。视觉和数字观察会获得当前已确认参与者，以及同一用途下仍获授权、适用该人的约定条件与例外的精确值。模型用当前证据判断这些条件，授权、证据独立性和投递由决策层核验。

用以下命令对照模型在两种输出格式下的表现。评估使用合成文字、已确认参与者和固定源时间，执行到动作排队。它分别报告家庭约定、陪学条件与例外、错误成员、单一来源、过期证据，以及个人出门带伞。只要有案例未达到预期，命令就返回非零退出码。长期约定未能激活时，依赖该约定的后续案例会标为未执行。

~~~powershell
node --experimental-transform-types scripts/memory-v2-semantic-eval.mjs --configured
node --experimental-transform-types scripts/memory-v2-semantic-eval.mjs --configured --json-schema
~~~

本地首轮基线使用 llama.cpp b12924 和 Qwen2.5-1.5B-Instruct Q4_K_M。两条长期约定在 `json_object` 模式下均因候选结构不合格被拒绝。`json_schema` 模式得到结构可解析的候选，但模型给两条没有指定绝对时间的约定添加了无有效偏移的时间，两条仍被拒绝。其余七个案例依赖约定生效，均未执行。 [Qwen 模型卡](https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF)

同一台 Windows 电脑用真实 SmolVLM-256M-Instruct Q8_0，通过现有视觉接口识别出合成单帧里手持的笔记本和手机。单帧约 1.5–1.7 秒，双帧约 3.2 秒。两帧输入只描述了最后一帧的手机，五次推理均以纯文本返回。这组测量覆盖图像描述和解析回退。 [SmolVLM 模型卡](https://huggingface.co/ggml-org/SmolVLM-256M-Instruct-GGUF)

### 逐条核对观察证据

开发 profile 可通过 `KAIROS_DEV_GROUND_OBSERVATIONS=1` 启用逐条核对。对于已确认成员和仍获授权的活动约定，抽取器把当前视觉或数字观察与具体条件逐条比较。模型结合来源已确认的参与者，理解对话引文中的第一或第二人称和时间从句。当前观察中的其他人物或含糊归属保留为未知。模型返回支持、反驳或未知。只有引用能在当前观察原文找到、索引有效且无重复判断的结论，才作为该成员的决策事实。没有可核对条件时，通用抽取结果可以进入记忆，后续提醒使用新一轮观察重新核对。引文核验可发现编造引用，观测是否推出行动仍取决于模型是否理解该引文。

语义模型把视觉证据初判为未知时，符合单人陈述格式且逐字表达完整条件的英文描述可以提交原句进行第二次证据复核。这个路径只处理直接描述的动作或状态。物品来历、用途等仍由各自的条件和来源核验。否定、不确定或涉及多人的描述继续使用常规判断。

运行观察专项评估时，脚本会用人工定义的长期约定初始化状态，八个合成案例只给模型评分观察判断。屏幕不可辨认的新增案例有两个独立来源，预期仍因短视频条件证据不足而保持静默。完整评估仍检查模型从原话建立约定的能力。

~~~powershell
node --experimental-transform-types scripts/memory-v2-semantic-eval.mjs --configured --json-schema --ground-observations
node --experimental-transform-types scripts/memory-v2-semantic-eval.mjs --configured --json-schema --ground-observations --observations-only
node --experimental-transform-types scripts/memory-v2-semantic-eval.mjs --configured --json-schema --ground-observations --observations-only --observation-holdouts --trace-observations
~~~

额外的观察回放核对两种情况的事实方向和最终决定。目标成员出画保持未知，仍在画面里且明确未写作业可以成为反证。`--trace-observations` 按条件索引记录模型判断和引文是否出现在合成输入中，便于区分误判与引文核验失败。诊断开关沿用同一批模型请求。

对于文本连接器，如果首次判断只有一条反驳的非空引文无法在原文找到，Kairos 可再用一次有上限的调用，从原文的编号句段中选择同一地点、时间和属性的反证。无法选择时保留未知。核验通过的片段只可反驳尚未有直接证据的必要条件，决策保留来源 ID。它不形成普通记忆事实，也不改变例外条件的判定。观察专项还覆盖缺测，以及其他地点或时段的报告。

文本连接器的支持引文或所在句包含否定、不确定措辞时，Kairos 从与原引文重叠的原文句段再核对一次。同一份观察最多为一项待核实的支持追加调用，多个待核实的支持保留为未知。核验仍可选中明确成立、旁边同时有无关否定的条件，也可选中条件本身描述的否定状态。结构化连接器继续按登记字段和来源直接判断。

文本连接器的条件可以描述成员、相关对象或外部状态。第一次判断核对同一实体、属性、地点和时间。反证引文或所在句包含缺测或不确定措辞时，即使引文确实存在，也从其原文上下文独立核验是否明确表达相反状态。同一份观察最多为一项待核实的反证追加调用。没有选到足够的原文句段时，条件保持未知。

Qwen3-4B-Instruct-2507 Q4_K_M 的完整评估为 0/9。两条原话均生成合法候选，但没有填写提醒收件人和结构化触发条件。个人案例还把「接下来一小时会下雨」错解成一小时后提醒。人工初始化约定后的观察专项评估为 5/8。模型正确判断了课程例外、其他成员、单一来源、屏幕内容不可辨认和下雨时带伞。模型在娱乐视频场景引入冲突，过期观测场景给出错误的静默理由，并把明确晴朗无雨的报告判为下雨，排队了一条误提醒。逐条件核对保持为可选配置。 [Qwen3 模型卡](https://huggingface.co/Qwen/Qwen3-4B-Instruct-2507)

### 从原话提取长期约定

开发 profile 可通过 `KAIROS_DEV_COMPACT_STANDING=1` 启用长期约定的紧凑提取。模型从参与者已核验的原话中引用适用范围、触发条件、例外和提醒内容。家庭对话中的约定也可以用「写作业的时候不要玩手机」一类由活动限定的指令表达。Kairos 核对原话中的活动范围和指令，禁止的行为是另一个待核对的触发条件。面向 Kairos 的本人请求绑定说话人，家庭环境对话绑定已经确认的受话人。含「今天」「这次」等限定的家庭指令可在已确认的当前活动内处理，通用抽取得到的跨活动候选保留为提案。激活仍经由成员、来源、有效期和投递授权判断。

对明确长期适用且由「而且」「并且」等连接的条件，编译器直接核对原话并补齐模型漏摘的并列项。家庭约定中的已确认活动范围仍参与判断。遇到显式的「或」或混合逻辑，只保存为提案。带此类措辞的既有家庭约定需要用原话复核并按当前编译方式登记。

`node scripts/memory-v2-scheduled-vision-smoke.mjs --family-implicit` 在隔离 DSH 中运行两类家庭对话。带「这次」的指令即使被模型当作长期约定，也只留下提案，后来活动没有投递。由活动限定的长期约定在后来读到「查资料」时保持静默。随后获准手机报告娱乐状态和独立相机观察齐备，Outbox 只送达一次。模型响应、设备和对话是合成夹具。

本地 Qwen3-4B 的补充回放中，写作业和录音两条原话都建立了适用于已确认听话人的约定，并分别保留两个触发条件和例外。「今天」限定、引文和转述三个对照均保持静默。三个对照的通用抽取仍会生成无法验证的角色引用，抽取器拒绝了这些结果。

显式家庭约定的原话若同时包含活动前提和后续条件，Kairos 可补齐模型漏掉的明确活动引文。另句引用的许可保留为例外。观察中单独说明成员未入镜的引文保持未知。同一引文被用来反驳多条非互斥的原话条件时，Kairos 检查引文是否涉及对应条件，再接受反证。

~~~powershell
node --experimental-transform-types scripts/memory-v2-semantic-eval.mjs --configured --json-schema --ground-observations --compact-standing
~~~

用同一个 Qwen3-4B 权重重跑固定文字回放得到 7/9。家庭与个人两条长期约定均从原话激活，带伞正例产生一次排队，晴天缺乏明确反证，陪学正例因模型给出冲突证据保持静默。另外用真实 Qwen3-4B、本地 SQLite 和合成玄关描述复验已登记天气字段。模型从原话抽取出预报条件，结构化无雨状态得到 `condition_refuted`，后续有雨状态得到 `conditions_supported` 并排队一次。实际房间音视频和终端送达仍按各自的实地验收记录确认。

补齐原话条件和引文核验后，原有九条固定文字回放得到 8/9。陪学正例可用相机和手机两份文字观察排队一次。无雨文字回放保持静默，仍因模型引用不成立而缺少有效反证。观察专项中的出画对照在摄像头观察阶段保持未知，但随后手机文字仍可能误判作业条件。结构化来源继续使用已验证的数据字段判断。

启用上述文本反证核验后，同一组九条合成文字回放得到 9/9。无雨案例从原预报句选中有完整地点和时间的否定，记录为 `condition_refuted` 并保持静默。

手工预置规则的扩展观察回放为 8/12。缺少预报和其他地点、时段的报告均保持未知。该模式下的无雨案例首次把原句判成支持下雨，仍产生一次错误排队。二次核验处理首次反驳缺引文的情形，首次误判为支持仍需单独解决。

增加支持引文核验后，九条固定回放仍为 9/9，手工预置规则的扩展观察回放为 9/13。无雨的错误排队被拦截，最终保持未知，仍缺有效反证。新增的真实降雨加无关否定案例正常排队一次。

~~~powershell
node scripts/memory-v2-native-smoke.mjs --real-model --voice
~~~

该模式在 `127.0.0.1:3184` 启动临时 profile，通过专用端点提取合成飞书消息和合成转写，并验证原消息追加一分钟的绝对到期时间、群聊静默、转写归因和唯一的本地投递。语音输入经受控 ESP32 HTTP 入口提交转写。运行产物在 `.tmp-dsh/native-smoke-*`，脚本结束时停止临时实例。配置专用模型后，也可以用 `pwsh -File scripts/kairos-dev.ps1 -Action Start -RealModel` 启动常规开发 profile。

`work-request` 记录具备作用域许可的 DSH 工单请求。`work-status` 查阅已接收的 Trigger、匹配的 Ticket 和报告版本，或登记 Worker 工作目录中的唯一成果。`work-deliver` 需要同一个人的报告投递授权，其中 `actions` 包含 `report_result`，`workIds` 包含工单 ID，`channels` 包含本次选用的渠道。默认写入带报告版本及附件摘要的本地投递文件，配置了飞书桥与本人私聊绑定时也可提交附件。工单的原生回执进入内部通道。

用 `work-subscribe` 按工单 ID 和指定的投递授权开启自动交付。后台读取已受理工单和报告版本，不依赖界面轮询。用 `work-subscription` 查看订阅和最近排队版本，用 `work-unsubscribe` 停止后续自动交付。发送前会重新核对工作读取许可、投递授权和当前订阅。

`legacy-enroll-reminder` 可将已有的单收件人、本人私聊直发提醒交给 V2，沿用原消息 ID。已有或状态不明的回执进入对账，`legacy-reminder-status` 查看归属、决定和投递状态。接管依赖 DSH 实际提供 Outbox 状态读取。

DSH 从旧版飞书收件箱通道实际发送已接管的提醒前，会只读核对当前 Fact、原投递版本、正文、收件人、投递授权和确认依据。使用同一数据目录切回 `legacy` 模式时，排队中的已接管提醒仍按这一授权发送。已标记为接管但缺少授权记录的回执保持静默，普通旧提醒继续走原通道。回归在同一份 DSH 与 Kairos SQLite 上重启，在后台对账前恢复队列投递。回放中的飞书为本地替身。

V2 接管后保留对同一 Fact 的归属。改期导致投递版本递增时，旧版本按原回执核对和撤回。新版本等待 `legacy-enroll-reminder` 明确登记当前正文、时刻与收件人，再经当前授权发送。回退至 `legacy` 同样执行该约束。`node scripts/memory-v2-rollback-smoke.mjs --legacy-reminder-reschedule` 在独立 DSH 中验证旧回执失效、仅重授授权仍保持静默、登记新版本后只发一次。

### 继续跟踪在途旧工单

从受控 Memory V2 接口调用 `legacy-adopt-work`，将 DSH 已受理的旧工单纳入个人作用域。发起人须为自己提供当前可用的 `read` 授权，`granteeRef` 为 `kairos`，授权用途与登记请求一致，`restrictions` 为 `{"actions":["dsh_work"],"ticketIds":["原 Ticket ID"]}`。确认依据要保留该成员已核验的说话人关系。下例中的 ID 对应当前 profile 的旧 Fact、DSH Ticket 和 V2 授权。

~~~json
{
  "command": "legacy-adopt-work",
  "factId": "legacy-fact-id",
  "input": {
    "scopeId": "owner",
    "requesterId": "owner",
    "grantId": "read-ticket-id",
    "purpose": "office",
    "ticketId": "original-ticket-id"
  }
}
~~~

V2 核对 DSH 保存的唯一发起 Trigger、原 Thread 与 Ticket 关联，记录原标识并使用原 Worker。已完成的工单也可使用 DSH 保留的接受决定建立关联。后续用 `{"command":"legacy-work-status","scopeId":"owner","ticketId":"original-ticket-id"}` 查进度、可核实的报告版本和原 `kairos-result:<ticketId>` 回执。缺失回执保持 `unknown`。撤回读取授权后，V2 隐藏记录。重复登记同一工单继续复用原映射，其他成员或作用域无法重新绑定。

默认接入只读取工单进度。需要用同一张旧工单发布受控私聊完成件时，在 `active` 模式中从 `kairos-inbox` 发起的已登记工单获得读取授权后，可在 Worker 报告就绪前调用 `legacy-work-approve-delivery`。输入 `scopeId`、`ticketId` 和独立的 `grantId`。发起人对自己签发的 `deliver` 授权应使用与读取相同的用途，限制为 `{"actions":["report_result"],"ticketIds":["原 Ticket ID"],"channels":["feishu-private"],"routeIds":["已登记私聊终端 ID"]}`。授权、终端和确认依据在成果入队前和实际发送前都要有效。

获准工单由原 Worker 完成，Kairos 使用原报告 ID、`kairos-result:<ticketId>` 和已登记的飞书私聊。附件使用该 Worker 归档到工单专用目录的版本，入队时保存摘要，发送时再核对。DSH 原生回执没有回复用途。对选择受控私聊的工单，`kairos-inbox` 上的其他回复路径由发送入口拦截，保留它们的 DSH 丢弃回执。适用范围限定为上述通道，已经进入外部发送的回执沿用原结果。

跨版本回放使用同一份 DSH 库和旧状态。Worker 运行中登记，完成件与原会话的原生回复同时入队，再用同一份库切回 `legacy` 模式恢复队列。尚在队列中的完成件仍复核原授权、终端和附件。回放检查原会话原生回执被拦截、获准附件只发往私聊一次、撤权或篡改附件后静默。外部发送端使用本地飞书替身。

### 事件删除与证据撤回

在事件面板删除旧事件时，旧库在同一次提交中保存事件和相关服务的删除标记。V2 读取标记后撤回这个来源下各作用域中的导入副本和衍生证据，保留独立 Observation 及其他事件。旧快照再次导入也会跳过已删除的 ID。待发提醒按原投递 ID 撤回，重启会补做尚未完成的撤回。已发送的回执保留。若撤回时外部发送已开始且结果未返回，继续按原 ID 核对状态。已受理的 DSH 工单仍可交付结果。

### 按成员与用途查询记忆

用受控命令 `member-query-issue` 为已登记成员签发短期凭据。输入为 `{scopeId,principalId,purpose,validUntil}`，有效期最长 24 小时。返回 `id`、`token`、`validUntil`，数据库保存令牌摘要。凭据绑定查询者、作用域和用途，通过 `member-query-revoke` 传入凭据 `id` 即可撤销。

成员适配器通过 `POST /kairos/api/memory-v2/query` 提交请求，使用 `x-kairos-query-token`。请求可含 `subjectPersonId`、`query`、`at` 和 `limit`。默认查询自己的记忆，返回至多八项。`at` 用于筛选当前最新修订在指定时点的事实有效期。调用时已经完成投影的主张可以按原采集时间检索，读取权限始终以调用时为准。候选按关键词和时间排序。结果包括主张、视角及支持或反驳的证据引用，原始转写与媒体继续留在证据存储。

每个涉及的数据主体，包括派生证据中的相关成员，都要为自己签发当前用途的 `read` 授权，`granteeRef` 为 `person:<查询者 ID>`。授权限制必须列出可读取的 `sourceKeys`，可进一步限定 `kinds` 和 `predicates`。被撤回的证据及依赖它的派生主张退出结果。分区、用途和成员绑定由服务端凭据提供。普通聊天终端还需要将已验证的成员身份接入该查询通道。

新投影与原生结构化观察在写入主张修订时同时保留用途。受控 `claim` 命令也可在创建修订时提供顶层 `purpose`。缺少这一来源记录的历史数据可在现有管理面板查看。使用 `node scripts/memory-v2-member-query-smoke.mjs` 验证隔离 DSH 的成员、作用域、用途、证据撤回及凭据撤销。

### 从飞书私聊查询自己的记忆

在使用开发飞书桥的 active profile 中，先用 `terminal-bind` 将成员的 `feishu-private` 终端绑定到飞书 `ou_…`，再用受控 `member-query-feishu-bind` 登记 `{conversation,sender,scopeId,principalId,purpose}`。其中 `conversation` 为飞书私聊的 `oc_…`，`sender` 须与该成员的终端地址相同。`member-query-feishu-unbind` 按 `conversation` 撤销该绑定。

支持「查记忆」「查记忆：台灯」和「帮我查一下关于台灯的记忆」，以及对应繁体写法。可选主题按字面关键词检索，结果至多五条。飞书私聊查询沿用上述成员与用途授权，回复用「观察记录」「转述记录」「证据反驳」等标签区分证据方向。

Kairos 用飞书消息 ID 去重。私聊事件须发生在登记之后，请求有效期为消息发出后五分钟。符合查询句式的消息由私有查询路径接管，共享 Router 只处理其余消息。DSH Outbox 记录稳定的请求引用，发送时核对绑定和读取授权，在飞书桥收到确认回执后记为已发送。使用 `node scripts/memory-v2-feishu-recall-smoke.mjs` 复验隔离 DSH 和模拟飞书发送端。

### 在飞书私聊管理自己的提醒

在该成员现有的 `member-query-feishu-bind` 登记中加 `manageReminders: true`。成员在已登记的飞书私聊发送「我的提醒」查看本用途下发给自己的提醒和短码，再发送「暂停提醒 `<短码>`」或「恢复提醒 `<短码>`」。Kairos 只在成员具备对全部本人依据的当前读取授权时显示提醒标题。

暂停接收在私聊消息获准后立即生效，Kairos 同时撤回尚可撤回的待发提醒。成员偏好独立于管理员的规则状态，恢复接收仍须满足规则与投递授权。重复消息按标识去重，乱序到达的较早指令保持原判定。回执经现有私聊通道投递。独立回放命令为 `node scripts/memory-v2-feishu-recall-smoke.mjs --manage-reminders`。

发送「提醒原因 `<短码>`」查看同一规则版本中最近一条确认送达的提醒。Kairos 在回复时重新检查成员对依据及其上游证据的读取授权。依据只涉及本人且均可读时，会给出时间或条件触发的说明。其他情况下只确认该成员自己的提醒已送达。

切换到 `legacy` 或 `shadow` 后，曾登记的飞书私聊仍保留这类命令的私有路由。旧 Router 继续接收同一会话里的普通消息。恢复私有入口后，仍在原始时限内且授权有效的待处理命令从原会话接续。使用 `node scripts/memory-v2-feishu-recall-smoke.mjs --rollback-privacy` 复验。

### 从 ESP32 暂停自己的主动提醒

已登记的成员可说「凯罗斯，暂停我的主动提醒」和「凯罗斯，恢复我的主动提醒」。为这位成员的房间音频来源凭据同时登记 `audio.addressedRequests: true` 和 `audio.manageReminders: true`。这两个命令修改该说话人、房间分区和用途下的接收偏好，暂停时撤回可以撤回的提醒，也约束将来产生的提醒。单条提醒的暂停保持独立，因此恢复用途级接收后仍尊重逐条设置。后台工单报告沿用报告交付授权。系统只保存命令处理标记和接收偏好，成员可在获准的飞书私聊发送「我的提醒」核对当前状态。

~~~powershell
powershell.exe -NoProfile -File tests/fixtures/fused-media/generate-spoken-recall-voices.ps1
node scripts/memory-v2-esp32-recall-smoke.mjs --whisper --current-recall --manage-reminders
~~~

回放使用已配置的本机 Whisper 与 CAM++。它核对已登记声线的暂停和恢复、实际 DSH 待发回执的撤回、重复话轮以及新提醒的播放回执。

### 从 ESP32 房间语音查询自己的记忆

使用同一隔离 profile 的 ESP32 网关、房间采音和本地说话人识别连接器。为获准查询的说话人签发房间音频凭据时，在现有 `audio.addressees` 旁加入 `audio.recall: true`。连接器只在匹配到已登记说话人后使用其凭据上传。设备配对提供采音和播放通路，说话人身份来自本地匹配和当前房间来源绑定。输入需先称呼 Kairos 再说查询句式，例如「凯罗斯，帮我查一下关于台灯的记忆」。

扬声器播报须为该成员配置同一房间设备的 `esp32` 终端。该成员还需为自己签发独立的 `deliver` 授权，`granteeRef` 为 `kairos`，用途与房间来源一致，限制为 `{"channels":["esp32"],"routeIds":["终端 ID"],"sourceKeys":["房间来源键"],"roomRecall":true}`。播报只使用查询者获准读取且证据主体全部为本人的记忆，最多播报两条。请求从原采音时间起最多有效 90 秒，后台投递前重新检查读取授权、播报授权、说话人凭据与终端版本。

房间查询由独立路径处理，共享 Router 不接收其转写或回复。DSH 发件队列保存请求引用，网关只在仍配对同一设备且设备自主模式开启时走本机 Windows 语音合成。设备返回 `played` 后才记为送达。普通 ESP32 对话保留既有入口。

共享 ESP32 可要求确认收件人独处后再播报 V2 主动提醒和房间记忆查询。先登记一个 `connector` 来源，使用 `devicePersonId` 绑定收件人，用 `audienceDeviceId` 绑定实际板 ID。为同一成员和用途授予该来源的 `remember`，`kinds` 填 `room-audience`。用 `source-credential-issue` 为该来源登记 `evidence: [{"key":"room.recipient_alone","values":[true,false]}]`。在 `terminal-bind` 中将 `audienceEndpointId` 设为该连接器的端点。更新该设置会增加终端绑定版本，之前引用旧版本的待发动作会失效。

状态来源向 `POST /kairos/api/memory-v2/room-audience` 提交 `observedAt` 和 `recipientAlone`，使用该连接器的 `x-kairos-source-token`。状态使用 `true`、`false` 或 `null`，采集时间为带偏移的 ISO 时间。每个来源只保留最新状态，同一时刻报告冲突时保持未知。发送前复核房间、收件人、用途、来源凭据和记忆授权。首批音频生成后，网关通过固定回环端点核对独处状态和提醒资格或查询结果，再向板端发送播放指令。播放开始后约每 500 毫秒复核一次，直到收到板端 `play.done`。授权撤回、独处状态过期或复核超时时，网关向板端发送 `cancel` 并持久记录播放中断。确认独处的最长有效期为 15 秒。

在场来源可以把受信任房间快照通过 stdin 传给 `node scripts/room-presence-source.mjs --config <path>`。配置文件包含 `baseUrl`、`tokenEnv`、`roomId` 和 `recipientId`。每行输入包含房间 ID、原始 `observedAt`、名单是否完整的 `complete` 和 `occupants`。名单使用已登记的成员 ID，`null` 表示身份未知。连接器在本机判定独处，只上报来源时间和三值状态。原始名单留在本机。现场仍需独立来源提供时间和完整名单。

使用 Home Assistant 时，可以让具备完整名单的在场来源把上述四个字段写入一项实体的 `attributes.kairos_roster`，例如使用 MQTT Sensor 的 JSON 属性。Kairos 的适配器以只读方式读取指定实体。`observedAt` 由名单来源写入，同一份名单被反复读取时不续期。新鲜但不完整的名单会生成未知状态。实体不可用、字段无效或名单过期时，系统等待已有状态自然过期。适配器为获准接收的各成员分别提交原始报告时间与独处状态。 [Home Assistant REST](https://contributors.home-assistant.io/core/internals/rest-api/#get-apistatesentity_id) · [MQTT Sensor JSON 属性](https://www.home-assistant.io/integrations/sensor.mqtt/#json-attributes-topic-configuration)

在独立开发实例中登记相应的在场连接器和来源令牌，然后为适配器写入配置。例如下面的 Home Assistant 实例通过本机端口提供测试实体。

~~~json
{
  "homeAssistantUrl": "http://127.0.0.1:8123",
  "homeAssistantTokenEnv": "KAIROS_HOME_ASSISTANT_TOKEN",
  "entityId": "sensor.study_room_presence",
  "baseUrl": "http://127.0.0.1:3183",
  "roomId": "study-room",
  "recipients": [{ "recipientId": "child", "tokenEnv": "KAIROS_ROOM_CHILD_AUDIENCE_TOKEN" }],
  "pollIntervalMs": 2000
}
~~~

使用 `node scripts/home-assistant-room-presence-source.mjs --config .tmp-dsh/home-assistant-room.json --once` 查看单次结果，去掉 `--once` 后持续读取。共享摄像头取帧前后会核对在场状态。及时到达的同源独处报告延续覆盖区间。人员变化、状态未知、超出有效期或来源重新绑定会结束原区间。

`node scripts/memory-v2-fused-media-smoke.mjs tests/fixtures/fused-media/fixture-room-stream.json --shared-camera --home-assistant-audience` 用 Home Assistant 本地接口替身、实际 DSH 和本地模型验证此链路。状态未知、其他人在场或名单过期时不取帧。在场状态取帧途中改变时不保留视觉证据。独处状态连续刷新时，已经采到的帧仍然有效。

再加 `--restart-after-agreement` 会在原始房间约定和说话人证据入库后停掉 DSH 和网关，并用同一独立资料目录启动。回放沿用原约定和证据 ID，在新活动中收到全部当前证据后只提醒一次。恢复的取帧和连接器任务还会核对当前活动及结束时间。遇到已结束的活动或被替换的活动，待处理任务退出，模型调用已经发出时也会在写入前复核。

也可在共享摄像头回放加入 `--board-reconnect`。旧连接先上传帧，随后在采集确认完成前断开。新连接补发旧请求的数据时，Kairos 只采用新请求的完整证据。回放使用实际 DSH、网关和本地模型，板端为模拟设备。

`node scripts/memory-v2-esp32-recall-smoke.mjs --shared-audience` 使用合成在场状态、实际 DSH 和模拟板验证放行、静默和播放中断。模拟板延迟确认播放完成，在最后一帧发送后经在场连接器上报来访者，验证收到停止命令和 DSH 非送达回执。添加 `--whisper` 使用本机 Whisper 转写合成语音。

`node scripts/memory-v2-esp32-recall-smoke.mjs --whisper --current-recall --shared-audience` 在问题入队后更正记忆，再用本地 Whisper 复听实际语音合成输出。它核对播报采用新值，且根据成员权限排除他人信息。

~~~powershell
node scripts/memory-v2-esp32-recall-smoke.mjs
node scripts/memory-v2-esp32-recall-smoke.mjs --whisper
~~~

回放使用实际 DSH 发件队列、TLS 网关、本地 CAM++ 和模拟板。默认使用固定 ASR 结果。带 `--whisper` 的回放使用已验证的合成普通话样本和本地 Whisper。实体设备、现场说话人和房间内的可听播放仍按实地验收。

### 终端投递

- 飞书使用开发 profile 的 `memoryV2FeishuBridgeUrl` 和 `KAIROS_MEMORY_V2_FEISHU_TOKEN`。桥可读取该 profile 的工作目录以发送附件。飞书回执包含文字及全部附件的消息 ID 时，Kairos 标记送达。
- ESP32 使用开发 profile 的 `memoryV2Esp32BridgeUrl` 和 `KAIROS_MEMORY_V2_ESP32_TOKEN`。绑定使用网关报告的实际板端 ID。设备返回完整播放回执时，Kairos 标记送达。
- `terminal-bind` 将收件人、渠道和终端登记于同一作用域。外部投递授权的 `routeIds` 必须含返回的绑定 ID。已排队动作固定了绑定版本。换绑、撤回原路由或撤权会在发送前重新校验。桥接结果不确定时，Kairos 动作保留 `unknown`，Outbox 终止该次尝试。

使用带凭据的 ESP32 网关时，设备在开始播报前及播报期间会再次核对作用域、成员和终端绑定。共享终端同时核对当前在场状态。使用 `node scripts/memory-v2-fused-media-smoke.mjs tests/fixtures/fused-media/fixture-room-stream.json --shared-camera --home-assistant-audience --terminal-rebind` 复验旧终端在线时的换绑，原待发提醒撤回，新确认的约定由当前终端完成一次播报。

`node scripts/memory-v2-native-smoke.mjs --terminals` 在临时开发实例中启动飞书与 ESP32 桥接替身，同时读取 Kairos 和 DSH 的投递状态。测试覆盖正常确认、回执不全以及不重复发送。

### 查看和更正提醒依据

在登录后的 DSH 左栏打开 Kairos，再进入「记忆 V2」。可切换家庭、个人或工作分区，查看成员、最新记忆和最近提醒。展开「查看依据」后，可沿证据条目提交撤回或更正。原有入口在「记忆与议程」。

记忆 V2 面板使用 DSH 所有者会话，提供该实例内多个作用域的管理视图。浏览器提交更正时，服务端为更正内容创建新的证据标识并关联旧标识。面板显示结构化摘要和证据元数据。专用控制凭据继续供开发和自动化调用。

更正时可选择「更正后的归属成员」。成员选项来自当前分区。Kairos 将选定成员写入一条人工确认记录，撤回原证据，并在「成员归属更正」显示成员、原证据编号和更正时间。人工归属记录本身不满足摄像头、说话人或设备触发条件，后续提醒仍须引用来源合格的当前证据。

`action-explain` 接受 `scopeId` 与动作 `id`，返回投递状态、批准时的决策以及最相关的证据引用。新动作记录批准决策的序号。解释只提供证据元数据，撤回条目只显示 ID 和因果关系。

`evidence-withdraw` 接受 `scopeId` 和 `evidenceId`，清理 V2 记忆中的该证据、派生记录和缓存，取消依赖它的待发动作并尝试撤下已经排进 DSH 的通知。已经进入终端发送的动作保留真实结果或不确定状态。已送达记录可继续作为投递审计。

成员归属有误时用 `evidence-correct`，同时提交带新证据 ID 的 `replacement`。旧来源保留撤回标识，重放同一原始事件不会恢复内容。更正记录可以用 `claim` 或有授权的 `project` 继续形成新版记忆。SQLite 之外的媒体、备份和终端收件记录由各自存储处理。

`node scripts/memory-v2-native-smoke.mjs --correction` 验证实际 DSH 待发队列的撤回、来源重放、更正版本、作用域隔离及无正文的解释。

撤回结构化设备观测后，Kairos 删除内容和观测值，保留所属活动、字段及时间顺序。新样本到达前，较早或同时到达的值无法重新取得触发或记忆查询资格。

`node scripts/memory-v2-fused-media-smoke.mjs tests/fixtures/fused-media/fixture-room-stream.json --shared-camera --home-assistant-audience --withdraw-camera-proof` 在共享设备回放里撤回实际取帧证据。台前视觉依据被撤回后，当前待发提醒取消。下一次已授权活动用新画面和数字状态完成一次投递。

`node scripts/memory-v2-rollback-smoke.mjs --legacy-device-correction` 核对旧版设备提醒跨模式切换的版本。回退前已改期或取消的过期回执在网关出站前丢弃，当前版本仍可播放。

`node scripts/memory-v2-rollback-smoke.mjs --legacy-feishu-correction` 对普通飞书群提醒做同样的回退验证。Outbox 保留旧投递记录供核对，桥只收到当前版本。

在「未来提醒与约定」中展开「触发条件与来源」，可在第一次投递前检查行为涉及的成员、触发条件、例外和证据元数据。触发条件需全部满足，每组例外中的条件同时满足时该组生效。「待确认约定」列出当前作用域内仍留在证据投影的候选。新投影会记录最先阻止激活的原因，例如对话来源、成员归属、有效时段、投递授权或条件绑定。历史投影缺少原因时显示「尚未激活」。此处供检查，约定仍经现有证据投影和授权流程启用。

已排队的活动提醒在提交给终端前重新按当前时间核对该活动的证据。新报告替代旧报告后，即使只等到新报告自然过期而没有额外事件，仍会取消已失去依据的待发提醒。受保护的房间播报在播放期间也按同一判断复核。

可按条目暂停、恢复或取消已登记的提醒。暂停和取消会尝试撤下已经排队但尚未开始向终端发送的通知。恢复后系统根据后续证据或时间重新评估，已经处理过的投递继续按原动作 ID 去重。取消是终态。两人同时修改时，面板会提示刷新后再操作。「后台工作」显示当前分区的工单状态和报告版本。

`node scripts/memory-v2-native-smoke.mjs --member-panel` 验证真实 DSH 登录会话、作用域查询、同源写入、更正与撤回、提醒状态切换、队列撤回和工单摘要，同时回归旧面板入口。

### 使用已审阅记录回放家庭场景

在开发 worktree 运行以下命令。模板包含房间对话转写、已归属的观察描述、来源、参与人、活动窗口和原始时间。为家庭试用准备清单时，请使用已确认可用于此测试的片段，并预先核对说话人、受话人和参与人。

~~~powershell
node scripts/memory-v2-recorded-bundle.mjs --print-template
node scripts/memory-v2-recorded-bundle.mjs --bundle 'C:/path/to/replay.json'
node --experimental-transform-types scripts/memory-v2-recorded-bundle.mjs --bundle 'C:/path/to/replay.json' --endpoint $env:KAIROS_DEV_MODEL_URL --model $env:KAIROS_DEV_MODEL_NAME
~~~

第二条命令只校验清单。第三条在临时内存数据库中运行 V2 语义提取和决策，若端点需要鉴权，由当前 PowerShell 进程提供 `KAIROS_REPLAY_API_KEY`。回放结果记录证据 ID、决策原因和计划发送的收件人，执行到动作排队为止。原始媒体的转写、视觉描述和身份归因需在回放前完成。无参数运行第三条命令中的脚本入口，可用内置合成样本验证回放链路。

原始媒体可用 `scripts/memory-v2-media-bundle.mjs` 回放。沿用上面的清单，将 `dialogue` 条目的 `text` 替换成 `audioPath`，并填写 `capturedFrom` 和 `capturedTo`。说话人、受话人仍填人工核对后的 `speakerId`、`addresseeId`。将视觉观察的 `text` 替换成 `frames`，例如 `[{"path":"clips/desk.jpg","capturedAt":"2026-12-01T15:04:00+08:00"}]`。多帧按时间顺序填写，并设置能覆盖全部帧的采集区间。连接器观察仍填写 `text`。清单内的媒体路径相对于清单目录，音频用 WAV，图片用 JPEG 或 PNG，全部媒体合计上限为 64 MiB。

~~~powershell
$kairosReplayBundle = 'C:/path/to/media-replay.json'
node scripts/memory-v2-media-bundle.mjs --bundle $kairosReplayBundle
node --experimental-transform-types scripts/memory-v2-media-bundle.mjs --bundle $kairosReplayBundle `
  --asr-url $env:KAIROS_DEV_ASR_URL --asr-model $env:KAIROS_DEV_ASR_NAME `
  --vlm-url $env:KAIROS_DEV_VLM_URL --vlm-model $env:KAIROS_DEV_VLM_NAME `
  --endpoint $env:KAIROS_DEV_MODEL_URL --model $env:KAIROS_DEV_MODEL_NAME
~~~

第一条 `node` 命令校验清单、路径、文件头和大小。第二条把音频和图像分别送到明确配置的 ASR 与 VLM，随后把得到的转写和描述送到语义提取端点。只有音频或只有图像的清单可省略另一组感知端点。需要鉴权时分别提供 `KAIROS_REPLAY_ASR_API_KEY`、`KAIROS_REPLAY_VLM_API_KEY`、`KAIROS_REPLAY_API_KEY`。输出只有证据、决策和动作元数据，原始媒体的暂存副本随回放结束清理，动作留在内存队列中。

## 当前验收

- 对照旧版 `pnpm check`，再看 `tests/memory-v2-*.spec.ts` 中按证据、时间和角色构造的用例。
- V2 可以保存阅读范围内的证据、主张和授权。伴学和与其无关的个人提醒共享提取与判定接口。模型提取在测试中采用可复现响应。
- DSH Outbox 集成用受控 Channel 校验动作 ID、内容、当前判断与授权。开发环境可以用 `actions` 查询本地投递状态。
- `import-legacy` 可以将独立实例的 Event、Fact、Observation 写入指定的 V2 scope。历史动作状态用于追溯。
- 飞书收件箱和 ESP32 转写通过独立 DSH 实例复验。家庭约定跨活动生效、相机与数字状态合用、成员识别例外和撤权均有回归用例。
- 单段合成普通话 WAV 已通过本机 Whisper base 及 Kairos ASR HTTP 适配器进入媒体回放。说话人和受话人来自人工填写的清单，视觉和语义采用受控响应。此样本在书桌信号单独到达时保持观察，手机信号补齐后排队一次提醒。
- 借来笔记本的收纳回放补上了伴学以外的家庭旁听场景。它通过相同的成员归属、证据核对和投递流程，独立核对借用状态和当前动作。
- 旧版基线与 V2 影子模式用同一份合成旧状态回放，得到相同的六条真实 DSH Outbox 回执，覆盖硬时点双渠道、忙碌后补发、感知后选渠道、私聊报告和到期后复用既有工作区附件。复用路径无须新建 Worker，重启后仍只送达一次。取消项保持取消，重复导入无新增版本。
- `node scripts/memory-v2-rollback-smoke.mjs --legacy-availability` 在独立 DSH 中检查忙碌期间的硬截止和弹性提醒。硬截止按时送达，弹性提醒保留原 `dueAt` 与延期时点，回退后仍处于等待。取消忙碌后，原提醒 ID 向本机私聊替身补发一次。
- `node scripts/memory-v2-rollback-smoke.mjs --legacy-reminder-lost-ack` 验证私聊替身已接收但 DSH 尚未记入回执时的中断。切回旧模式后，DSH 用同一个消息 ID 重试，替身按 ID 只接受一次并返回回执。再次进入 active 后，同一条提醒被核对为已送达。
- `node scripts/memory-v2-rollback-smoke.mjs --legacy-event-delete` 经旧工作台的实际删除入口验证事件删除。旧提醒回执撤回，重新进入 active 后两个分区的导入证据都同步撤回，相邻事件保留并正常发送。
- 在途旧工单的只读接入已覆盖 DSH 重启与保留同一份库回退到旧模式。生产发件权切换、真机与真实模型的联合归因以及实体终端送达仍待现场验收。
