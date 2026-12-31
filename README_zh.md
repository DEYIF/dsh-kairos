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

Kairos 是 DeepSeek Harness（DSH）的插件。ESP32-S3 把音视频传到电脑，Qwen Omni 负责现场问答，后台同时跟踪活动、检查约定、调度提醒。复杂任务交给 DSH Worker。家长可以在 Kairos App 回看记录、发起任务或管理主动服务。

## 克隆后先跑一次

使用 Git、Node.js 24 和 pnpm。项目也支持 Node 22.19 以上的 22.x 版本。下面的验证无需设备、模型密钥或相邻仓库。

```powershell
git clone https://github.com/DEYIF/dsh-kairos.git
cd dsh-kairos
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm test:smoke
```

预期生成 `lib/index.js`，并通过离线测试。它们覆盖设备回执、主动陪伴、授权、记忆关联、工作台与安装脚本。浏览器和 Windows 专项用例在缺少相应环境时跳过。

## 启动 DSH、工作台和 App

在 Windows 上安装 DeepSeek Harness 桌面版，打开自己的 PowerShell，在项目根目录运行以下命令。首次初始化会下载、修补并构建相邻的 [Superagent](https://github.com/deepseek-ai/dsh-superagent-prototype)。已有同名开发目录时，先按 [Windows 指南](docs/guide/windows_zh.md) 指定专用目录。

```powershell
.\scripts\kairos.cmd init
.\scripts\kairos.cmd doctor -HostReady
.\scripts\home.ps1 setup -Days 1
.\scripts\kairos.cmd host
.\scripts\home.ps1 start
```

- [DSH 控制台](http://127.0.0.1:3193/) 的侧栏有 Kairos。首次访问如需登录，使用本机 Host 日志里的私有链接。
- [实时工作台](http://127.0.0.1:3194/) 展示活动、设备与交付状态。没有板卡时显示等待连接。
- 打开 [Kairos App](http://127.0.0.1:3195/)，发送 `记住：备用钥匙在蓝盒子里 #排练室`，到 [全局记忆](http://127.0.0.1:3194/memory) 查找“排练室”。再发送 `忘记：备用钥匙在蓝盒子里 #排练室` 核对删除效果。这个例子不调用模型。
- 在 DSH 配好模型后，再问“排练室的备用钥匙在哪儿”。Router 可按需检索笔记，沿标签查找其他笔记和近期可见记录。自然语言回答取决于模型工具调用。

上述命令开启 1 天的 Home 历史记录。无需 App 时可跳过两条 `home.ps1` 命令。用 `.\scripts\home.ps1 stop` 和 `.\scripts\kairos.cmd stop` 停止服务。接入 WebRTC、手机、飞书或可选记忆服务前，请看 [Windows 指南](docs/guide/windows_zh.md)。

## 代码从哪里读

| 任务 | 入口 |
| --- | --- |
| 理解单个 Agent 如何同时处理对话和任务 | [架构演示](http://127.0.0.1:3194/architecture) · [Host 注册](src/index.ts) · [调度循环](src/duplex-runtime.ts) |
| 音视频、打断、逐字朗读 | [设备网关](scripts/esp32-device-gateway.mjs) · [会话](scripts/duplex-session.mjs) · [ESP-IDF 工程](firmware/lckfb-szpi-idf-minimal) |
| 主动服务、伴学和任务交付 | [活动状态](src/run-control.ts) · [视觉](src/run-vision.ts) · [伴学](src/study) · [DSH 桥接](src/harness-bridge.ts) |
| 家庭应用与记忆 | [App](config/home) · [本地服务](scripts/home/server.mjs) · [Router](src/household.ts) · [记忆](src/global-memory.ts) |
| 修改提示词、运行完整测试 | [提示词指南](config/PROMPTS.md) · [开发者约定](AGENTS.md) |

长期笔记只属于当前绑定。配对 App 的私有 Router 在读到长期记忆后只能回复 App。现场语音、群聊、自动复盘和 Worker 无权直接查询这些笔记。旧 Memo-RSI 图谱仅在本机展示，重新绑定不会继承旧记录。普通活动和对话仍按各自期限清理。

Kairos 采用 [MIT 许可](LICENSE)。可选 [Memo-RSI 服务](services/memo-rsi-service/README.md) 使用单独授权的 [Memo-Pro-Agent](https://github.com/facebookresearch/Memo-Pro-Agent)（CC BY-NC 4.0）。默认安装不下载它。
