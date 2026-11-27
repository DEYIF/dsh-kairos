# Kairos ESP32：立创实战派 ESP32-S3

这是 ESPHome 2026.11.1 设备配置，配合 `scripts/esp32-bridge.py` 使用。设备不再是纯输出端点：
它可以在 Kairos 显式调用时显示短文本、播放短语音、拍照、录一段语音，也可以由屏幕上的
SENSE 按钮触发一次主动感知。

## 硬件假设

- 立创实战派 ESP32-S3（LCKFB SZPI ESP32-S3）
- ESP32-S3-WROOM-1-N16R8：16 MB flash / 8 MB octal PSRAM
- 2.0 寸 ST7789 320×240 IPS + FT5x06 触摸
- ES8311 DAC + NS4150B 功放；ES7210 ADC + 麦克风
- GC0308 摄像头（DVP）
- PCA9557 I2C 扩展：bit0=LCD_CS，bit1=PA_EN，bit2=CAM_PWDN

引脚来自小智同板配置和 NuttX 板级头文件；如果板子改版，先对照原理图。

## 一次性配置

```powershell
cd E:\dsh-kairos\firmware\lckfb-szpi-esp32s3
Copy-Item secrets.yaml.example secrets.yaml
# 编辑 secrets.yaml：WiFi SSID/密码、ap_password、ota_password、api_encryption_key
```

`api_encryption_key` 必须是 32 字节随机数的 base64；`secrets.yaml` 已被 `.gitignore`
忽略，不要提交。

## 校验、编译、刷机

ESPHome 在隔离环境 `E:\dsh-kairos-state\esphome-venv`：

```powershell
$esphome = 'E:\dsh-kairos-state\esphome-venv\Scripts\esphome.exe'
& $esphome config  E:\dsh-kairos\firmware\lckfb-szpi-esp32s3\kairos-szpi.yaml
& $esphome compile E:\dsh-kairos\firmware\lckfb-szpi-esp32s3\kairos-szpi.yaml
& $esphome upload  E:\dsh-kairos\firmware\lckfb-szpi-esp32s3\kairos-szpi.yaml --device COM7
```

首次刷机若没有自动进入下载模式，按住 BOOT 再复位。刷完后在路由器里找
`kairos-szpi.local`，或从串口日志读 IP。当前板实测 COM7、MAC
`e4:b0:63:b8:82:84`、IP `192.168.137.105`。

## 设备上有什么

- **屏幕**：LVGL 极简界面，三个按钮 `VOL-`、`VOL+`、`SENSE`；`Display Text` 更新状态标签。
- **触摸**：FT5x06，`address: 0x38`。组件会校验 vendor ID（0x51/0x11/0xCD），若失败
  需要先确认实际触摸芯片/地址。
- **音量**：`VOL-`/`VOL+` 调 `media_player.volume_down/up`。
- **SENSE**：点击后 `ui_action` text_sensor 发布 `sense`；bridge 的 UI listener 收到后
  POST `http://127.0.0.1:3083/kairos/api/esp32/event`，由 Kairos 的 Router 决定是否观察。
- **摄像头**：GC0308，RGB565 + 软转 JPEG，8081 提供 snapshot；空闲 `idle_framerate: 0 fps`。
  `Camera Power` 是 PCA9557 bit2 的电源开关（false=上电）。
- **麦克风**：ES7210（`0x41`）+ `voice_assistant` + `Listen voice 8s` 按钮；bridge 的
  `POST /listen` 订阅音频并保存 WAV，不做转写。

## 启动主机侧桥接

```powershell
E:\dsh-kairos\scripts\esp32-bridge.cmd
```

或显式指定（开发/排查时）：

```powershell
E:\dsh-kairos-state\esphome-venv\Scripts\python.exe `
  E:\dsh-kairos\scripts\esp32-bridge.py `
  --device kairos-szpi.local `
  --psk-file E:\dsh-kairos\firmware\lckfb-szpi-esp32s3\secrets.yaml `
  --tts-dir C:\Users\deyif\AppData\Local\Kairos\data\tts
```

不接设备时用 `--dry-run` 验证 TTS/HTTP：

```powershell
E:\dsh-kairos-state\esphome-venv\Scripts\python.exe `
  E:\dsh-kairos\scripts\esp32-bridge.py --dry-run --port 8791 `
  --public-url http://127.0.0.1:8791
```

bridge 端点：

| 端点 | 作用 |
|---|---|
| `GET /health` | 设备、UI listener、voiceDir、cameraUrl、最近快照 `likelyBlank`、最近触摸 `touch.last` |
| `POST /say` | SAPI 中文 WAV + `Display Text` + announcement |
| `POST /display` | 只更新屏幕文字 |
| `POST /camera/snapshot` | 抓一张 JPEG 到 `data/observations/`，小于 5 KB 时返回 `likelyBlank` 和排查提示 |
| `POST /listen` | 触发 `Listen voice 8s`，收 WAV 到 `data/voice/` |

PowerShell 5.1 发送中文 JSON 时可能按本地代码页编码；用 UTF-8 字节发送：

```powershell
$body = [Text.Encoding]::UTF8.GetBytes('{"text":"Kairos 已连接，按钮测试"}')
Invoke-WebRequest http://127.0.0.1:8790/display -Method Post `
  -ContentType 'application/json; charset=utf-8' -Body $body -UseBasicParsing
```

## 接入 Kairos

- 设备 Channel kind 是 `kairos-esp32`，默认 `/say` 地址 `http://127.0.0.1:8790/say`。
- 给事实写 channel：

```json
{
  "source": "kairos-esp32",
  "thread": "kairos-szpi",
  "address": { "device": "kairos-szpi" }
}
```

- Router 工具：`kairos_device_say`、`kairos_device_observe`、`kairos_device_listen`。
- ESP32 必须能访问 bridge 的 `publicUrl`；bridge 默认绑定 `0.0.0.0:8790`，防火墙放行
  8790；设备地址可用 `kairos-szpi.local` 或 IP。

## 当前边界（实机状态 2026-11-27）

- 扬声器、`/display`、`/listen`、`/say`、UI listener、device API 已实测。
- `test_pattern: true` 能拿到 6,866 B 标准彩条，证明采集/JPEG/8081 正常；关闭后真实
  GC0308 仍是 1,828 B 单色黑图。已尝试提高曝光/增益（`aec2`、`ae_level`、`agc_gain_ceiling`、
  brightness/contrast），结果不变；优先检查镜头保护膜/镜头盖、FPC 排线方向和连接、环境光。
  若彩条正常但真实画面一直黑，暂不建议继续改软件参数。
- 桥接 `/camera/snapshot` 会在黑图时返回 `likelyBlank: true`，`/health` 的 `camera`
  字段保留最近一次大小与提示；这是诊断提示，不是图像理解。
- 触摸事件通过 `Last touch` 文本传感器回传坐标；bridge `/health` 的 `touch.last`
  初始为 null，点屏幕后应变成 `"x,y"`。这能区分“屏幕能显示但触摸没工作”和
  “坐标方向不对”，但仍需人工点一次。
- FT5x06 触摸和物理 SENSE 按钮尚未做人工验证；不要把它当作已验收。
- 麦克风只采集，没有转写；`kairos_device_observe` 只保存快照，没有视觉理解。
- `pca9554` 按 PCA9557 兼容寄存器使用；换板/改版前先核对原理图。
- 没有设备端缓存、离线播放、配网 UI、OTA 自动回滚；音量仍偏大。
