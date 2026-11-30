# Kairos 记忆归档与回滚

这份文档说明如何给 Kairos 做一份可校验、可回滚的完整运行快照。归档是
**停机一致性快照**，不是热备份；不要直接复制运行中的 SQLite。

## 快照包含什么

`E:\Kairos\archive\kairos-<时间>-<标签>\`：

| 目录 | 内容 |
|---|---|
| `data/` | `state.json`、Event/Fact/Unit/Observation/Report、work、voice、observations、perceptions、tts、inbox/outbox、logs、run |
| `host/` | `E:\dsh-kairos-state`：宿主 `orchestrator.sqlite`、WAL、worker-bin、work、logs 等 |
| `config/` | 仓库默认提示词、工具说明、memory rules |
| `sessions/` | `C:\Users\deyif\.dsh\sessions` 下名称含 `kairos` 的 session 目录 |
| `manifest.json` | 每个文件的相对路径、大小、SHA256；事实数、git HEAD、创建时间 |

最小的可运行恢复单元是 `data/` + `host/` + `config/`。`sessions/` 是为了保留
Router/Worker 的对话证据，默认不自动恢复，避免覆盖当前 DSH 正在使用的 session。

## 命令

```powershell
# 归档；label 只允许字母、数字、点、下划线、短横线
E:\dsh-kairos\scripts\kairos.cmd archive before-clean-test

# 校验 manifest 中每个文件的 size + SHA256
E:\dsh-kairos\scripts\kairos.cmd verify-archive E:\Kairos\archive\kairos-20261130-131244-before-clean-test

# 回滚（会先停服务）
E:\dsh-kairos\scripts\kairos.cmd restore E:\Kairos\archive\kairos-20261130-131244-before-clean-test
```

也可以直接运行 `scripts\kairos-archive.ps1 -Action archive|verify|restore`。

## 归档行为

1. 运行 `kairos.ps1 stop`，等待 3083 和 8788 关闭。
2. 将 `data/`、宿主 `stateDir/`、`config/`、匹配的 sessions 复制到
   `<snapshot>.partial`。
3. 生成 `manifest.json`，先在 partial 上做完整校验，再原子改名为最终目录。
4. `finally` 中重启 Kairos，即使归档失败也会尝试恢复服务。

## 回滚行为

1. 先 `Verify-Manifest`，任何文件缺失/大小/SHA256 不匹配都会拒绝执行。
2. 停止 Kairos。
3. 将当前 `data/`、宿主 `stateDir/`、`config/` 移到
   `E:\Kairos\archive\pre-restore-<时间>\`。
4. 从快照复制 `data/`、`host/`、`config/` 回来，重启服务。
5. 如果中途失败，删除半恢复目录，把隔离目录移回，再尝试重启，然后报错。

`pre-restore-*` 是回滚后的“当前数据”备份，确认恢复无误后再手动清理。

## 已验证快照

`E:\Kairos\archive\kairos-20261130-131600-verified-20261130`：

- 1616 个文件
- 27 条 Fact key
- git `7e982a686ddcf9022782f33fee6451d083ff3c7a`
- `verify-archive` 通过
- 已实际执行一次 `restore`：服务重新 ready，事实数仍为 27；恢复前的当前
  数据被隔离在 `E:\Kairos\archive\pre-restore-20261130-131701`

## 风险与边界

- 快照含个人报告、录音、聊天和 session 文本，属于敏感数据；不要提交 Git，
  不要发给无关人员。
- 归档时必须停服务；运行中直接复制 `orchestrator.sqlite` 可能得到不一致副本。
- sessions 只归档、默认不恢复；需要时手动复制到 DSH sessions 目录。
- `restore` 已在本机用上述快照实际执行一次；手工回滚仍建议先确认
  `pre-restore-*` 备份存在，再在低风险窗口操作。
- Windows 路径含中文时，manifest 读写必须使用 UTF-8；`kairos-archive.ps1`
  已按 UTF-8 读写 manifest 和 state.json。
