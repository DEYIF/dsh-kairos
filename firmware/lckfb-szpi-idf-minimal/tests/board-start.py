"""Compile unmodified board start routines against the C fake HAL, without an ESP or ESP-IDF."""
import os
import re
import subprocess
import sys
from pathlib import Path

root = Path(__file__).resolve().parents[1]
source = Path(sys.argv[1]) if len(sys.argv) > 1 and not sys.argv[1].startswith("--") else root / "main"
out = root / "build" / "board-test"
out.mkdir(parents=True, exist_ok=True)
old = "--reproduce-v4" in sys.argv
usb = "--usb" in sys.argv
hw = (source / "device_hw.c").read_text(encoding="utf-8")
session = (source / "device_session.c").read_text(encoding="utf-8")


def function(body, name):
    match = re.search(r"^(?:static )?(?:bool|void|esp_err_t) " + name +
                      r"\([^;]*?\)\n\{.*?^\}", body, re.M | re.S)
    if not match:
        raise RuntimeError("Missing production routine: " + name)
    return match.group(0)


pins = hw[hw.index("PCA_INPUT ="):hw.index("LCD_WIDTH =")]
functions = ["expander_set", "init_camera", "verify_display_select", "init_display",
             "device_hw_init"]
if not old:
    functions.insert(0, "expander_apply")
    functions.append("device_hw_display")
real = ["enum { " + pins + " };", *(function(hw, name) for name in functions)]
real.append(function(session, "send_bytes_timeout"))
if not old:
    real.append(function(session, "start_local_capture"))
    if not usb:
        real.append(function(session, "wifi_session_lost"))
if usb:
    transport = (source / "device_usb.c").read_text(encoding="utf-8")
    api = (source / "device_usb.h").read_text(encoding="utf-8")
    content = api[api.index("typedef struct"):api.index("esp_err_t device_usb_start")]
    content += transport[transport.index("static device_usb_callbacks_t"):transport.index("static void usb_reader")]
    (out / "usb-routines.h").write_text(content, encoding="utf-8")
(out / "board-routines.h").write_text("\n".join(real), encoding="utf-8")
zig = root / "build" / "compiler" / "ziglang" / "zig.exe"
cc = [str(zig), "cc"] if zig.exists() else [os.getenv("CC", "cc")]
os.environ["ZIG_GLOBAL_CACHE_DIR"] = str(root / "build" / "zig-cache")
os.environ["ZIG_LOCAL_CACHE_DIR"] = str(root / "build" / "local-cache")
exe = out / ("start.exe" if os.name == "nt" else "start")
subprocess.run([*cc, "-std=c11", "-Wall", "-Wextra", "-Werror", "-I", str(out), "-I", str(source),
                "-DKAIROS_USB_SERIAL=" + str(int(usb)),
                "-DV4=" + str(int(old)), str(root / "tests" / "board-start.c"), "-o", str(exe)], check=True)
subprocess.run([str(exe)], check=True)
if usb:
    subprocess.run([*cc, "-std=c11", "-Wall", "-Wextra", "-Werror", "-I", str(out), "-I", str(source),
                    str(root / "tests" / "usb.c"), "-o", str(exe)], check=True)
    subprocess.run([str(exe)], check=True)
