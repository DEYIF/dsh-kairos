# ESP32 现场演示与诊断

ESP32 通过 Windows 电脑热点连接设备网关。心跳、感知和语音使用板子主动建立的 WSS 连接 `wss://192.168.137.1:8791/device`，实际地址以 `scripts/kairos.config.json` 中的 `esp32GatewayHost` 为准。Kairos 调用电脑本机的 `127.0.0.1:8790`。

板子上电默认 `OFF`。GPIO0 短按切换自主感知与交互。处于 `OFF` 时，设备保持在线，仍会执行 Kairos 发起的抓拍、录音和播报。Kairos 发起的播报也可以用人声打断。临时会话结束后，设备恢复 `OFF / ONLINE` 下的待机状态。

## 台下逐项确认

```powershell
Set-Location -LiteralPath E:\dsh-kairos
.\scripts\kairos.cmd status
Invoke-RestMethod http://127.0.0.1:8790/health
```

1. **网关与按键。** 健康响应预期有 `backend: device-gateway` 和 `connected: true`。检查 `camera`、`audio`、`display`、`opus`。上电后短按两次，屏幕和 `autonomous` 应各变化一次并回到关闭。端口可达只确认电脑端进程。板子的 WSS 握手以 `connected` 为准。
2. **关闭时按需感知。** 保持 `OFF / ONLINE`，发一次 `/sense`，在采集期间对镜头举起测试物并说一句话。打开返回的 JPEG，播放 WAV，核对画面和声音。用 `sessionId` 在日志中定位这一轮。

   ```powershell
   $espSense = Invoke-RestMethod http://127.0.0.1:8790/sense -Method Post -ContentType application/json -Body '{}'
   $espSense | Select-Object status, sessionId, error
   $espSense.frames | Select-Object path, bytes
   $espSense.audio | Select-Object path, durationMs
   ```

3. **关闭时按需播报。** 在安静环境发送一句已知文本，先让它播完一遍。记录实际听到的文字和 `played` 回执。第二遍使用新的请求 ID，在播报中说「停一下，请告诉我现在几点」。记录实际停声、`interrupted` 回执、转写是否保留句首，以及 Router 是否给出新回复。换成只听播报、不说话，再确认扬声器回声没有触发打断。

   ```powershell
   $espSay = @{
     id = "esp32-demo-$([guid]::NewGuid())"
     text = '这是 Kairos 音箱的现场播报测试。请听清这段话，并检查音量和语速。'
   } | ConvertTo-Json -Compress
   Invoke-RestMethod http://127.0.0.1:8790/say -Method Post -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($espSay))
   ```

4. **热点重连。** 在台下断开并恢复热点，观察屏幕从 `OFFLINE` 回到 `ONLINE`，再发一条新请求。检查断线时的旧音频没有重播。断线期间按 GPIO0 的结果应在重连后仍生效。

## Qwen 实时合成对照

网关默认使用 Windows SAPI。要试用 Qwen，在 `scripts/kairos.config.json` 把 `esp32TtsBackend` 设为 `qwen`。用 `esp32QwenTtsRegion` 选择凭据所在的接入点，百炼北京为 `beijing`、百炼新加坡为 `singapore`、千问 AI 平台为 `qianwen`。音色 `esp32QwenTtsVoice` 默认使用 `Cherry`。把该接入点有模型权限的 API Key 配到 Windows 用户环境变量 `KAIROS_TTS_API_KEY`，重启 Kairos supervisor 后查看 `/health` 中的 `ttsBackend`。选回 `windows` 并重启即可恢复 SAPI。 [百炼 WebSocket 接入指南](https://help.aliyun.com/zh/model-studio/interactive-process-of-qwen-tts-realtime-synthesis) · [千问 AI 平台 TTS 接入](https://platform.qianwenai.com/docs/api-reference/speech-synthesis/qwen-tts-realtime/java-sdk)

两个后端用相同文案、设备音量和距离测试，分别记录请求到听到第一声、开口到实际停声的时间。每轮使用新的请求 ID，并对照 `play.synthesis.completed`、`play.started`、`play.sent` 和 `play.done`。`play.synthesis.fallback` 表示 Qwen 开播前失败，网关改用 SAPI。已送出本轮播放的音频时，断流会结束该轮并记录回执。板端打断会取消对应的 Qwen 连接。

## 在 DSH Router 演示主动服务

从 `kairos.cmd status` 的本机入口打开 DSH，选中运行 Kairos 的 Router 会话。先发「请调用 `kairos_device_sense` 看一下测试物，再用 `kairos_device_say` 在 ESP32 上简短说出看到了什么」。检查工具响应中的 Sense 会话、Observation 和播放结果，并听板子的实际声音。

主动提醒用一个新的活动名称，例如「一分钟后提醒我去彩排。到点先用 ESP32 感知，然后在板子上把提醒说出来」。到点检查 `SENSING` 和 `PLAYING` 是否出现。播报中说「停一下，把彩排提醒改到两分钟后」，检查旧语音停止、Router 收到插话、活动或提醒时间实际更新。台前选择已在真机完整复现的流程。

## 按症状查看日志

| 现象 | 检查位置 |
| --- | --- |
| `connected: false` 或屏幕 `OFFLINE` | 看 `E:\Kairos\data\logs\esp32-bridge.err.log` 和板端串口，检查热点、WSS 地址、TLS 证书和握手。 |
| 感知空白或少于预期 | 看网关 `sense.done` 的状态与错误，再打开 `E:\Kairos\data\perceptions` 下对应会话的 JPEG 和 WAV。Router 的 Observation 用于检查理解和转写。 |
| 播放未确认或被打断 | 看 `E:\Kairos\data\logs\esp32-bridge.out.log` 中同一请求的 `play.started` 和 `play.done`，以及板端串口。 `played` 表示设备报告播放结束，实际出声由现场收听确认。 `interrupted` 表示本轮已结束，重试同一 ID 会返回原回执。 |
| 能打断但 Router 未响应 | 查看网关 `speech.start`、`speech.forwarded` 或 `speech.failed`，再看 Router 会话和 `E:\Kairos\data\logs\server.err.log`。语音 WAV 位于 `E:\Kairos\data\voice\esp32`。 |

用 `.\scripts\kairos.cmd logs` 可同时查看网关和宿主日志。板端串口使用实际 COM 号和 115200 波特率，烧录与串口查看工具轮流使用同一端口。

## 2026-12-01 真机记录

- 最终固件上电后报告 `connected: true`、`autonomous: false` 和 `opus: true`。现场确认屏幕显示三行状态，人声能打断长播报。网关记录旧播报 `interrupted`，新话轮进入 Router。答复返回同一设备，板端回执的 21,760 个采样与网关发送计数一致。
- 17:00 创建一条测试提醒，在自主模式关闭时触发。Router 到期感知获得 5 帧图像和 5 秒录音，随后选择 ESP32 语音投递。板端回执 `played` 的 58,560 个采样与网关发送计数一致，Outbox 标记 `sent`。
- 300 ms P95 尚需多轮声学测量。
