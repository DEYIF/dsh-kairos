# 持续视觉感知切换、回退与验收

本手册用于主实例已有飞书群和 ESP32 配对的上线窗口。部署负责人保留操作记录，现场验收人员保留预登记和结果。所有时间记录使用带偏移的时间戳。

## 切换前核对

- 确认目标群和设备的采集授权、现场知情方式、操作者、时段和数据保留规则。验收记录放在获准的本地目录，报告中用现场别名代替群名和设备标识。
- 分别记录主实例和试验实例的 DSH profile、DSH 状态目录、Kairos 数据目录、插件实际加载路径和网关入口路径。两实例各自保留状态、队列和账本。检查配对设备当前只连一个网关。
- 记录候选和回退版本的 Git 提交及构建产物 SHA-256。在候选工作区执行 `pnpm check` 和 `node --check scripts/esp32-device-gateway.mjs`。
- 用停机一致性副本演练升级与回退。确认演练进程只使用隔离的 profile、数据和端口。对照主业务 Event、Unit、Fact、在途 Ticket、Outbox 及网关账本，核实两个群的同名会议可以各自查询、改期及取消。保留回退版本可读取候选版写入状态的证据。

在主实例工作区读取 Supervisor 的状态。使用配置指定的网关端口查询 `/health`，输出所需字段即可。

```powershell
$kairosStatus = .\scripts\kairos.cmd status-json | ConvertFrom-Json
$kairosStatus | Select-Object profile, supervisor, services | ConvertTo-Json -Depth 6
$gatewayHealth = Invoke-RestMethod -Uri ('http://127.0.0.1:{0}/health' -f $kairosStatus.services.esp32.port) -TimeoutSec 3
$gatewayHealth | Select-Object backend, connected, autonomous, camera, audio, opus, observationProtocol, observationIsolated, observationEpoch
Get-FileHash -Algorithm SHA256 -LiteralPath '.\lib\index.js', '.\scripts\esp32-device-gateway.mjs'
```

核对命令读取的配置属于当前 Supervisor。用服务 PID 核对实际进程及启动路径，用 DSH profile 的插件加载记录核对插件实际产物。候选网关须返回 `observationProtocol: 1` 及当前 `observationEpoch` 字符串。板端重连后核对配对设备、板端会话及自主模式。在演练中换入仍返回健康状态的旧网关，确认能力检查会拦住观察启用。Supervisor 状态为 `orphaned` 时，先确认各监听端口所属的进程再交接。

使用 `node scripts/observation-preflight.mjs --main-data-dir <Kairos 数据目录> --host-db <DSH orchestrator.sqlite> --gateway http://127.0.0.1:8790` 获取只读核对结果。用独立的 `--pilot-data-dir`、目标 `--group` 和窗口 `--from`、`--to` 追加交接窗口对账。需要在本机查看精确 ID 时添加 `--include-ids`，共享结果使用默认计数。

## 关闭观察入口接管

1. 记录交接时刻及目标群在窗口前的最后消息 ID，分别清点在途工作、已经完成的业务结果、待发 Outbox 和网关回执。试验实例关闭该群和设备的观察入口，停止接收新目标群事件并排空或终止在途工作。
2. 主实例保持观察入口关闭。由 Supervisor 启动匹配的插件和网关，核对其实际版本、协议能力和设备连接。用一次获准的目标群消息确认事件实际到达 Inbox。
3. 从目标群按原始消息 ID 补接窗口消息。用 `群 + 消息 ID` 核对持续感知之外的已完成效果，分别登记未处理、已处理和回执不明的消息。已完成的业务及刚起播但回执不明的语音保留原 ID 与结果。主实例对该群和板端成为唯一消费者后，再验证补接。
4. 在观察仍关闭时验证会议提醒、材料交付和普通全双工对话。保存实际 Outbox 回执与板端回执。试验约定、试验 profile、临时中继、设备凭据及现场媒体留在试验环境。

交接台账每行记录群别名、原始消息 ID、来源时刻、业务类型及 ID、处理实例、结果、Outbox ID、网关交付 ID 和回执。完结时核对窗口首尾、工作总数、待处理数和重复数。

## 隔离观察与回退

1. Host 可用时关闭新观察入口并撤销旧任务与待发提醒。按任务、轮次和交付 ID 清点抓拍、推断、TTS、Outbox 及网关播放账本。在观察关闭状态复验会议、材料和普通语音。
2. Host 无法启动且网关仍在线时，用候选版本已经演练的网关隔离入口阻断观察。若现场运行的网关缺少这个入口，停止对应实例的 Supervisor 和网关，用端口和设备显示核实设备断开。可在确认现场状态后断开设备连接作为物理隔离。板端自主模式 OFF 时仍能响应旧协议的 Host 抓拍和播放，需核对网关隔离结果。
3. 核对最近采集请求、在途模型上传、合成、待发和已开始播放的交付。已起播且回执丢失的交付标为不确定，核对账本后按原交付 ID 处置。现场确认隔离生效后，保留发布后的 Kairos 业务状态、DSH SQLite 及 Outbox、窗口消息与网关 `esp32-delivery/` 账本。
4. 用发布后状态启动已经过副本验证的回退版本。已有状态与回执随版本恢复，业务恢复前再验证双群隔离和交付去重。恢复连接或重新绑定后核对旧观察任务仍终止，旧提醒和实际交付均未重发。

演练记录包含 Host 无法启动的故障注入方式、网关及设备的前后状态、隔离入口、已起播未写回执、迟到回执、积压消息、回退版本和恢复结果。保留真正使用的副本和回执证据。[既有停机归档说明](MEMORY-ARCHIVE.md)

查询归档数据库前，把 SQLite 数据库及同目录的 WAL 复制到隔离的可写临时目录。归档和恢复保留并校验数据库及 WAL，SQLite 会重建共享内存索引。

Host 无法启动时，在活动网关所在机器的主实例工作区执行下列命令。确认返回 `observationIsolated: true` 并记录返回的 `observationEpoch`。隔离在网关重启后继续生效。重新开放前先对账并封锁旧任务及提醒，随后可用同一入口提交 `{"isolated":false}`。

```powershell
$kairosConfig = Get-Content -LiteralPath '.\scripts\kairos.config.json' -Raw | ConvertFrom-Json
$kairosStatus = .\scripts\kairos.cmd status-json | ConvertFrom-Json
$gatewayBase = 'http://127.0.0.1:{0}' -f $kairosStatus.services.esp32.port
$gatewayTokenFile = Join-Path $kairosConfig.dataDir 'device-gateway\device.token'
$isolationHeaders = @{ Authorization = 'Bearer ' + (Get-Content -LiteralPath $gatewayTokenFile -Raw).Trim() }
$isolationResult = Invoke-RestMethod -Method Post -Uri "$gatewayBase/observation/isolation" -Headers $isolationHeaders `
  -ContentType 'application/json' -Body '{"isolated":true}' -TimeoutSec 8
$isolationResult | Select-Object observationProtocol, observationIsolated, observationEpoch
```

自动采集原图位于 Kairos 数据目录下的 `observation-frames/`，普通 Sense 媒体仍在 `perceptions/`。单轮清理用已认证的 `POST /observation/capture/delete` 和返回的 `sessionId`。启动隔离时网关清理观察原图，停机归档跳过该目录并保留 `esp32-delivery/` 对账记录。

Host 按 Outbox ID 调用 `POST /observation/playback/revoke` 终止待发或在途的观察播报。网关通过板端回执区分已播完、已中断与不确定。同一交付 ID 重试时返回已有账本结果，迟到回执可按同一 ID 更新账本。

## 实机验收登记

主实例插件设置在接管阶段留空 `observationGroupId`、`observationDeviceId` 和 `observationEnabledAt`。进入验收时填入获准的目标群 ID、真实板端设备 ID 和计划的生效时刻。按现场权限填写 `observationAuthorizedSenders`、`observationAgreementMakers`、`observationArbitrators` 和 `observationAttributionEditors`。按已登记的数据范围设置 `observationAllowVlmImages` 和 `observationAllowVlmContext`，登记 `observationAllowDeviceVoiceStop` 及 `observationEvidenceAgeSeconds` 的实际值。

| 项目 | 开跑前填写 |
| --- | --- |
| 验收时间、执行人、记录人 | |
| 目标群、设备、绑定版本和生效时刻 | |
| Host、网关和固件版本、模型、提示词 SHA-256 | |
| 样本编号、各场景样本数与分母、负例集 | 首轮预登记建议为五组视觉各 10 例，固定负例集每类 10 例。前台语音与 Sense 各 20 对，分别比较开关观察 |
| 活动开始与可见结束条件、采样间隔 | 同一主体开始或真正结束须有可见证据。首轮从 5 秒采样间隔开始，现场登记每个活动的可见证据 |
| 停采延迟上限、提醒证据最大年龄 | 首轮建议从可见结束至最后采集最多 15 秒，提醒证据最多 15 秒 |
| 误启动、误停、漏判、错提醒上限 | 固定反例要求四类零事件。五组样本允许 1 次漏判，误启动、误停及错提醒均为零 |
| 同话轮应答及按需 Sense P95 上限 | 首轮建议各自相对关闭观察基线最多增加 1.5 秒。记录每组实际端到端 P95 |
| 告知方式、访问权限、保留和撤权清理配置 | 默认仅现场授权人员访问，同轮处理后清理原图，归档保留最低限度的事件和回执数据 |
| 验收期约定进入正式绑定的规则 | |

1. 使用开跑前冻结的集成版本和未用于调试的样本。分别演练继续活动、真正结束、短暂遮挡、他人入镜、主体离开后返回。按预登记的任务和样本分母记录误启动、误停、漏判、错提醒和停采延迟。观察开始一直无法确认的样本应静默结束。
2. 通过真实飞书和同一台板验证混合消息、长短期约定、授权冲突与人物归属纠正。交换后台观察与前台全双工、按需 Sense、既有提醒的顺序，覆盖停止、撤权、重连和重新绑定。用同配置、同一批前台请求与预定测量点，分别在观察关闭和开启时测量 P95。
3. 对固定反例集逐项记录越权抓拍、撤权后新增证据、撤权生效后新起播和连续行为重复播报，各计数均须为零。按已登记范围检查落盘、模型请求和备份清理。
4. 每项样本记录来源消息 ID 与时刻、设备会话、业务与任务及轮次 ID、绑定和约定版本、采集时刻、终止原因以及 Outbox 与板端回执。语音成功同时需要 `played` 与现场收听记录。只保留对账所需内容。
5. 全部门槛通过后记录正式绑定的生效时刻，应用已登记的验收期约定过渡规则。用新群聊验证授权范围内的自然发言可直接触发持续感知。
