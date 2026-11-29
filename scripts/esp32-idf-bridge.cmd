@echo off
setlocal
set "PYTHON=%KAIROS_ESP32_PYTHON%"
if not defined PYTHON set "PYTHON=E:\Kairos\tools\esphome-venv\Scripts\python.exe"
set "DATA=%KAIROS_DATA_DIR%"
if not defined DATA set "DATA=E:\Kairos\data"
set "DEVICE=%KAIROS_DEVICE_URL%"

if not defined DEVICE (
  echo Set KAIROS_DEVICE_URL, for example: set KAIROS_DEVICE_URL=http://192.168.1.50:8080
  exit /b 1
)
if not exist "%PYTHON%" (
  echo Python not found: %PYTHON%
  echo Set KAIROS_ESP32_PYTHON to a Python with Pillow installed.
  exit /b 1
)

"%PYTHON%" "%~dp0esp32-idf-bridge.py" --device "%DEVICE%" --data-dir "%DATA%" %*
