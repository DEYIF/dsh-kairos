# Kairos ESP32 M1a：立创实战派 ESP32-S3

这是一份 **ESPHome 设备配置**，不是完整固件工程。它把板子变成一个被动端点：

- 收到 Kairos 的播报请求后，用扬声器播放 TTS WAV；
- 在 2.0 寸屏上显示同一句短文本；
- 不需要唤醒词、麦克风、摄像头或持续音频流。

这样做的原因是：M1a 先验证“Kairos → 设备”的最后一公里；持续感知和语音会话留到 M1b/M2，避免把设备变成新的记忆噪声源。

## 硬件假设

- 立创实战派 ESP32-S3（LCKFB SZPI ESP32-S3）
- ESP32-S3-WROOM-1-N16R8：16 MB flash / 8 MB octal PSRAM
- 2.0 寸 ST7789 320×240 IPS
- ES8311 DAC + NS4150B 功放
- PCA9557 I2C 扩展：bit0=LCD_CS，bit1=PA_EN，bit2=CAM_PWDN

引脚取自小智同板配置（`main/boards/lckfb/szpi-esp32s3/config.h`）。如果买到的板子有改版，先对照原理图，不要直接刷。

## 一次性配置

```powershell
cd E:\dsh-kairos\firmware\lckfb-szpi-esp32s3
Copy-Item secrets.yaml.example secrets.yaml
# 编辑 secrets.yaml：WiFi SSID/密码；ap_password；ota_password；api_encryption_key
```

`api_encryption_key` 必须是 32 字节随机数的 base64。生成方式：

```powershell
$bytes = New-Object byte[] 32
$rng = [System.Security.Cryptography.RNGCryptoServiceProvider]::Create()
$rng.GetBytes($bytes); $rng.Dispose()
[Convert]::ToBase64String($bytes)
```

`secrets.yaml` 已被 `.gitignore` 忽略，不要提交。

## 校验与编译

ESPHome 已安装在隔离环境 `E:\dsh-kairos-state\esphome-venv`：

```powershell
$esphome = 'E:\dsh-kairos-state\esphome-venv\Scripts\esphome.exe'
& $esphome config E:\dsh-kairos\firmware\lckfb-szpi-esp32s3\kairos-szpi.yaml
& $esphome compile E:\dsh-kairos\firmware\lckfb-szpi-esp32s3\kairos-szpi.yaml
```

刷机需要板子通过 USB 连接。查看串口：

```powershell
Get-CimInstance Win32_SerialPort | Select-Object DeviceID, Name
```

然后：

```powershell
& $esphome run E:\dsh-kairos\firmware\lckfb-szpi-esp32s3\kairos-szpi.yaml --device COMx
```

首次刷机建议先按住 BOOT 再复位进入下载模式。刷完后在路由器里找 `kairos-szpi.local`，或从串口日志读取 IP。

## 启动主机侧桥接

桥接不是 ESPHome 固件的一部分，它负责：

1. 接收 Kairos 的 `/say`；
2. 用 Windows SAPI 生成中文 WAV；
3. 通过 ESPHome 原生 API 设置 `Display Text`，并让 `Kairos Speaker` 播放 WAV；
4. 在本机 HTTP 上把 WAV 暴露给 ESP32。

```powershell
E:\dsh-kairos\scripts\esp32-bridge.cmd
```

或显式指定：

```powershell
E:\dsh-kairos-state\esphome-venv\Scripts\python.exe `
  E:\dsh-kairos\scripts\esp32-bridge.py `
  --device kairos-szpi.local `
  --psk-file E:\dsh-kairos\firmware\lckfb-szpi-esp32s3\secrets.yaml `
  --tts-dir E:\dsh-kairos-state\tts
```

先做不接设备的自检：

```powershell
E:\dsh-kairos-state\esphome-venv\Scripts\python.exe `
  E:\dsh-kairos\scripts\esp32-bridge.py --dry-run --port 8791 `
  --public-url http://127.0.0.1:8791
Invoke-RestMethod -Method Post http://127.0.0.1:8791/say `
  -ContentType 'application/json' `
  -Body '{"id":"demo","text":"Kairos M1a 测试，提醒你准备会议材料。"}'
```

注意：Windows PowerShell 5.1 的 `Invoke-RestMethod` 对中文请求体可能按本地代码页发送；如果返回的 display 出现问号，请改用 Python/curl 发送 UTF-8 JSON。桥接本身按 UTF-8 处理。

## 接入 Kairos

- 设备 Channel 的 kind 是 `kairos-esp32`，默认桥接地址 `http://127.0.0.1:8790/say`。
- 给一条事实写 channel：

```json
{
  "source": "kairos-esp32",
  "thread": "kairos-szpi",
  "address": { "device": "kairos-szpi" }
}
```

- 也可以在 Router 里调用 `kairos_device_say` 直接播报/显示。它只输出，不写记忆。

ESP32 侧必须能访问桥接的 `publicUrl`，所以：

- 桥接默认绑定 `0.0.0.0:8790`；
- `publicUrl` 默认取本机局域网 IP；
- Windows 防火墙需要放行 8790 入站，或把桥接和 ESP32 放在同一网段；
- 设备地址可用 `kairos-szpi.local`，也可用路由器分配的 IP。

## 当前边界

- 这是 M1a：**输出 + 不做持续感知**。麦克风、摄像头、唤醒词都不启用。
- `pca9554` 驱动按 PCA9557 的兼容寄存器映射使用；配置层已通过，真实硬件仍需实测。
- 显示屏/功放/ES8311 的引脚来自小智同板配置；若实际板卡不同，需要先核对原理图。
- TTS 依赖 Windows 已安装的中文语音（本机为 `Microsoft Huihui Desktop`）。
- 没有做设备端缓存、离线播放、音量按键、配网 UI；这些属于 M1b/M2。
- 桥接只允许本机/局域网访问；生产环境应加 token 和 TLS，M1a 先只做 loopback 风险控制。
