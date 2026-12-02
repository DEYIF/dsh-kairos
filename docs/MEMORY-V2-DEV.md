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

开发控制 API 为 `/kairos/api/memory-v2`。持有 `.tmp-dsh/run/memory-v2-control.token` 中的本地 token 才能通过 `x-kairos-control-token` 发送管理命令。`project` 另外需要此 profile 的 `memoryV2ModelUrl` 和 `memoryV2ModelName`，可从启动进程环境读取 `KAIROS_MEMORY_V2_MODEL_API_KEY`。开发 API 用于可信测试来源和回放。正式连接器会从已验证账号、设备和来源配置得到作用域及归属。

## 当前验收

- 对照旧版 `pnpm check`，再看 `tests/memory-v2-*.spec.ts` 中按证据、时间和角色构造的用例。
- V2 可以保存阅读范围内的证据、主张和授权。伴学和与其无关的个人提醒共享提取与判定接口。模型提取在测试中采用可复现响应。
- DSH Outbox 集成用受控 Channel 校验动作 ID、内容、当前判断与授权。开发环境可以用 `actions` 查询本地投递状态。
- `import-legacy` 可以将独立实例的 Event、Fact、Observation 写入指定的 V2 scope。历史动作状态用于追溯。
- 后续验证覆盖现有输入适配器、实际多模态归因、真实模型、报告与在途工单、正式投递通道，以及整套场景对照回放。
