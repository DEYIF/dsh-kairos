<div align="center">
  <img src="docs/guide/kairos.svg" width="100%" alt="Kairos">
  <p><strong>能边聊边陪你完成一件事的语音助手</strong></p>
  <p>简体中文 · <a href="README.md">English</a> · <a href="docs/guide/windows_zh.md">Windows 使用教程</a> · <a href="LICENSE">MIT</a></p>
</div>

> “我要排练十分钟。白板一旦移出画面，就提醒我。”
>
> “先暂停一下。这张图怎么讲更清楚？”
>
> “好，继续。结束时告诉我，一共播了几次提醒。”

你可以用这几句话试试 Kairos。它是一个 **DeepSeek Harness（DSH）插件**。桌上的 ESP32-S3 把声音和画面传给电脑上的网关，Qwen Omni 负责实时对话。Kairos 会记住活动约定、检查你指定的画面条件，还能把需要花时间的任务交给 DSH Worker，让你继续聊天。

## 先在电脑上体验活动逻辑

准备 Git、pnpm 和 Node.js（22.x 需 22.19 及以上，或直接使用 24 及以上版本）。安装依赖时需要联网。下面选取的测试使用本地 SQLite、模拟画面判断和可控时钟，无需开发板、模型密钥或 DSH。

```sh
git clone https://github.com/DEYIF/dsh-kairos.git
cd dsh-kairos
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm exec vitest run tests/episodes.spec.ts tests/run-companion.spec.ts tests/run-report.spec.ts
```

构建后会生成 `lib/index.js`。这三组测试能帮你理解日常使用中的几个细节。

- **白板一直在画面外，会反复提醒吗？** 同一段持续状态只记一次。连续两次确认恢复后，才会开始记录下一次事件。
- **镜头被挡住了怎么办？** 报告会把这段时间标为未知，避免把看不清的时间计入活动表现。
- **提醒送到了，就代表人听见了吗？** Kairos 区分消息送达、设备播完和播放中断。即使设备播完，也无法确认人是否听见。

## 连接设备和服务

```mermaid
flowchart LR
  board["ESP32-S3"] <-->|"USB · WSS · WebRTC"| gateway["电脑网关"]
  gateway <-->|"实时语音与图像"| omni["Qwen Omni Realtime"]
  gateway <-->|"请求与播报"| kairos["DSH 上的 Kairos"]
  kairos <-->|"任务与结果"| worker["DSH Router / Worker"]
  kairos <-->|"对话与历史记录"| home["Kairos Home"]
  kairos <-->|"群委托与私信报告"| feishu["飞书消息桥"]
```

| 想试的功能 | 需要准备什么 |
| --- | --- |
| 直接对话、打断回答、询问镜头前的物品 | 按 [Windows 使用教程](docs/guide/windows_zh.md) 准备 DSH、打好补丁的 SuperAgent、模型访问权限和适配的 ESP32-S3 开发板 |
| 跟进一场活动，查看提醒和时间线 | 视觉检查需要支持图片输入的 DSH 模型。启动后打开[本机工作台](http://127.0.0.1:3194/) |
| 边聊边查资料、处理文件 | 配好 DSH Router 和 Worker，并赋予任务需要的工具权限 |
| 用手机回顾今天的活动 | 在可信局域网内启用 [Kairos Home](docs/guide/windows_zh.md#home)，从电脑端配对 |
| 在飞书接收私人报告 | 按[飞书接入说明](docs/guide/windows_zh.md#飞书)准备机器人和收件人授权 |
| 自定义说话风格和鼓励方式 | 编辑[人设](config/KAIROS_PERSONA.md)，或查看[提示词编辑指南](config/PROMPTS.md) |

## 开启实时服务前

- 模型 API 密钥只通过**环境变量**提供。避免把密钥写入文件或命令历史。发送音频、画面或文字前，请先核对模型服务地址。
- 开启采集前请征得在场人员同意。Home 可以保留对话和图片，飞书消息桥可能接收机器人有权访问的所有群的消息。
- 凭据、录音、日志和个人设置请留在本机。公开截图或诊断信息前，先检查其中的私人内容。

## 参与开发

运行 `pnpm test:smoke` 可以离线检查活动逻辑、工作台资源和发布保护。[准备好上游源码](docs/guide/windows_zh.md)后，运行 `pnpm check` 完成构建、类型检查和全量 Vitest 测试。Vitest 优先使用 `DSH_SUPERAGENT_ROOT`，其次查找同级已安装依赖的 `dsh-superagent-prototype` 和 `dsh-superagent-rsi`。

每次克隆后运行一次 `pnpm hooks:install`，启用本机提交和推送前检查。提交前先运行 `pnpm privacy:check` 扫描暂存快照，再用 `git diff --cached` 人工核对改动。

推送检查会逐个扫描待发送的提交，包括已经删除的文件在早期提交中的内容。如果凭据已经公开，请先在服务商后台撤销并重新生成。提交公开反馈时，请勿附上私人日志或录音。

Kairos 采用 [MIT 许可证](LICENSE)。经典模式的可选记忆服务使用 [Memo-Pro-Agent](https://github.com/facebookresearch/Memo-Pro-Agent)，该依赖单独采用 **CC BY-NC 4.0** 许可。全双工教程会跳过此依赖。
