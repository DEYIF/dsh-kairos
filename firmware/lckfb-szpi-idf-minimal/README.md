# LCKFB SZPI ESP32-S3 minimal Kairos firmware

A deliberately small ESP-IDF firmware for the LCKFB SZPI ESP32-S3 board. It is
the device side of the Kairos sensing demo:

- GC0308 camera: one-shot snapshots and five-frame Sense windows
- ES7210 microphone: five-second WAV recordings
- ES8311 / NS4150B speaker: raw 16 kHz mono PCM playback
- HTTP API on port `8080`

There is no screen, touch, LVGL, BLE, or local UI in this build. Those are
future work; the point of this image is a deterministic camera + microphone +
speaker endpoint.

## Hardware

- LCKFB SZPI ESP32-S3, ESP32-S3-WROOM-1-N16R8 (16 MB flash, 8 MB octal PSRAM)
- GC0308 camera
- ES8311 DAC + ES7210 ADC + NS4150B power amplifier
- PCA9557 I/O expander

The camera and both audio codecs share one **new** `i2c_master` bus on
GPIO1/GPIO2. Do not add the legacy `driver/i2c.h` path back: ESP-IDF aborts at
startup if both drivers are linked. The PCA9557 is driven directly over the new
bus:

| Register | Value | Meaning |
|---|---|---|
| `0x01` | `0x03` | PA enable on, camera PWDN low, LCD CS high |
| `0x03` | `0xF8` | direction mask |

The camera SCCB uses `pin_sccb_sda = -1` and `sccb_i2c_port = 0` so it shares
that bus. The real camera output is RGB565 from the sensor; the SDK converts it
to BMP/JPEG on the HTTP snapshot path.

## Prerequisites

- ESP-IDF **5.4.5**
- A 2.4 GHz WiFi network
- Python with Pillow, used by the local bridge for BMP → JPEG conversion

## Configure WiFi

Copy the example and fill in the local values:

```text
main/kairos_secrets.h.example  ->  main/kairos_secrets.h
```

`kairos_secrets.h` is ignored by Git. It defines `KAIROS_WIFI_SSID` and
`KAIROS_WIFI_PASSWORD`. Never commit the real values.

## Build and flash

```powershell
. E:\Espressif\frameworks\esp-idf-v5.4.5\export.ps1
idf.py -C E:\dsh-kairos\firmware\lckfb-szpi-idf-minimal `
  -B E:\Kairos\idf-minimal-build build
idf.py -C E:\dsh-kairos\firmware\lckfb-szpi-idf-minimal `
  -B E:\Kairos\idf-minimal-build -p COM7 flash
```

The app partition is 8 MB and the current image is roughly 1.4 MB. `sdkconfig`
and `managed_components/` are generated and ignored.

## HTTP API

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

- No display, touch, or physical button in this image.
- The camera requires adequate light; a covered lens produces a blank image and
  the Host records `no_content`, not a fabricated observation.
- The microphone records WAV but does not transcribe on-device; ASR runs on the
  Host through the configured provider.
- The bridge and firmware are a demo path. The official `14-handheld` BSP is not
  the base here because it currently links incompatible legacy/new I2C drivers.
