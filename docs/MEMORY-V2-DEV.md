# Kairos 记忆重构开发环境

开发入口为 `scripts/kairos-dev.ps1`。脚本用本 worktree 的 `.tmp-dsh` 存放 DSH home、`kairos-dev` profile、插件数据、工作目录和日志，默认绑定 `127.0.0.1:3183`。启动前检查监听冲突，停止时校验独立实例的 PID 和启动时间。

~~~powershell
pnpm install --frozen-lockfile
$env:KAIROS_DSH_SOURCE_DIR = 'E:/dsh-superagent-prototype/src'
pnpm check
pwsh -File scripts/kairos-dev.ps1 -Action Start
pwsh -File scripts/kairos-dev.ps1 -Action Status
pwsh -File scripts/kairos-dev.ps1 -Action Stop
~~~

`KAIROS_DSH_SOURCE_DIR` 用于在任意 worktree 找到现有的上游源码测试依赖。相邻检出的上游仓库可继续使用默认路径。`kairos-dev.ps1` 的 `DshInstallDir`、`SuperagentDir` 和 `Port` 参数可覆盖本机默认路径。

现有 DSH 安装的启动检查要求 GitHub 仓库身份。脚本为开发 profile 在 `.tmp-dsh/superagent-bundle` 生成可离线运行的上游构建副本。该副本使用原 Engine 和 Outbox，使用离线部署身份，禁用 GitHub、飞书和设备桥。开发实例的投递目标是 `.tmp-dsh/data/memory-v2/deliveries` 中按动作 ID 幂等写入的文件。

开发控制 API 为 `/kairos/api/memory-v2`。持有 `.tmp-dsh/run/memory-v2-control.token` 中的本地 token 才能通过 `x-kairos-control-token` 发送管理命令。`project` 需要为此 profile 配置语义提取模型。开发 API 用于可信测试来源和回放。正式连接器会从已验证账号、设备和来源配置得到作用域及归属。

## 接入原生信号

1. 用 `scope` 和 `person` 建立分区与成员，再用 `grant` 授权来源和使用目的。
2. 用 `native-bind` 将飞书会话或指定设备映射到分区。飞书发送者用稳定的 open ID 绑定到成员。Duet 和 ESP32 原生信号带设备标识。只有经人工确认的个人设备才配置固定成员，房间活动可用 `native-activity` 登记已确认的参与者与有效区间。
3. 以相同的 `episodeId` 登记参与同一活动的多个来源。数字测试信号可通过 `connector-event` 进入相同的队列。来自同一个采集源的衍生信号共用 `sourceKey`。
4. 启用了旁听提醒的成员关系可配置 `ambientReminders`。持续性约定另配置 `futureEpisodeWindowMs`，有效期从原始证据发生时间起算。没有已确认说话者或受话者的语音可留作后续判断；确认的成员、来源和权限满足时，系统才激活长期约定。

`native-room-utterance` 接受已登记说话者、受话者和原始采集时间。当前控制接口由开发 token 鉴权，接入实际家庭时需要可信提供方给出这些身份。`native-activity-group` 将相机和独立的数字信号绑定到同一人和时间窗。

飞书的独立 V2 游标允许收件箱在旧 Router 无法响应时继续接收有稳定来源标识的记录。已写入脚本的先行验证可由 `node scripts/memory-v2-native-smoke.mjs --voice` 重跑。该命令会在独立的临时 profile 中启动本地模型替身，送入飞书文件与 ESP32 合成转写，检查真实 DSH Outbox 和本地投递结果。

### 使用专用模型复验

在运行脚本的 PowerShell 进程中设置 `KAIROS_DEV_MODEL_URL` 和 `KAIROS_DEV_MODEL_NAME`。模型端点需支持 OpenAI 兼容的 Chat Completions 及 JSON 对象输出，地址可写完整 URL 或以 `/v1` 结尾的基址。使用 HTTPS 地址，或本机 HTTP 回环地址。端点需要鉴权时，通过现有的开发凭据管理方式为该进程提供 `KAIROS_DEV_MODEL_API_KEY`。

~~~powershell
node scripts/memory-v2-native-smoke.mjs --real-model --voice
~~~

该模式在 `127.0.0.1:3184` 启动临时 profile，通过专用端点提取合成飞书消息和合成转写，并验证原消息追加一分钟的绝对到期时间、群聊静默、转写归因和唯一的本地投递。语音输入经受控 ESP32 HTTP 入口提交转写。运行产物在 `.tmp-dsh/native-smoke-*`，脚本结束时停止临时实例。配置专用模型后，也可以用 `pwsh -File scripts/kairos-dev.ps1 -Action Start -RealModel` 启动常规开发 profile。

`work-request` 记录具备作用域许可的 DSH 工单请求。`work-status` 查阅已接收的 Trigger、匹配的 Ticket 和报告版本，或登记 Worker 工作目录中的唯一成果。`work-deliver` 需要同一个人的报告投递授权，其中 `actions` 包含 `report_result`，`workIds` 包含工单 ID，`channels` 包含 `local-file`。投递文件带报告版本及附件摘要。工单的原生回执进入内部通道。已受理后的宿主撤回和外部终端交付仍须接入。

`legacy-enroll-reminder` 可将已有的单收件人、本人私聊直发提醒交给 V2，沿用原消息 ID。已有或状态不明的回执进入对账，`legacy-reminder-status` 查看归属、决定和投递状态。接管依赖 DSH 实际提供 Outbox 状态读取。

## 当前验收

- 对照旧版 `pnpm check`，再看 `tests/memory-v2-*.spec.ts` 中按证据、时间和角色构造的用例。
- V2 可以保存阅读范围内的证据、主张和授权。伴学和与其无关的个人提醒共享提取与判定接口。模型提取在测试中采用可复现响应。
- DSH Outbox 集成用受控 Channel 校验动作 ID、内容、当前判断与授权。开发环境可以用 `actions` 查询本地投递状态。
- `import-legacy` 可以将独立实例的 Event、Fact、Observation 写入指定的 V2 scope。历史动作状态用于追溯。
- 飞书收件箱和 ESP32 转写通过独立 DSH 实例复验。家庭约定跨活动生效、相机与数字状态合用、成员识别例外和撤权均有回归用例。
- 接下来验证用真机和真实模型的多模态归因、在途工单迁移与报告交付、正式投递通道和整套场景对照回放。
