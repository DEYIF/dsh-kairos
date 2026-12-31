# 在 Windows 上运行 Kairos

[返回首页](../../README_zh.md) · [English](windows.md) · [开发约定](../../AGENTS.md)

建议先跑首页的离线检查。以下命令在项目根目录的 PowerShell 中执行。第一次使用可以只开 DSH、工作台和本机 App。模型、板卡、手机、飞书、Python 服务可以分别接入。

## 1. 初始化独立环境

准备 Git for Windows、Node.js 24、pnpm 和 DeepSeek Harness 桌面版。仓库声明兼容 DSH `>=0.2.1-alpha.2 <0.3.0`。本项目的持续集成使用 `pnpm@12.23.0`。DSH Worker 可以在当前系统账户权限下使用工具，请检查它的工作目录和权限。

```powershell
.\scripts\kairos.cmd init
.\scripts\kairos.cmd doctor -HostReady
```

`init` 调用 [setup.ps1](../../scripts/setup.ps1)，安装锁定依赖，构建 Kairos，准备上游 `dsh-superagent-prototype`（`8c32a9dc`），应用[补丁](../../patches/dsh-superagent-rsi.patch)，构建上游并处理 Windows 路径。首次安装需要网络。默认位置是项目旁的同名目录。**已有上游目录也会被应用补丁和构建**，有其他工作时先把 `DSH_SUPERAGENT_ROOT` 设为专用的空闲路径。脚本不会重置已有检出。若已自行准备匹配版本，可用 `.\scripts\setup.ps1 -SkipSuperagent`。

| 文件或目录 | 作用 |
| --- | --- |
| `scripts/kairos.config.json` | 从[模板](../../scripts/kairos.config.example.json)生成，保存本机路径、设备端口和可选飞书设置。已有文件会保留 |
| `$HOME\.dsh\profiles\kairos-duplex` | 独立 profile，使用目录联接指向两个检出。`cordis.patch.yml` 仅在首次创建时写入 |
| `../Kairos/duplex` | 默认运行根目录，存放 `runs.sqlite`、Home 记录、DSH 状态、私有令牌、授权与日志。自定义时让所有命令使用同一个 `KAIROS_DUPLEX_ROOT` 或 `-Root` |
| `%LOCALAPPDATA%\Kairos\data` | 新安装的 `dataDir`，包含 `device-gateway` 证书与凭据、可选 `memo-rsi` 账本。旧安装保留自己的路径 |

未找到桌面程序时，在首次初始化前把 `DSH_EXE` 设为实际的 `DeepSeek Harness.exe` 路径。若已有私有配置，请核对 `dshExe` 和 `dshCli`。后者通常为安装目录下的 `resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js`。用 `.\scripts\duplex.ps1 setup` 验证 profile 联接。联接指向另一份代码时，换用下文的独立 profile。无需旧的基础 profile、GitHub 登录或历史监督器。

## 2. 无板卡启动和验证

```powershell
.\scripts\home.ps1 setup -Days 1
.\scripts\duplex.ps1 host
.\scripts\home.ps1 start
.\scripts\duplex.ps1 status
```

Home 的 `setup` 会开启家庭记录，保留期可选 1 或 7 天。请先征得在场者同意。未启用 Home 时可只运行 `host`，工作台仍可用。先执行 Home 设置，再启动 Host 和网关，便于它们读到相同设置。

| 入口 | 验证方法 |
| --- | --- |
| [DSH 3193](http://127.0.0.1:3193/) | 首次如遇 401，在运行根目录的 `logs` 中打开最新 `host-*.out`，仅在自己电脑上使用其中的登录链接。点击侧栏 Kairos，确认状态卡片和本机入口加载 |
| [工作台 3194](http://127.0.0.1:3194/) | 设备未接入时允许离线。查看服务列表和[架构演示](http://127.0.0.1:3194/architecture) |
| [App 3195](http://127.0.0.1:3195/) | 本机自动建立配对会话。试发 `记住：备用钥匙在蓝盒子里 #排练室` 和 `记住：排练改在周三 #排练室` |
| [全局记忆](http://127.0.0.1:3194/memory) | 点击“排练室”查看两条记录。发 `忘记：备用钥匙在蓝盒子里 #排练室` 删除第一条，或在本机删除。忘记命令要求正文完全匹配且唯一 |

在当前 DSH profile 配置可用模型后，问“排练室还有哪些安排”。私有 Router 可以用 `kairos_home` 的 `search` 和 `expand` 查到记忆和相关活动。命中长期记忆后只能私下回复 App。共同标签只表示相关性。长期笔记按绑定持久保存，旧记录不会随着重新绑定自动迁入。Home 历史保留期、活动记录清理和长期笔记是独立的。详见 [Memo-RSI 数据边界](../../services/memo-rsi-service/README.md)。

## 3. 设备和实时模型

先用同一终端环境提供模型凭据。项目不会从仓库的 `.env` 自动导入密钥。不要把密钥写到命令行参数、Git、固件或聊天中。

```powershell
$env:KAIROS_VLM_API_KEY = [System.Net.NetworkCredential]::new('', (Read-Host 'Qwen API key' -AsSecureString)).Password
```

| 设置 | 用途 |
| --- | --- |
| `KAIROS_VLM_API_KEY`、`KAIROS_OMNI_URL` | 实时网关的 Qwen 凭据和可选 WebSocket 地址。确认账户能访问 `esp32OmniModel` 和 `esp32OmniVoice` |
| `KAIROS_VLM_URL`、`KAIROS_VLM_MODEL` | 网关看图工具的兼容 HTTP 服务 |
| `KAIROS_HARNESS_VISION_MODEL` | 持续视觉检查使用的 DSH 图像模型。使用 DSH 登录或对应的 `DEEPSEEK_API_KEY` |

[当前固件](../../firmware/lckfb-szpi-idf-minimal) 面向 LCKFB SZPI ESP32-S3。使用 ESP-IDF 5.4.5。网关的本机控制端口为 8796，设备 TLS 监听端口为 8799。无线模式让 `esp32GatewayHost` 监听板卡可达的局域网地址。首次为新设备生成证书时使用板卡实际连接的地址。已有配套证书的板卡请继续使用原文件。

```powershell
$lan = Read-Host 'PC LAN IPv4'
.\scripts\esp32-cert-gen.ps1 -PublicHost $lan
```

证书与私钥默认防覆盖。主动更换证书要用 `-RotateCertificate`，更换令牌要用 `-RotateToken`，都要同步更新设备。无线模式在固件目录复制 `main/kairos_secrets.h.example` 为忽略文件 `main/kairos_secrets.h`，填写 2.4 GHz 网络、WSS 地址、证书与本机 `device.token`。避免把凭据或镜像发布到 Git。以下在 ESP-IDF 终端、固件目录运行，只构建所选传输。

```powershell
$env:IDF_TARGET = 'esp32s3'
python -X utf8 rtc_components/kairos_rtc/prepare.py
idf.py -B build/rtc8b -D KAIROS_WEBRTC=ON -D KAIROS_USB_SERIAL=OFF build
```

这是当前 WebRTC 配置。[依赖准备](../../firmware/lckfb-szpi-idf-minimal/rtc_components/kairos_rtc/README.md) 首次需要网络。另两种源码共享工程，按需单独构建。

| 传输 | 可选构建命令 |
| --- | --- |
| Wi-Fi WebSocket | `idf.py -B build/wifi -D KAIROS_WEBRTC=OFF -D KAIROS_USB_SERIAL=OFF build` |
| USB 串口 | `idf.py -B build/usb -D KAIROS_WEBRTC=OFF -D KAIROS_USB_SERIAL=ON build` |

USB 使用网关的本地证书。准备含 `pyserial`、`websockets>=15` 和 `esptool` 的 Python 3.11+ 环境，设置 `KAIROS_USB_PYTHON`。运行根目录的私有 `usb.json` 必须包含绑定板卡的 `port`、`serial`、`device`，默认设备名为 `lckfb-szpi`。先备份并核对设备。不要扫描、复位或刷写未绑定的串口。

回到项目根目录。在接入已匹配的板卡前先关闭独立测试实例。正常工作时启动器会记住上次成功选择的传输。

```powershell
.\scripts\duplex.ps1 start -Transport webrtc
.\scripts\duplex.ps1 status
```

备用传输使用 `wifi` 或 `usb`。切换前先停止原网关和 USB 中继。`auto` 模式也可能启动已经绑定的 USB 中继。无线模式无需连接 USB。检查 `connected`、`transport`、`firmwareBuild`，经同意开启设备后再检查 `autonomous`、`omniReady`。实际提问、打断、恢复，创建一场短活动并观察提醒是否只播一次。确认后台任务从 Router 到 Ticket、Worker，再到 Outbox 和设备 `played` 回执。排队成功不代表已播放。

## 4. 可选连接

**手机**　先 `.\scripts\home.ps1 stop`。给 `home.ps1 setup -Days 1` 和 `home.ps1 start` 都带上 `-Address $lan`。只使用受信任局域网。电脑端 App 设置可生成一次性配对码，核对证书指纹后在手机 HTTPS 地址输入。停止 Web 服务会保留采集设置。要关闭采集，用 `.\scripts\home.ps1 disable` 并重启 Host 与网关。现有历史仍会保留。

**飞书**　默认跳过。使用单独的、已认证的 `lark-cli` 和有权订阅消息、查询详情、发送私信的机器人。私有配置的 `feishuAllowedChats` 非空时 `start` 会启动桥接，也可用 `.\scripts\duplex.ps1 bridge`。当前授权为 `*` 时接收机器人能访问的所有群，配置中的群列表在这种模式下不会限制范围。需要限制范围时，先限制机器人本身能访问的群。运行根目录的 `chats.json` 可用 `id` 和 `label` 对象数组标记群名称。首次创建 profile 前设置私有配置的 `feishuUserId`，已有 profile 则核对其中 `dsh-kairos` 的同名字段。换绑会隔离原记忆。群发起任务只私信发起人，设备任务默认私信主人。避免两个桥同时消费同一机器人。

**Memo-RSI**　按[独立服务说明](../../services/memo-rsi-service/README.md)按需安装。运行主链路和查看现有账本无需启动服务。

## 5. 停止、升级与第二份检出

```powershell
.\scripts\home.ps1 stop
.\scripts\duplex.ps1 stop
```

旧安装升级前备份运行根目录、设备数据目录和 DSH profile。保留现有证书、设备令牌、绑定、数据和上游联接。停机窗口内更新代码并执行 `pnpm install --frozen-lockfile`、`pnpm build`，然后用原来的 profile 和根目录启动。旧监督器入口仅显示迁移提示。请勿把历史状态台、旧 profile 或外部的计划任务当作启动依赖。

在另一份干净检出中测试时，先指定独立目录，并选用空闲端口。下例仅启动本机服务。保存私有配置后将其中的 `esp32BridgePort` 和 `esp32GatewayPort` 分别改为未使用的 8896 和 8897，再运行 Host，避免读取另一套网关。每次打开新终端都需恢复同样的环境与参数。

```powershell
$lab = Join-Path $env:LOCALAPPDATA 'KairosLab'
$env:KAIROS_DUPLEX_ROOT = Join-Path $lab 'duplex'
$env:DSH_SUPERAGENT_ROOT = Join-Path $lab 'dsh-superagent-prototype'
.\scripts\setup.ps1 -DataDir (Join-Path $lab 'data') -ProfileName kairos-lab -ServerPort 3293
# Update the two private gateway ports before continuing.
$ports = @{ ProfileName='kairos-lab'; ServerPort=3293; UiPort=3294; HomePort=3295; BridgePort=8899 }
.\scripts\home.ps1 setup -Days 1
.\scripts\duplex.ps1 host @ports
.\scripts\home.ps1 start -HomePort 3295 -UiPort 3294
.\scripts\home.ps1 stop
.\scripts\duplex.ps1 stop-host @ports
```

## 6. 完整测试

`pnpm check` 需要上述上游源码、补丁和依赖。只跑集成测试时可用 `.\scripts\setup.ps1 -NonInteractive -SkipDshProfile` 准备依赖。浏览器测试需将 `KAIROS_STUDY_BROWSER` 设为已安装且有 Chromium 可用的 Playwright 模块绝对路径。USB 协议测试使用 `& $env:KAIROS_USB_PYTHON tests\duplex_usb_test.py`，不会操作真实串口。真机测试必须另行明确指定设备，详见[测试入口](../../tests/esp32-live.spec.ts)。
