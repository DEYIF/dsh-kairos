#!/usr/bin/env python3
r"""Kairos ESP32 bridge: turn a notification into speech and a display line.

The bridge is deliberately small. It accepts a JSON request from the Kairos
`kairos-esp32` Channel, renders a WAV with Windows SAPI, exposes that WAV over
HTTP, and tells the ESPHome device to play it through its `media_player`.
It can also update the device's `display_text` text entity.

Run it with the ESPHome virtualenv (it already contains aioesphomeapi):

    E:\dsh-kairos-state\esphome-venv\Scripts\python.exe \
      E:\dsh-kairos\scripts\esp32-bridge.py \
      --device kairos-szpi.local \
      --psk-file E:\dsh-kairos\firmware\lckfb-szpi-esp32s3\secrets.yaml

The PSK file is optional. If the device API is not encrypted, omit it.
`--dry-run` exercises the HTTP/TTS path without contacting a device.
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
import re
import socket
import subprocess
import sys
import threading
import time
import wave
from datetime import datetime, timezone
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.error import URLError
from urllib.parse import unquote, urlparse
from urllib.request import Request, urlopen

DEFAULT_PORT = 8790
DEFAULT_DEVICE = "kairos-szpi.local"
DEFAULT_API_PORT = 6053
DEFAULT_KAIROS_URL = "http://127.0.0.1:3083"
MAX_BODY = 64 * 1024
UI_RETRY_SECONDS = 5
POWERSHELL = os.environ.get(
    "KAIROS_POWERSHELL",
    r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe",
)


def local_ip() -> str:
    """Best-effort LAN address for the URL the ESP32 must fetch."""
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.connect(("8.8.8.8", 80))
        address = sock.getsockname()[0]
        sock.close()
        return address
    except OSError:
        return "127.0.0.1"


def local_ip_for(destination: str) -> str:
    """Pick the host address on the interface that can reach the device."""
    try:
        socket.inet_aton(destination)
    except OSError:
        return local_ip()
    try:
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.connect((destination, 9))
        address = sock.getsockname()[0]
        sock.close()
        return address
    except OSError:
        return local_ip()


def resolve_device(device: str) -> str:
    """Resolve an ESPHome .local name before using it for API + URL routing."""
    if not device.endswith(".local"):
        return device
    hostname = device[: -len(".local")]
    service = f"{hostname}._esphomelib._tcp.local."
    try:
        from zeroconf import Zeroconf

        zeroconf = Zeroconf()
        try:
            info = zeroconf.get_service_info(
                "_esphomelib._tcp.local.", service, timeout=3000
            )
        finally:
            zeroconf.close()
        if info:
            addresses = info.parsed_scoped_addresses()
            if addresses:
                return addresses[0]
    except Exception:
        pass
    return device


def ps_quote(value: str) -> str:
    return "'" + value.replace("'", "''") + "'"


def psk_from_file(path: str | None) -> str | None:
    if not path:
        return None
    text = Path(path).read_text(encoding="utf-8")
    match = re.search(r"^esp32_api_psk:\s*[\"']?([^\"'\s]+)", text, re.MULTILINE)
    if not match:
        match = re.search(r"^api_encryption_key:\s*[\"']?([^\"'\s]+)", text, re.MULTILINE)
    return match.group(1) if match else None


def synthesize(text: str, output: Path) -> None:
    """Render Chinese text through the Windows SAPI voice installed on this host."""
    text_file = output.with_suffix(".txt")
    text_file.write_text(text, encoding="utf-8")
    script = (
        "$ErrorActionPreference='Stop';"
        f"$t=[IO.File]::ReadAllText({ps_quote(str(text_file))},[Text.Encoding]::UTF8);"
        "Add-Type -AssemblyName System.Speech;"
        "$s=New-Object System.Speech.Synthesis.SpeechSynthesizer;"
        f"$s.SetOutputToWaveFile({ps_quote(str(output))});"
        "$s.Speak($t);$s.Dispose()"
    )
    result = subprocess.run(
        [POWERSHELL, "-NoProfile", "-NonInteractive", "-Command", script],
        capture_output=True,
        text=True,
        timeout=60,
    )
    if result.returncode != 0:
        raise RuntimeError(f"TTS failed: {result.stderr.strip() or result.stdout.strip()}")
    if not output.is_file() or output.stat().st_size == 0:
        raise RuntimeError("TTS produced no audio")


def announce(
    host: str,
    port: int,
    psk: str | None,
    text: str,
    media_url: str,
) -> None:
    from aioesphomeapi import APIClient, MediaPlayerInfo, TextInfo

    async def run() -> None:
        client = APIClient(host, port, None, noise_psk=psk or None)
        await client.connect(login=False)
        try:
            entities, _services = await client.list_entities_services()
            player = next(
                (
                    entity
                    for entity in entities
                    if isinstance(entity, MediaPlayerInfo)
                    and (
                        entity.object_id == "kairos_player"
                        or "Kairos Speaker" in (entity.name or "")
                    )
                ),
                None,
            )
            if player is None:
                raise RuntimeError("ESPHome media_player 'kairos_player' was not found")
            text_entity = next(
                (
                    entity
                    for entity in entities
                    if isinstance(entity, TextInfo)
                    and (entity.object_id == "display_text" or entity.name == "Display Text")
                ),
                None,
            )
            if text_entity is not None:
                client.text_command(text_entity.key, text)
            client.media_player_command(
                player.key,
                media_url=media_url,
                announcement=True,
            )
            await asyncio.sleep(1.5)
        finally:
            await client.disconnect()

    asyncio.run(run())


class UiListener(threading.Thread):
    """Keep one ESPHome API subscription open so the device can push UI events."""

    def __init__(self, bridge: "Bridge") -> None:
        super().__init__(name="kairos-esp32-ui", daemon=True)
        self.bridge = bridge
        self.loop: asyncio.AbstractEventLoop | None = None
        self.stop_event: asyncio.Event | None = None
        self.text_sensor_key: int | None = None
        self.touch_sensor_key: int | None = None

    def stop(self) -> None:
        loop = self.loop
        event = self.stop_event
        if loop is not None and event is not None:
            loop.call_soon_threadsafe(event.set)

    def _post_action(self, action: str) -> None:
        url = self.bridge.args.kairos_url.rstrip("/") + "/kairos/api/esp32/event"
        body = json.dumps({"action": action}, ensure_ascii=False).encode("utf-8")
        request = Request(
            url,
            data=body,
            headers={"content-type": "application/json; charset=utf-8"},
            method="POST",
        )
        try:
            with urlopen(request, timeout=10) as response:
                response.read()
            self.bridge.mark_ui_event(action)
        except (OSError, URLError) as error:
            self.bridge.mark_ui_error(f"event POST failed: {type(error).__name__}: {error}")

    def _on_state(self, state: Any) -> None:
        from aioesphomeapi import TextSensorState

        if not isinstance(state, TextSensorState):
            return
        if self.touch_sensor_key is not None and state.key == self.touch_sensor_key:
            self.bridge.mark_touch(state.state.strip())
            return
        if self.text_sensor_key is None or state.key != self.text_sensor_key:
            return
        action = state.state.strip()
        if not action:
            return
        self.bridge.mark_ui_event(action)
        asyncio.create_task(asyncio.to_thread(self._post_action, action))

    async def _run(self) -> None:
        from aioesphomeapi import APIClient, TextSensorInfo

        self.loop = asyncio.get_running_loop()
        self.stop_event = asyncio.Event()
        while not self.stop_event.is_set():
            client: APIClient | None = None
            disconnected = asyncio.Event()
            try:
                client = APIClient(
                    self.bridge.device_host,
                    self.bridge.args.api_port,
                    None,
                    noise_psk=self.bridge.psk or None,
                )
                await client.connect(
                    login=False,
                    on_stop=disconnected.set,
                )
                entities, _services = await client.list_entities_services()
                sensor = next(
                    (
                        entity
                        for entity in entities
                        if isinstance(entity, TextSensorInfo)
                        and (
                            entity.object_id == "ui_action"
                            or entity.name == "UI Action"
                        )
                    ),
                    None,
                )
                if sensor is None:
                    raise RuntimeError("ESPHome text_sensor 'ui_action' was not found")
                self.text_sensor_key = sensor.key
                touch_sensor = next(
                    (
                        entity
                        for entity in entities
                        if isinstance(entity, TextSensorInfo)
                        and (
                            entity.object_id == "last_touch"
                            or entity.name == "Last touch"
                        )
                    ),
                    None,
                )
                self.touch_sensor_key = touch_sensor.key if touch_sensor is not None else None
                client.subscribe_states(self._on_state)
                self.bridge.mark_ui_connected(True)
                sys.stderr.write("[esp32-bridge] ui listener connected\n")
                stop_task = asyncio.create_task(self.stop_event.wait())
                disconnect_task = asyncio.create_task(disconnected.wait())
                try:
                    await asyncio.wait(
                        (stop_task, disconnect_task),
                        return_when=asyncio.FIRST_COMPLETED,
                    )
                finally:
                    for task in (stop_task, disconnect_task):
                        if not task.done():
                            task.cancel()
                if disconnected.is_set() and not self.stop_event.is_set():
                    raise RuntimeError("ESPHome API connection closed")
            except Exception as error:  # noqa: BLE001 - a disconnected device is normal
                self.bridge.mark_ui_error(f"{type(error).__name__}: {error}")
            finally:
                self.bridge.mark_ui_connected(False)
                if client is not None:
                    try:
                        await client.disconnect()
                    except Exception:  # noqa: BLE001
                        pass
            if not self.stop_event.is_set():
                await asyncio.sleep(UI_RETRY_SECONDS)

    def run(self) -> None:
        asyncio.run(self._run())


class Bridge:
    def __init__(self, args: argparse.Namespace) -> None:
        self.args = args
        self.tts_dir = Path(args.tts_dir).resolve()
        self.tts_dir.mkdir(parents=True, exist_ok=True)
        self.observations_dir = self.tts_dir.parent / "observations"
        self.observations_dir.mkdir(parents=True, exist_ok=True)
        self.voice_dir = self.tts_dir.parent / "voice"
        self.voice_dir.mkdir(parents=True, exist_ok=True)
        self.perceptions_dir = self.tts_dir.parent / "perceptions"
        self.perceptions_dir.mkdir(parents=True, exist_ok=True)
        self.device_host = resolve_device(args.device)
        if args.public_url:
            self.public_url = args.public_url.rstrip("/")
        else:
            self.public_url = f"http://{local_ip_for(self.device_host)}:{args.port}"
        self.psk = args.psk or psk_from_file(args.psk_file)
        self.lock = threading.Lock()
        self.ui_lock = threading.Lock()
        self.ui_connected = False
        self.ui_last_action: str | None = None
        self.ui_last_action_at: float | None = None
        self.ui_last_error: str | None = None
        self.camera_last_bytes = 0
        self.camera_last_at: float | None = None
        self.camera_likely_blank = False
        self.touch_last: str | None = None
        self.touch_last_at: float | None = None

    def mark_ui_connected(self, connected: bool) -> None:
        with self.ui_lock:
            self.ui_connected = connected

    def mark_ui_event(self, action: str) -> None:
        with self.ui_lock:
            self.ui_last_action = action
            self.ui_last_action_at = time.time()

    def mark_touch(self, point: str) -> None:
        if not point:
            return
        with self.ui_lock:
            self.touch_last = point
            self.touch_last_at = time.time()

    def mark_ui_error(self, error: str) -> None:
        with self.ui_lock:
            self.ui_last_error = error

    def health(self) -> dict[str, Any]:
        with self.ui_lock:
            ui = {
                "connected": self.ui_connected,
                "lastAction": self.ui_last_action,
                "lastActionAt": self.ui_last_action_at,
                "lastError": self.ui_last_error,
            }
        return {
            "ok": True,
            "device": self.args.device,
            "deviceHost": self.device_host,
            "apiPort": self.args.api_port,
            "dryRun": bool(self.args.dry_run),
            "ttsDir": str(self.tts_dir),
            "voiceDir": str(self.voice_dir),
            "perceptionsDir": str(self.perceptions_dir),
            "publicUrl": self.public_url,
            "hasPsk": self.psk is not None,
            "kairosUrl": self.args.kairos_url,
            "cameraUrl": f"http://{self.device_host}:8081/",
            "camera": {
                "lastBytes": self.camera_last_bytes,
                "lastSnapshotAt": self.camera_last_at,
                "likelyBlank": self.camera_likely_blank,
                "hint": "检查镜头盖/保护膜、排线和环境光" if self.camera_likely_blank else None,
            },
            "ui": ui,
            "touch": {
                "last": self.touch_last,
                "lastAt": self.touch_last_at,
            },
        }

    def _name_for(self, text: str, ident: str) -> str:
        digest = hashlib.sha1(f"{ident}\0{text}".encode("utf-8")).hexdigest()[:24]
        return f"kairos-{digest}.wav"

    def say(self, payload: dict[str, Any]) -> dict[str, Any]:
        text = payload.get("text")
        if not isinstance(text, str) or not text.strip():
            raise ValueError("text is required")
        text = text.strip()
        if len(text) > 4000:
            raise ValueError("text is too long")
        ident = str(payload.get("id") or hashlib.sha1(text.encode()).hexdigest()[:12])
        display = payload.get("display")
        if not isinstance(display, str) or not display.strip():
            display = text[:120]
        display = display.strip()[:160]
        name = self._name_for(text, ident)
        output = self.tts_dir / name
        with self.lock:
            if not output.is_file():
                synthesize(text, output)
        media_url = f"{self.public_url}/tts/{name}"
        if self.args.dry_run:
            return {
                "ok": True,
                "dryRun": True,
                "mediaUrl": media_url,
                "ttsFile": str(output),
                "display": display,
            }
        announce(
            self.device_host,
            self.args.api_port,
            self.psk,
            display,
            media_url,
        )
        return {
            "ok": True,
            "mediaUrl": media_url,
            "ttsFile": str(output),
            "display": display,
        }

    def _camera_frame(self) -> tuple[bytes, str]:
        url = f"http://{self.device_host}:8081/"
        try:
            with urlopen(url, timeout=10) as response:
                data = response.read(4 * 1024 * 1024)
                content_type = response.headers.get("content-type", "")
        except (OSError, URLError) as error:
            raise RuntimeError(f"camera snapshot failed: {type(error).__name__}: {error}") from error
        if not data or not content_type.startswith("image/"):
            raise RuntimeError(f"camera snapshot returned {content_type or 'unknown content type'}")
        return data, content_type

    def snapshot(self, payload: dict[str, Any]) -> dict[str, Any]:
        """Fetch one JPEG from the ESP32 camera's snapshot-only web server."""
        del payload
        data, content_type = self._camera_frame()
        stamp = time.strftime("%Y%m%d-%H%M%S", time.localtime())
        output = self.observations_dir / f"camera-{stamp}-{hashlib.sha1(data).hexdigest()[:8]}.jpg"
        output.write_bytes(data)
        # The GC0308 returns a nearly uniform dark JPEG (~1.8 KB) when the lens is covered or the
        # sensor has no usable light. This is a diagnostic hint, not a substitute for looking at it.
        likely_blank = len(data) < 5000
        self.camera_last_bytes = len(data)
        self.camera_last_at = time.time()
        self.camera_likely_blank = likely_blank
        return {
            "ok": True,
            "path": str(output),
            "bytes": len(data),
            "contentType": content_type,
            "likelyBlank": likely_blank,
            "hint": "检查镜头盖/保护膜、排线和环境光" if likely_blank else None,
        }

    def _capture_audio(
        self,
        candidates: list[tuple[str, str]],
        max_bytes: int = 2 * 1024 * 1024,
    ) -> bytes:
        from aioesphomeapi import APIClient, ButtonInfo

        audio = bytearray()
        started = asyncio.Event()
        stopped = asyncio.Event()

        async def run() -> None:
            client = APIClient(
                self.device_host,
                self.args.api_port,
                None,
                noise_psk=self.psk or None,
            )
            await client.connect(login=False)
            try:
                entities, _services = await client.list_entities_services()
                button = next(
                    (
                        entity
                        for entity in entities
                        if isinstance(entity, ButtonInfo)
                        and any(
                            entity.object_id == object_id or entity.name == name
                            for object_id, name in candidates
                        )
                    ),
                    None,
                )
                if button is None:
                    raise RuntimeError(f"ESPHome voice button was not found: {candidates}")

                async def handle_start(
                    conversation_id: str,
                    flags: int,
                    settings: Any,
                    wake_word_phrase: str | None,
                ) -> int | None:
                    del conversation_id, flags, settings, wake_word_phrase
                    started.set()
                    return 0

                async def handle_stop(finished: bool) -> None:
                    del finished
                    stopped.set()

                async def handle_audio(data: bytes, data2: bytes | None) -> None:
                    del data2
                    if len(audio) + len(data) > max_bytes:
                        raise RuntimeError("voice capture exceeded the bridge limit")
                    audio.extend(data)

                unsubscribe = client.subscribe_voice_assistant(
                    handle_start=handle_start,
                    handle_stop=handle_stop,
                    handle_audio=handle_audio,
                )
                try:
                    client.button_command(button.key)
                    await asyncio.wait_for(started.wait(), timeout=5)
                    await asyncio.wait_for(stopped.wait(), timeout=20)
                finally:
                    unsubscribe()
            finally:
                await client.disconnect()

        asyncio.run(run())
        if len(audio) < 2:
            raise RuntimeError("voice assistant returned no audio")
        if len(audio) % 2:
            del audio[-1]
        return bytes(audio)

    def listen(self, payload: dict[str, Any]) -> dict[str, Any]:
        """Ask the device to record one short utterance and persist it as WAV."""
        del payload
        if self.args.dry_run:
            return {
                "ok": True,
                "dryRun": True,
                "message": "dry-run does not capture audio",
                "voiceDir": str(self.voice_dir),
            }
        audio = self._capture_audio([
            ("listen_voice_button", "Listen voice 8s"),
        ])
        stamp = time.strftime("%Y%m%d-%H%M%S", time.localtime())
        output = self.voice_dir / f"listen-{stamp}-{hashlib.sha1(audio).hexdigest()[:8]}.wav"
        with wave.open(str(output), "wb") as handle:
            handle.setnchannels(1)
            handle.setsampwidth(2)
            handle.setframerate(16000)
            handle.writeframes(audio)
        return {
            "ok": True,
            "path": str(output),
            "bytes": output.stat().st_size,
            "audioBytes": len(audio),
            "durationMs": round(len(audio) / 2 / 16000 * 1000),
            "sampleRate": 16000,
        }

    def sense(self, payload: dict[str, Any]) -> dict[str, Any]:
        """Capture one bounded session: five frames at 1 fps plus one 5-second audio clip."""
        del payload
        if self.args.dry_run:
            return {
                "ok": True,
                "dryRun": True,
                "message": "dry-run does not capture a perception session",
            }

        started = datetime.now(timezone.utc)
        stamp = started.strftime("%Y%m%d-%H%M%S")
        session_id = f"sense-{stamp}-{hashlib.sha1(str(time.time_ns()).encode()).hexdigest()[:8]}"
        session_dir = self.perceptions_dir / session_id
        session_dir.mkdir(parents=True, exist_ok=False)

        frames: list[dict[str, Any]] = []
        camera_error: str | None = None
        audio_result: dict[str, Any] = {}
        audio_error: str | None = None

        def capture_audio() -> None:
            try:
                audio_result["raw"] = self._capture_audio([
                    ("sense_voice_button", "Sense voice 5s"),
                    ("listen_voice_button", "Listen voice 8s"),
                ])
            except Exception as error:  # noqa: BLE001 - camera may still be useful without audio
                audio_result["error"] = f"{type(error).__name__}: {error}"

        audio_thread = threading.Thread(target=capture_audio, name="kairos-sense-audio", daemon=True)
        audio_thread.start()

        for index in range(5):
            captured_at = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
            try:
                data, content_type = self._camera_frame()
                path = session_dir / f"frame-{index + 1}.jpg"
                path.write_bytes(data)
                likely_blank = len(data) < 5000
                frames.append({
                    "path": str(path),
                    "bytes": len(data),
                    "contentType": content_type,
                    "capturedAt": captured_at,
                    "likelyBlank": likely_blank,
                })
            except Exception as error:  # noqa: BLE001 - one bad frame should not abort the session
                camera_error = f"{type(error).__name__}: {error}"
            if index < 4:
                time.sleep(1)

        audio_thread.join(timeout=12)
        if audio_thread.is_alive():
            audio_error = "audio capture did not finish before the session deadline"
        if "error" in audio_result:
            audio_error = str(audio_result["error"])
        audio: dict[str, Any] | None = None
        raw_audio = audio_result.get("raw")
        if isinstance(raw_audio, bytes) and len(raw_audio) > 0:
            # A fallback 8-second button may have produced extra audio; keep the requested 5 seconds.
            max_audio = 16000 * 2 * 5
            raw_audio = raw_audio[:max_audio]
            audio_path = session_dir / "audio.wav"
            with wave.open(str(audio_path), "wb") as handle:
                handle.setnchannels(1)
                handle.setsampwidth(2)
                handle.setframerate(16000)
                handle.writeframes(raw_audio)
            audio = {
                "path": str(audio_path),
                "bytes": audio_path.stat().st_size,
                "audioBytes": len(raw_audio),
                "durationMs": round(len(raw_audio) / 2 / 16000 * 1000),
                "sampleRate": 16000,
            }

        ended = datetime.now(timezone.utc)
        visible = [frame for frame in frames if not frame["likelyBlank"]]
        if visible and audio is not None:
            status = "ok"
        elif visible or audio is not None:
            status = "partial"
        else:
            status = "no_content"
        return {
            "ok": True,
            "sessionId": session_id,
            "dir": str(session_dir),
            "startedAt": started.isoformat().replace("+00:00", "Z"),
            "endedAt": ended.isoformat().replace("+00:00", "Z"),
            "status": status,
            "frames": frames,
            "audio": audio,
            "error": "; ".join(error for error in (camera_error, audio_error) if error) or None,
        }

    def display(self, payload: dict[str, Any]) -> dict[str, Any]:
        text = payload.get("text")
        if not isinstance(text, str) or not text.strip():
            raise ValueError("text is required")
        text = text.strip()[:160]
        if self.args.dry_run:
            return {"ok": True, "dryRun": True, "display": text}
        from aioesphomeapi import APIClient, TextInfo

        async def run() -> None:
            client = APIClient(self.device_host, self.args.api_port, None, noise_psk=self.psk or None)
            await client.connect(login=False)
            try:
                entities, _services = await client.list_entities_services()
                entity = next(
                    (
                        item
                        for item in entities
                        if isinstance(item, TextInfo)
                        and (item.object_id == "display_text" or item.name == "Display Text")
                    ),
                    None,
                )
                if entity is None:
                    raise RuntimeError("ESPHome text entity 'display_text' was not found")
                client.text_command(entity.key, text)
            finally:
                await client.disconnect()

        asyncio.run(run())
        return {"ok": True, "display": text}


class Handler(BaseHTTPRequestHandler):
    server_version = "KairosESP32/1.0"
    bridge: Bridge

    def log_message(self, fmt: str, *args: object) -> None:
        sys.stderr.write("[esp32-bridge] " + (fmt % args) + "\n")

    def _json(self, status: int, value: dict[str, Any]) -> None:
        body = json.dumps(value, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _body(self) -> dict[str, Any]:
        length = int(self.headers.get("content-length", "0"))
        if length <= 0 or length > MAX_BODY:
            raise ValueError("invalid body length")
        raw = self.rfile.read(length)
        value = json.loads(raw)
        if not isinstance(value, dict):
            raise ValueError("body must be an object")
        return value

    def _authorized(self) -> bool:
        token = self.bridge.args.token
        return not token or self.headers.get("x-kairos-token") == token

    def do_GET(self) -> None:  # noqa: N802
        path = urlparse(self.path).path
        if path == "/health":
            self._json(HTTPStatus.OK, self.bridge.health())
            return
        if path.startswith("/tts/"):
            name = Path(unquote(path[len("/tts/"):])).name
            if not re.fullmatch(r"kairos-[0-9a-f]{24}\.wav", name):
                self._json(HTTPStatus.NOT_FOUND, {"error": "not found"})
                return
            file = self.bridge.tts_dir / name
            if not file.is_file():
                self._json(HTTPStatus.NOT_FOUND, {"error": "not found"})
                return
            data = file.read_bytes()
            self.send_response(HTTPStatus.OK)
            self.send_header("content-type", "audio/wav")
            self.send_header("content-length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        self._json(HTTPStatus.OK, {"service": "kairos-esp32", "endpoints": ["/health", "/say", "/display", "/camera/snapshot", "/listen", "/sense"]})

    def do_POST(self) -> None:  # noqa: N802
        path = urlparse(self.path).path
        if not self._authorized():
            self._json(HTTPStatus.FORBIDDEN, {"error": "forbidden"})
            return
        try:
            payload = self._body()
            if path == "/say":
                value = self.bridge.say(payload)
            elif path == "/display":
                value = self.bridge.display(payload)
            elif path == "/camera/snapshot":
                value = self.bridge.snapshot(payload)
            elif path == "/listen":
                value = self.bridge.listen(payload)
            elif path == "/sense":
                value = self.bridge.sense(payload)
            else:
                self._json(HTTPStatus.NOT_FOUND, {"error": "not found"})
                return
            self._json(HTTPStatus.OK, value)
        except ValueError as error:
            self._json(HTTPStatus.BAD_REQUEST, {"error": str(error)})
        except Exception as error:  # noqa: BLE001 - surface bridge-side failures to Kairos
            self._json(HTTPStatus.BAD_GATEWAY, {"error": f"{type(error).__name__}: {error}"})


def main() -> None:
    parser = argparse.ArgumentParser(description="Kairos ESP32 speaker/display bridge")
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--device", default=DEFAULT_DEVICE)
    parser.add_argument("--api-port", type=int, default=DEFAULT_API_PORT)
    parser.add_argument("--psk", default=os.environ.get("KAIROS_ESP32_PSK"))
    parser.add_argument("--psk-file", default=None)
    parser.add_argument("--public-url", default=os.environ.get("KAIROS_ESP32_PUBLIC_URL"))
    parser.add_argument("--tts-dir", default=str(Path(os.environ.get("KAIROS_STATE_DIR", ".")) / "tts"))
    parser.add_argument("--token", default=os.environ.get("KAIROS_ESP32_TOKEN"))
    parser.add_argument("--kairos-url", default=os.environ.get("KAIROS_URL", DEFAULT_KAIROS_URL))
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    Bridge.args = args  # type: ignore[attr-defined]
    Handler.bridge = Bridge(args)
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    listener = None if args.dry_run else UiListener(Handler.bridge)
    if listener is not None:
        listener.start()
    print(json.dumps(Handler.bridge.health(), ensure_ascii=False), flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        if listener is not None:
            listener.stop()
        server.server_close()


if __name__ == "__main__":
    main()
