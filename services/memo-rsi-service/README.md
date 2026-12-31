# Memo-RSI 独立服务

[主项目](../../README_zh.md) · [Windows 安装](../../docs/guide/windows_zh.md) · [Router 读取边界](../../src/memo-ledger.ts)

Memo-RSI 用 Python 管理来源、提取、撤销和策略。Kairos 用自己的 SQLite 保存用户明确写入的长期笔记。Router 在配对 App 的私有会话中按需检索笔记、已授权的近期记录和本服务的本地快照。默认安装不会安装或启动这个服务。即使服务离线，笔记、活动、全双工和 App 仍可工作。

## 安装与自检

下面在仓库根目录用 PowerShell 执行。需要 Python 3.11+。安装器会在本目录创建 `.venv`，并将 [Memo-Pro-Agent](https://github.com/facebookresearch/Memo-Pro-Agent) 固定到 `8563e58`。该项目采用 [CC BY-NC 4.0](https://github.com/facebookresearch/Memo-Pro-Agent/blob/8563e58d3106c8e0b3108bff64c04d00e1c8f095/LICENSE)，使用前请核对适用范围。

```powershell
.\scripts\setup.ps1 -WithMemoRsi -SkipBuild -SkipDshProfile -SkipSuperagent -NonInteractive
.\scripts\memo-rsi.ps1 -Check
.\services\memo-rsi-service\.venv\Scripts\python.exe -m pytest -q services\memo-rsi-service\tests
```

需要指定解释器时给 `setup.ps1` 传 `-Python`。本地模拟请使用独立数据目录。在单独终端启动，用 Ctrl+C 停止。模拟后关闭该终端，避免把测试设置带到正式环境。

```powershell
$env:MEMO_RSI_BACKEND = 'fake'
.\scripts\memo-rsi.ps1 -MemoDir (Join-Path $env:TEMP 'kairos-memo-demo')
```

用 `Invoke-RestMethod http://127.0.0.1:8795/health` 确认服务在线。服务绑定本机，不能直接对公网开放。生产使用前请核验模型配置、数据去向与授权。`MEMO_RSI_BACKEND=qwen` 使用兼容接口，`MEMO_RSI_LLM_BASE_URL`、`MEMO_RSI_LLM_MODEL`、`MEMO_RSI_GATE_MODEL`、`MEMO_RSI_EMBED_MODEL` 可覆盖默认设置。自定义接口使用单独的 `MEMO_RSI_API_KEY`。请通过环境提供凭据。

## 数据与权限

- 正式服务由 `.\scripts\memo-rsi.ps1` 前台运行。默认目录为私有配置中 `dataDir` 下的 `memo-rsi`，可用 `-MemoDir` 或 `MEMO_RSI_DATA_DIR` 为单独进程指定目录。Host 默认只读 `dataDir/memo-rsi/memory/ledger.json`。独立测试目录不会自动接入 Host。
- `POST /sources/upsert` 和 `POST /sources/revoke` 由有权写入来源的本机应用调用。Kairos 不会把所有原始对话持续复制给 Python 服务。没有独立写入方时，通过 App 的 `记住：正文 #标签` 或工作台写笔记即可。
- 只读适配器接受 `formationVersion=2`、当前 revision 且 `decision=write` 的摘要。`metadata.kairosEpoch` 必须等于当前有效绑定的整数代次。`occurredAt` 必须带时区，且介于绑定开始和读取时刻之间。语音要求观察权限和匹配的设备，飞书要求匹配主人、群和已绑定的应用及租户。每一条上下文引用按相同规则核验。撤销、循环、缺失和版本不匹配会使相关记录不可读。
- 在 [本机记忆页](http://127.0.0.1:3194/memory) 中，“本机 Memo-RSI 图谱”可查看历史索引。“Router 可读记忆”只列出本次绑定允许的记录。历史账本保留原样，不补写代次、不回填旧记忆。
- 选择“取消关联”会对当前绑定隐藏选中的版本、依赖它的摘要和相关的 App 回复。原账本保持不变。要从来源撤销请使用服务的撤销接口。每次读取都会核对账本内容，即使文件大小和修改时间相同，修订或撤销也会使旧引用失效。
- Router 将证据标为本轮的 `M1`、`M2` 等引用。可以沿共同标签或提及展开关联。读到长期记忆后只能回复私有 App。公共语音、飞书群、自动复盘和 Worker 没有直接查询入口。

## 提示词

服务从 [config/prompts](../../config/prompts) 读取 `memo-extract.md`、`memo-gate.md` 和 `rsi-curator.md`，分别用于记忆提取、介入判断和策略整理。每次调用重新读取。单独打包时可放在服务目录的 `prompts/`，或设置 `MEMO_RSI_PROMPTS_DIR`。覆盖目录中缺少的文件会回退到项目默认目录或服务目录。
