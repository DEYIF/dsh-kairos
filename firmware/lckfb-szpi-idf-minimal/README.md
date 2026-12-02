# LCKFB SZPI ESP32-S3 minimal Kairos firmware

This project now builds the Kairos full-duplex device. It connects over
WSS through the Windows hotspot and shows status on the onboard ST7789.
GPIO0 toggles autonomous interaction, which starts off. Explicit Kairos
requests can still activate sensing and playback in standby. See the
[ESP32 demo guide](../../docs/ESP32-DEMO.md).

The FT6336 slider controls the speaker from 0 to 100, including in `OFF / ONLINE`.
New installations use 75%. Releasing the slider saves the volume to NVS for the
next boot. The QMI8658 accelerometer tilts the white KAIROS wordmark and its
green background together at the upper left. The wordmark settles to neutral
after the board comes to rest.

Use ESP-IDF 5.4.5, a fresh SDKCONFIG, and set the hotspot credentials,
gateway URL, token and pinned certificate in `main/kairos_secrets.h`.

## Hardware

- LCKFB SZPI ESP32-S3, ESP32-S3-WROOM-1-N16R8 (16 MB flash, 8 MB octal PSRAM)
- GC0308 camera
- ES8311 DAC + ES7210 ADC + NS4150B power amplifier
- PCA9557 I/O expander
- ST7789 LCD, FT6336 touch controller and QMI8658 attitude sensor

The camera, both audio codecs, expander, touch controller and attitude sensor
share the ESP-IDF `i2c_master` bus on GPIO1/GPIO2. Linking both I²C drivers
causes ESP-IDF to abort at startup.

| Register | Value | Meaning |
|---|---|---|
| `0x01` | `0x01` at idle | PA disabled, camera PWDN low, LCD CS high |
| `0x03` | `0xF8` | direction mask |

The camera SCCB uses `pin_sccb_sda = -1` and `sccb_i2c_port = 0` so it shares
that bus. The SDK converts the camera's RGB565 output to JPEG before sending it
to the gateway.

## Prerequisites

- ESP-IDF **5.4.5**
- A 2.4 GHz WiFi network

## Configure WiFi

Copy the example and fill in the local values:

```text
main/kairos_secrets.h.example  ->  main/kairos_secrets.h
```

`kairos_secrets.h` is ignored by Git. It defines `KAIROS_WIFI_SSID`,
`KAIROS_WIFI_PASSWORD`, `KAIROS_DEVICE_GATEWAY_URL`, `KAIROS_DEVICE_GATEWAY_TOKEN`
and the pinned `KAIROS_DEVICE_GATEWAY_CERT`.

## Build and flash

```powershell
. E:\Espressif\frameworks\esp-idf-v5.4.5\export.ps1
idf.py -C E:\dsh-kairos\firmware\lckfb-szpi-idf-minimal `
  -B E:\Kairos\kairos-device-v2-build `
  -D SDKCONFIG=E:\Kairos\kairos-device-v2-build\sdkconfig `
  -D KAIROS_DUAL_MIC=OFF build
[System.IO.Ports.SerialPort]::GetPortNames()
```

After verifying the board's serial port, use `idf.py -B <build-directory> -p
<board-port> flash` from the firmware directory. The app partition is 8 MiB.
The generated `sdkconfig` and `managed_components/` are ignored.

### Dual-microphone comparison

The default build uses the `MR` Voice Communication profile with MIC1 and the
analog DAC reference. Build with `-D KAIROS_DUAL_MIC=ON` in a separate build
directory to select `MMR`. ESP-SR 2.0.1 uses its Speech Recognition profile for
this comparison so both microphones participate in speech enhancement with AEC.
The serial log reports the selected profile and the order sent to ESP-SR.
Use `-D KAIROS_DUAL_MIC=OFF` to switch an existing build directory back to `MR`.

```powershell
idf.py -B E:\Kairos\kairos-device-mmr-build `
  -D SDKCONFIG=E:\Kairos\kairos-device-mmr-build\sdkconfig `
  -D KAIROS_DUAL_MIC=ON build
```

The MMR profile needs a board-side comparison with the same playback level, audio,
and speaker distance. Confirm microphone order with a near-field source, compare
false and missed interruptions, and measure the time from speech onset to silence.
[SZPI audio input](https://wiki.lckfb.com/zh-hans/szpi-esp32s3/beginner/audio-input-es7210.html) · [ESP-SR audio front end](https://docs.espressif.com/projects/esp-sr/en/latest/esp32s3/audio_front_end/README.html)

## Historical HTTP probe

The legacy firmware exposed the following board-side endpoints on port `8080`.
The current firmware uses WSS and the gateway's local HTTP API described in the
[ESP32 demo guide](../../docs/ESP32-DEMO.md).

| Method | Path | Purpose |
|---|---|---|
| GET | `/health` | `{"ok":true,"camera":true}` |
| GET | `/snapshot` | one BMP frame (`320x240`) |
| GET | `/record` | five-second 16 kHz/16-bit/mono WAV |
| GET | `/tone` | three-second 440 Hz test tone |
| POST | `/audio` | raw 16 kHz/16-bit/mono PCM; reads the full content-length body |

The bridge in `../../scripts/esp32-idf-bridge.py` wraps these endpoints for
Kairos:

```text
GET  /health
GET  /snapshot
POST /say       text -> SAPI TTS -> /audio
POST /sense     5 frames + 5-second audio -> data/perceptions/sense-*
```

Run it on the machine that can reach the board:

```powershell
set KAIROS_DEVICE_URL=http://192.168.1.50:8080
set KAIROS_DATA_DIR=E:\Kairos\data
E:\dsh-kairos\scripts\esp32-idf-bridge.cmd
```

## Known limits

- The camera requires adequate light. For a covered lens, the Host records
  `no_content`.
- The Host runs ASR through the configured provider.
- Touch orientation, position on the LCD and startup volume restoration require
  board-side verification. Confirm concurrent Sense and interruption while
  changing volume or tilting the board.
