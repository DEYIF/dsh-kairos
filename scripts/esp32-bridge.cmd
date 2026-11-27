@echo off
setlocal
set "PYTHON=%KAIROS_ESP32_PYTHON%"
if not defined PYTHON set "PYTHON=E:\dsh-kairos-state\esphome-venv\Scripts\python.exe"
set "STATE=%KAIROS_STATE_DIR%"
if not defined STATE set "STATE=E:\dsh-kairos-state"
set "DEVICE=%KAIROS_ESP32_DEVICE%"
if not defined DEVICE set "DEVICE=kairos-szpi.local"
set "PSK_FILE=%KAIROS_ESP32_PSK_FILE%"
if not defined PSK_FILE set "PSK_FILE=E:\dsh-kairos\firmware\lckfb-szpi-esp32s3\secrets.yaml"

if not exist "%PYTHON%" (
  echo ESPHome Python not found: %PYTHON%
  echo Set KAIROS_ESP32_PYTHON or install ESPHome in the kairos venv.
  exit /b 1
)

set "PSK_ARG="
if exist "%PSK_FILE%" set PSK_ARG=--psk-file "%PSK_FILE%"

"%PYTHON%" "%~dp0esp32-bridge.py" --device "%DEVICE%" --tts-dir "%STATE%\tts" %PSK_ARG% %*
