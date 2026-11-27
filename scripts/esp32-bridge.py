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
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import unquote, urlparse

DEFAULT_PORT = 8790
DEFAULT_DEVICE = "kairos-szpi.local"
DEFAULT_API_PORT = 6053
MAX_BODY = 64 * 1024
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


class Bridge:
    def __init__(self, args: argparse.Namespace) -> None:
        self.args = args
        self.tts_dir = Path(args.tts_dir).resolve()
        self.tts_dir.mkdir(parents=True, exist_ok=True)
        self.device_host = resolve_device(args.device)
        if args.public_url:
            self.public_url = args.public_url.rstrip("/")
        else:
            self.public_url = f"http://{local_ip_for(self.device_host)}:{args.port}"
        self.psk = args.psk or psk_from_file(args.psk_file)
        self.lock = threading.Lock()

    def health(self) -> dict[str, Any]:
        return {
            "ok": True,
            "device": self.args.device,
            "deviceHost": self.device_host,
            "apiPort": self.args.api_port,
            "dryRun": bool(self.args.dry_run),
            "ttsDir": str(self.tts_dir),
            "publicUrl": self.public_url,
            "hasPsk": self.psk is not None,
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
        self._json(HTTPStatus.OK, {"service": "kairos-esp32", "endpoints": ["/health", "/say", "/display"]})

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
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    Bridge.args = args  # type: ignore[attr-defined]
    Handler.bridge = Bridge(args)
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    print(json.dumps(Handler.bridge.health(), ensure_ascii=False), flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
