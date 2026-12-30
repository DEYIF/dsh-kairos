# 在 Windows 上运行 Kairos

[中文首页](../../README_zh.md) · [English](windows.md)

建议先完成首页的构建和三组离线测试，再按本教程连接真实服务。除特别说明外，所有命令都在仓库根目录的 PowerShell 中运行。第一次试用以 Wi-Fi 开发板为例，暂时不接入飞书和 Home。

## 1. 准备 DeepSeek Harness

安装 DeepSeek Harness（DSH）桌面版，确保可以在终端调用 `dsh`。插件声明的兼容版本为 `>=0.2.1-alpha.2 <0.3.0`。先确认 DSH 能正常对话。Worker 能以当前系统用户的权限执行命令，请根据允许它完成的任务选择运行账号和工作目录。

```powershell
.\scripts\kairos.cmd init -SkipPython
```

在向导中同意把两个插件链接到 `kairos` 配置。向导会构建 Kairos，准备[上游 SuperAgent](https://github.com/deepseek-ai/dsh-superagent-prototype)，应用 [Kairos 补丁](../../patches/dsh-superagent-rsi.patch)，并生成本机专用的 `scripts/kairos.config.json`。首次安装默认把上游源码放在同级目录 `dsh-superagent-prototype`。向导可能修改已有的上游工作区，请使用没有未提交改动的独立副本。这里跳过了可选的 Python 记忆服务。

检查生成的 JSON 中 `dshExe` 和 `dshCli` 路径是否正确。如果只使用全双工服务，将 `memoRsiEnabled` 设为 `false`。确认 `$HOME\.dsh\profiles\kairos\node_modules` 中已有两个本地插件链接。

首次初始化全双工服务前，把下列配置合并到**基础配置文件** `$HOME\.dsh\profiles\kairos\cordis.patch.yml`。保留已有的其他设置。将占位符替换为上述 JSON 中对应字段的绝对路径，路径分隔符使用正斜杠。请保留设置项前的四个空格，启动脚本会按这些行生成独立的 `kairos-duplex` 配置。

```yaml
- id: webserver
  config:
    host: 127.0.0.1
    port: 3083
- id: dsh-superagent
  config:
    stateDir: '<stateDir>'
    localMode: true
- id: dsh-kairos
  config:
    dataDir: '<dataDir>'
    configDir: '<configDir>'
    memoRsiUrl: ''
    ambientEnabled: false
    workspaceDir: ''
```

```powershell
.\scripts\duplex.ps1 setup
```

默认运行目录为仓库旁的 `../Kairos/duplex`。如需修改，请为每一条全双工和 Home 命令传入相同的 `-Root` 绝对路径，目录放在仓库外。如果看到 `Profile template mismatch`，检查上述字段和缩进。全双工配置只在首次初始化时生成，之后修改飞书收件人等设置时，需要同时更新全双工配置。关闭 GitHub 消息源后，打过补丁的 SuperAgent 通过 `localMode` 就能在没有 GitHub 账号的情况下运行。

## 2. 配置模型访问

从旧版升级时，请将原来写在 `.env` 中的设置转移到启动进程的环境变量，确认服务能读取后再移除旧文件。Kairos 不再读取项目内的 `.env`。

可以由凭据管理器向启动服务的终端注入环境变量。如果只想在当前窗口中试用一次，可在同一 PowerShell 窗口运行以下命令，再根据提示输入密钥。

```powershell
$env:KAIROS_VLM_API_KEY = [System.Net.NetworkCredential]::new('', (Read-Host 'Qwen API key' -AsSecureString)).Password
```

| 环境变量 | 用途 |
| --- | --- |
| `KAIROS_VLM_API_KEY` | 网关调用 Omni Realtime 和图像工具，账号需具备所选模型的访问权限 |
| `KAIROS_OMNI_URL` | 服务商提供的实时 WebSocket 地址。模型和音色由本机 JSON 的 `esp32OmniModel` 和 `esp32OmniVoice` 指定 |
| `KAIROS_VLM_URL`、`KAIROS_VLM_MODEL` | 网关图像工具使用的兼容 HTTP 服务地址和模型 |
| `DEEPSEEK_API_KEY` | 未使用已登录的 DSH 账号时，供 DSH 视觉服务鉴权 |
| `KAIROS_HARNESS_VISION_MODEL` | 持续检查画面时调用的 DSH 模型，需支持图片输入 |

先检查[网关默认值](../../scripts/qwen-omni-realtime.mjs)和[启动脚本默认值](../../scripts/duplex.ps1)。如与服务商或地域不符，请在连接前覆盖相关设置。不要将 API 密钥写入项目文件、配置、网址或固件。更改环境变量后，重启相应进程。

## 3. 连接开发板

[固件](../../firmware/lckfb-szpi-idf-minimal)适配 LCKFB SZPI ESP32-S3 开发板。准备 ESP-IDF 5.4.5，以及 OpenSSL 或 Git for Windows。首次使用无线连接时，将 `esp32GatewayHost` 设为开发板可以到达的局域网接口地址。证书中的主机名或地址要与开发板连接的地址一致。重复生成会替换之前的证书和私钥。

```powershell
$lan = Read-Host 'PC LAN IPv4 address'
.\scripts\esp32-cert-gen.ps1 -PublicHost $lan
```

在固件目录内，将 `main/kairos_secrets.h.example` 复制为 Git 忽略的 `main/kairos_secrets.h`，在本机填写 2.4 GHz 网络信息、生成的 WSS 地址、证书和设备令牌。请勿公开该头文件和编译出的固件镜像。在 ESP-IDF 终端进入固件目录，选择一种传输方式进行构建。

| 传输方式 | 构建命令 |
| --- | --- |
| Wi-Fi WebSocket | `idf.py -B build/wifi build` |
| 局域网 WebRTC | 先运行 `python -X utf8 rtc_components/kairos_rtc/prepare.py`，再运行 `idf.py -B build/rtc -D KAIROS_WEBRTC=ON build`。信令使用 WSS，设备与电脑通过 UDP 直连 |
| USB 串口 | `idf.py -B build/usb -D KAIROS_USB_SERIAL=ON build`。中继使用电脑上的网关证书和令牌，可跳过 Wi-Fi 头文件 |

烧录前先备份开发板，并对照全双工运行目录中的私有 `usb.json` 核对端口和序列号。此文件包含 `port`、`serial` 和 `device` 三个字段，默认设备名为 `lckfb-szpi`。只给核对过的绑定设备烧录对应固件。使用 USB 时，首次为 `127.0.0.1` 生成网关证书，在 Python 3.11 或以上环境安装 `pyserial`、`websockets>=15` 和 `esptool`，将 `KAIROS_USB_PYTHON` 指向这个环境的 Python 可执行文件。

## 4. 启动并确认运行状态

回到仓库根目录。首次使用时分开启动网关和主服务，这样无需配置飞书。

```powershell
.\scripts\duplex.ps1 gateway -Transport wifi
.\scripts\duplex.ps1 host
.\scripts\duplex.ps1 status
```

使用 WebRTC 时将 `wifi` 换成 `webrtc`。使用 USB 时换成 `usb`，并在启动网关后额外运行 `.\scripts\duplex.ps1 usb`。切换传输方式前先停止服务。

打开[工作台](http://127.0.0.1:3194/)，先检查 `connected`。征得在场人员同意后，短按开发板上的 BOOT 键开启设备，检查 `autonomous` 和 `omniReady` 是否就绪。先问一个简短问题，确认能听到回复。再试着说“开始排练两分钟，白板移出画面就提醒我”，观察工作台是否出现新活动。后台任务可在 [DSH 控制台](http://127.0.0.1:3193/)查看。主服务日志中的首次登录链接请勿分享。

如果设备连不上，检查固件、端口、证书和所选传输方式是否匹配。如果能对话但画面判断持续显示未知，检查 DSH 模型是否支持图片输入。关闭浏览器后服务仍在运行，使用 `.\scripts\duplex.ps1 stop` 停止全双工服务。

## Home

Home 可保留 1 天或 7 天的图片和对话历史。先停止全双工服务，以下示例选择保留 1 天。

```powershell
.\scripts\home.ps1 setup -Days 1
.\scripts\duplex.ps1 gateway -Transport wifi
.\scripts\duplex.ps1 host
.\scripts\home.ps1 start
```

在电脑上打开[本机 Home 页面](http://127.0.0.1:3195/)。如需手机访问，执行 `.\scripts\home.ps1 stop`，再执行 `.\scripts\home.ps1 start -Address $lan`。让手机连接同一可信局域网，打开电脑显示的 HTTPS 地址，核对证书指纹。在电脑端选择「设置 → 生成手机配对码」，在五分钟内把一次性配对码输入手机。

仅停止网页服务会保留记录功能。要停止 Home 采集，运行 `.\scripts\home.ps1 disable` 并重启全双工网关和主服务。已有历史仍会保留。

## 飞书

使用已通过 `lark-cli` 鉴权的专用机器人，确保它能接收消息事件、读取消息详情和发送私信。先确认机器人能访问哪些群。全双工模式默认授权范围可能覆盖**机器人能访问的所有群**。在本机全双工配置的 `dsh-kairos` 项下，将 `config.feishuUserId` 设为设备主人，再重启主服务。

使用 `.\scripts\duplex.ps1 bridge` 启动消息桥。完成机器人配置后，也可以用 `.\scripts\duplex.ps1 start -Transport wifi` 同时启动整套服务。开启分享授权后，语音发起的报告默认私发设备主人，群内发起的请求则将报告私发给发起人。

## 经典模式

经典模式提供[本机状态控制台](http://127.0.0.1:3084/)和可选的记忆服务。若两种模式共用开发板或飞书机器人，请先停止全双工服务。经典模式的主服务由 Windows 计划任务启动，可能无法继承当前终端的变量。请通过任务运行环境或 Windows 用户环境变量提供所需凭据。

运行 `.\scripts\kairos.cmd doctor` 检查依赖。需要注册计划任务时，运行 `.\scripts\kairos.cmd install`。之后用 `.\scripts\kairos.cmd start` 启动，`.\scripts\kairos.cmd status-ui` 打开状态页，`.\scripts\kairos.cmd stop` 停止。选配飞书消息桥时还需要 `KAIROS_FEISHU_SEND_TOKEN`。

使用 Memo-RSI 前请先查看该依赖的[单独许可](../../README_zh.md#参与开发)。准备 Python 3.11 或以上环境，重新运行初始化命令，去掉 `-SkipPython`。将 `memoRsiEnabled` 设为 `true`，将基础配置中的 `memoRsiUrl` 指向本机服务（默认为 `http://127.0.0.1:8795`）。自定义模型地址时，通过服务环境变量提供 `MEMO_RSI_API_KEY`。

如果使用可选的 ChmlFrp 辅助脚本，请向客户端进程提供环境变量 `KAIROS_CHMLFRP_TOKEN`。生成的配置只引用变量名。开启隧道前，请确认所用客户端支持 [frp 环境变量模板](https://gofrp.org/en/docs/features/common/configure/#template-rendering)。
