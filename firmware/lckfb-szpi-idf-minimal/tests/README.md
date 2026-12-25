# ESP32-S3 单链路候选版验证

`duplex-5` 是备选固件。下列步骤用于离线构建和经同意的单板试验。已有主板回退成功的记录需单独保存，不能把候选版构建结果写成现场通过。

## 离线复现

在固件目录使用 ESP-IDF 5.4.5 环境执行以下命令。设备密钥、镜像和串口原始输出只保存在受控工作区。

```powershell
idf.py -B build/duplex5 build
python -m esptool --chip esp32s3 image_info --version 2 build/duplex5/handheld.bin
Get-FileHash build/duplex5/handheld.bin
Get-FileHash build/duplex5/partition_table/partition-table.bin
```

具备 C11 编译器的主机可从同一目录运行 `cc -std=c11 -Wall -Wextra -Werror -I main tests/duplex.c -o build/duplex-test`，再运行生成的程序。它检查按键事件、计时绕回、近端门限、冷却后的重新判定和二进制帧头。门限测试使用合成标量，不能判断真实回声消除效果。

## 启动与隐私回归

在固件目录执行以下测试。默认使用 C11 编译器，可通过环境变量 `CC` 选择。若本地已安装 `build/compiler/ziglang/zig.exe`，测试会使用其 C 编译器。

```powershell
python tests/board-start.py
```

测试从 `main/device_hw.c` 与 `main/device_session.c` 提取实际函数体，编译到模拟 HAL。覆盖正常启动、相机探测失败、首次休眠写失败、片选卡位、相机 PWDN 偏低、功放使能偏高、SPI 失败、绘制失败、背光设置或读回失败，以及运行中状态刷新失败。该测试不能确认物理屏幕可见、I²C 总线实际电平或环境中是否存在声音。

在保留第四版两份源文件快照的机器上，`python tests/board-start.py build/v4-repro --reproduce-v4` 可在本地复现故障。第四版初始化相机并进入休眠后，初始化 LCD 时曾尝试再次拉低相机 PWDN。隐私保护拒绝该操作，首次屏幕绘制被跳过。此时按键和媒体发送缺少显示状态检查。

立创实战派 ESP32-S3 的配套 IDF 5.4 例程 `06-lcd/main/esp32_s3_szp.c` 在 PCA9557 输出为 `0x05` 的初始状态下仅控制 IO0 作为 LCD 片选。例程 `07-lcd_camera/main/main.c` 先启动屏幕，进入相机初始化后才拉低 IO2。第五版保留探测后立即休眠，只在明确的相机探测函数中允许短时解除 PWDN。开机时检查 LCD 片选响应、IO1 功放关闭、IO2 相机休眠、启动画面传输和 GPIO42 背光 PWM 寄存器。屏幕初始化失败则 BOOT 无法开启采集，网关也无法让设备上传媒体。运行中状态刷新失败后锁止上传，由按键任务执行本地停用。

## 与真机失败关联的待证假设

- 原版在 app_main 内先初始化音频和相机，再初始化显示、Wi-Fi 和 TLS。第二版把相机初始化推迟到首次视频订阅，恰好与第二路 TLS、音频、LCD 轮询并发。此时驱动须申请连续 DMA 内存，传感器与 LCD 片选、功放控制、触摸和姿态读取还共享 I²C。只有现场错误码、内存数据和启动原因才能缩小范围。
- GC0308 按 RGB565 搬运原始像素，再软件压缩。VGA 一张原始图占 614400 字节，QVGA 一张占 153600 字节。候选版恢复 QVGA 双缓冲和原初始化顺序，探测后立即拉高 PWDN。采图重新授权后，丢弃等待期间积压的帧。
- 默认任务看门狗超时为 5 秒，当前配置未开启任务看门狗触发 panic。未捕获复位原因时，不能根据网关超时直接推断硬件重启。握手中 `bootId` 相同表示同一次开机发生了重新连接，`resetReason` 是最近一次开机原因。用当前 ESP-IDF 的 `esp_reset_reason_t` 解释数值。
- 音频与 JPEG 共用单条 WebSocket。实时视频上限为 2 fps、单帧 24 KiB，图像入队前检查语音积压和帧龄。双方协商 `videoChunks` 后，设备按 13 字节大端头和最多 1024 字节正文分别发送独立的类型 10 消息，给控制与音频让出发送机会。帧龄达到 800 毫秒或音频持续积压时丢弃剩余分片。只保留一个正在等待 `video.ack` 的帧，超时 1500 毫秒后采集新图。旧网关和单次 `sense` 拍照仍可发送整图。实际底层超时仍可能造成断连，需要实测上行最大缺口。断网后不要续播未完成的旧回复。
- BOOT 关停优先级高于显示和通信。应用先禁止继续采集、播放与转发，独立任务通过 PCA9557 关摄像头和功放。麦克风 ADC 保持供电。设备退出待机时仍需现场按键。不能把应用停采描述为电气断麦。

## 经授权后的分步验证

1. 先只看待机与心跳。记录固件名、9 位构建号、开机标识、复位原因和 `clock.pong` 的 `dmaLargest`、`internalFree`、`wsStackLeft`。待机时确认屏幕可见且无媒体上传。检查 `runtime` 串口诊断中的按键、断电、采集、上行、播放和视频任务剩余栈。
2. 用网关先禁用视频订阅和单次拍照请求，协议仅协商 Opus，再单独开启 `audioStream`。每步短按 BOOT 检查物理停用、屏幕、上行和网关状态。分别试网络畅通、网络延迟和断网时的按键。
3. 对比无外放、只有外放以及开播首 500 毫秒真人插话。对照外部双轨记录、云端语音起点、设备实际停声和首词。保留 `aec` 的数值摘要，检查是否出现扬声器声音自触发或未识别真实插话。
4. 再开启单连接 QVGA，先 1 fps 后 2 fps，记录首帧、帧龄、`audioOverruns`、`framesSent`、`framesDropped`。还需记录 `audioEncodeErrors`、`audioSendErrors`、`videoAckTimeouts`、`videoAcks`、`videoPreempted` 和 `maxVideoSendMs`。`framesSent` 统计完整交给传输层的帧，`videoAcks` 表示网关组帧成功。网关因帧龄过大丢弃也可能回 ACK。重复先前按键和声音检查。可辨认的小字范围按真实题面测试。
5. 一旦黑屏、按钮失效、异常重启、OFF 时新上传媒体或设备连续失联，停止该轮并保留时间线。没有可靠现场数据时不把候选版视为已解决故障。
