#!/usr/bin/env python3
"""Local bridge for the Kairos minimal ESP-IDF firmware.

The firmware exposes HTTP on the LAN; this process keeps the device-facing
surface on 127.0.0.1 and writes captured artifacts below dataDir.
"""
from __future__ import annotations

import argparse
import io
import json
import os
import subprocess
import threading
import time
import urllib.request
import uuid
import wave
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from PIL import Image

DEFAULT_DATA_DIR = Path(
    os.environ.get("KAIROS_DATA_DIR")
    or (Path(os.environ.get("LOCALAPPDATA", Path.home())) / "Kairos" / "data")
)
DATA_DIR = DEFAULT_DATA_DIR
DEVICE = os.environ.get("KAIROS_DEVICE_URL", "").rstrip("/")


def get_bytes(path: str, timeout: float = 30.0) -> bytes:
    with urllib.request.urlopen(DEVICE + path, timeout=timeout) as response:
        return response.read()


def post_audio(pcm: bytes) -> None:
    request = urllib.request.Request(
        DEVICE + "/audio",
        data=pcm,
        method="POST",
        headers={"Content-Type": "application/octet-stream"},
    )
    with urllib.request.urlopen(request, timeout=30) as response:
        response.read()


def ps_quote(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def synthesize(text: str, output: Path) -> None:
    text_file = output.with_suffix(".txt")
    text_file.write_text(text, encoding="utf-8")
    script = (
        "$ErrorActionPreference='Stop';"
        "$t=[IO.File]::ReadAllText(" + ps_quote(str(text_file)) + ",[Text.Encoding]::UTF8);"
        "Add-Type -AssemblyName System.Speech;"
        "$s=New-Object System.Speech.Synthesis.SpeechSynthesizer;"
        "$fmt=New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000,"
        "[System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen,"
        "[System.Speech.AudioFormat.AudioChannel]::Mono);"
        "$s.SetOutputToWaveFile(" + ps_quote(str(output)) + ",$fmt);"
        "$s.Speak($t);$s.Dispose()"
    )
    result = subprocess.run(
        ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", script],
        capture_output=True,
        text=True,
        timeout=60,
    )
    if result.returncode != 0:
        raise RuntimeError(result.stderr.strip() or result.stdout.strip() or "TTS failed")
    if not output.is_file() or output.stat().st_size == 0:
        raise RuntimeError("TTS produced no audio")


def pcm_from_wav(path: Path) -> bytes:
    with wave.open(str(path), "rb") as wav:
        if wav.getnchannels() != 1 or wav.getsampwidth() != 2:
            raise RuntimeError("expected mono 16-bit TTS wav")
        if wav.getframerate() != 16000:
            raise RuntimeError(f"expected 16k TTS wav, got {wav.getframerate()}")
        return wav.readframes(wav.getnframes())


def grab_image() -> Image.Image:
    return Image.open(io.BytesIO(get_bytes("/snapshot", 10))).convert("RGB")


def save_jpeg(image: Image.Image, path: Path) -> int:
    buffer = io.BytesIO()
    image.save(buffer, format="JPEG", quality=85)
    path.write_bytes(buffer.getvalue())
    return path.stat().st_size


def record_audio(dest: Path, seconds: int = 5) -> dict:
    dest.write_bytes(get_bytes("/record", seconds + 15))
    with wave.open(str(dest), "rb") as wav:
        frames = wav.getnframes()
        rate = wav.getframerate()
    return {
        "path": str(dest),
        "bytes": dest.stat().st_size,
        "audioBytes": max(0, dest.stat().st_size - 44),
        "durationMs": int(round(frames / rate * 1000)) if rate else 0,
        "sampleRate": rate,
    }


class BridgeHandler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        return

    def json(self, code: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            self.json(200, {
                "ok": True,
                "backend": "minimal",
                "device": DEVICE,
                "cameraUrl": DEVICE + "/snapshot",
                "dataDir": str(DATA_DIR),
            })
            return
        if self.path in ("/snapshot", "/camera/snapshot"):
            try:
                image = grab_image()
                path = DATA_DIR / "observations" / (
                    f"camera-{datetime.now().strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:8]}.jpg"
                )
                size = save_jpeg(image, path)
                self.json(200, {"path": str(path), "bytes": size, "contentType": "image/jpeg"})
            except Exception as exc:
                self.json(502, {"error": str(exc)})
            return
        self.json(404, {"error": "not found"})

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or "0")
        body = self.rfile.read(length) if length else b""
        if self.path == "/say":
            try:
                payload = json.loads(body or b"{}")
                text = (payload.get("text") or "").strip()
                if not text:
                    raise ValueError("text is required")
                out = DATA_DIR / "tts" / f"kairos-{uuid.uuid4().hex[:12]}.wav"
                synthesize(text, out)
                pcm = pcm_from_wav(out)
                if len(pcm) > 1024 * 1024:
                    raise ValueError("audio too long for minimal device")
                post_audio(pcm)
                self.json(200, {"ok": True, "audio": str(out), "bytes": len(pcm)})
            except Exception as exc:
                self.json(502, {"error": str(exc)})
            return
        if self.path != "/sense":
            self.json(404, {"error": "not found"})
            return
        session_id = "sense-" + datetime.now().strftime("%Y%m%d-%H%M%S") + "-" + uuid.uuid4().hex[:8]
        directory = DATA_DIR / "perceptions" / session_id
        directory.mkdir(parents=True, exist_ok=True)
        started = datetime.now(timezone.utc).isoformat()
        frames = []
        audio = None
        audio_error = None

        def record():
            nonlocal audio, audio_error
            try:
                audio = record_audio(directory / "audio.wav", 5)
            except Exception as exc:
                audio_error = str(exc)

        thread = threading.Thread(target=record, daemon=True)
        thread.start()
        try:
            for index in range(5):
                image = grab_image()
                path = directory / f"frame-{index}.jpg"
                size = save_jpeg(image, path)
                frames.append({
                    "path": str(path),
                    "bytes": size,
                    "contentType": "image/jpeg",
                    "capturedAt": datetime.now(timezone.utc).isoformat(),
                })
                time.sleep(1)
            status = "ok"
        except Exception as exc:
            status = "partial" if frames else "failed"
            audio_error = audio_error or str(exc)
        thread.join(timeout=10)
        if audio is None:
            status = "partial" if frames else "failed"
        result = {
            "sessionId": session_id,
            "dir": str(directory),
            "startedAt": started,
            "endedAt": datetime.now(timezone.utc).isoformat(),
            "status": status,
            "frames": frames,
            "audio": audio,
        }
        if audio_error:
            result["error"] = audio_error
        self.json(200, result)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--device", required=True, help="http://<esp32-ip>:8080")
    parser.add_argument("--data-dir", default=str(DEFAULT_DATA_DIR))
    parser.add_argument("--port", type=int, default=8790)
    args = parser.parse_args()

    global DEVICE, DATA_DIR
    DEVICE = args.device.rstrip("/")
    DATA_DIR = Path(args.data_dir)
    for name in ("observations", "tts", "perceptions"):
        (DATA_DIR / name).mkdir(parents=True, exist_ok=True)

    ThreadingHTTPServer(("127.0.0.1", args.port), BridgeHandler).serve_forever()


if __name__ == "__main__":
    main()
