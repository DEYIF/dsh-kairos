"""Transport for a bound ESP32-S3 USB Serial/JTAG controller.

Only forward frames to the local authenticated gateway. This process has no
microphone, camera or sound device and never writes media or dialogue to disk.
"""
import argparse
import json
import re
import secrets
import ssl
import struct
import threading
import time
from pathlib import Path

import serial
import serial.tools.list_ports
from websockets.sync.client import connect

MAGIC = b'KDU6'
HEADER = struct.Struct('>4sBH')
TEXT, BINARY, PING, PONG = range(1, 5)


class LinkFault(Exception):
    """Only static error descriptions may reach the diagnostic log."""


def event(name, **values):
    print(json.dumps(dict(at=round(time.time() * 1000), event=name, **values)), flush=True)


def packet(kind, data):
    if not 0 < len(data) <= 65535:
        raise LinkFault('frame length')
    return HEADER.pack(MAGIC, kind, len(data)) + data


class Decoder:
    def __init__(self):
        self.buffer = bytearray()
        self.lost = 0

    def feed(self, data):
        buf = self.buffer
        buf.extend(data)
        while len(buf) >= HEADER.size:
            start = buf.find(MAGIC)
            if start != 0:
                trim = start if start > 0 else len(buf) - len(MAGIC) + 1
                self.lost += trim
                del buf[:trim]
                continue
            _, kind, size = HEADER.unpack_from(buf)
            if size == 0 or kind not in (TEXT, BINARY, PONG) or (kind == PONG and size != 16):
                self.lost += 1
                del buf[:1]
                continue
            end = HEADER.size + size
            if len(buf) < end:
                return
            body = bytes(buf[HEADER.size:end])
            del buf[:end]
            yield kind, body


def require_binding(binding, ports):
    if not re.fullmatch(r'COM[1-9]\d*', binding.get('port', '')):
        raise LinkFault('invalid port')
    if not binding.get('serial') or not binding.get('device'):
        raise LinkFault('missing identity')
    matches = [p for p in ports if p.device == binding['port'] and p.vid == 0x303A and p.pid == 0x1001
               and p.serial_number and p.serial_number.upper() == binding['serial'].upper()]
    if len(matches) != 1:
        raise LinkFault('board unavailable or identity changed')
    return matches[0].device


def open_board(binding):
    name = require_binding(binding, serial.tools.list_ports.comports())
    port = serial.Serial(port=None, baudrate=115200, timeout=0.020, write_timeout=0.35)
    port.dtr = port.rts = False
    port.port = name
    port.open()
    try:
        port.reset_input_buffer()
        return port
    except Exception:
        port.close()
        raise


def relay(port, ws, identity):
    decoder = Decoder()
    nonce = secrets.token_hex(8).encode('ascii')
    done = threading.Event()
    hello = threading.Event()
    faults = []
    last_pong = time.monotonic()
    started = last_pong
    counts = [0, 0, 0, 0, 0]

    def from_board():
        nonlocal last_pong
        paired = False
        try:
            while not done.is_set():
                # Wait only for byte 1. Do not accumulate short audio frames to
                # fill a fixed-size read before releasing them to the gateway.
                data = port.read(min(8192, max(1, port.in_waiting)))
                for kind, payload in decoder.feed(data):
                    if done.is_set():
                        return
                    counts[kind] += 1
                    if kind == PONG:
                        if payload == nonce:
                            paired = True
                            last_pong = time.monotonic()
                        continue
                    if not paired:
                        continue
                    if kind == BINARY:
                        if hello.is_set():
                            ws.send(payload)
                        continue
                    text = payload.decode('utf8')
                    msg = json.loads(text)
                    if msg.get('type') == 'hello':
                        if hello.is_set() or msg.get('deviceId') != identity or msg.get('transport') != 'usb':
                            raise LinkFault('unexpected hello')
                        hello.set()
                        event('board.hello', display=msg.get('display') is True, on=msg.get('autonomous') is True)
                    if hello.is_set():
                        ws.send(text)
        except Exception as exc:
            faults.append(exc)
        finally:
            done.set()

    def write(kind, body):
        raw = packet(kind, body)
        if port.write(raw) != len(raw):
            raise LinkFault('incomplete write')

    thread = threading.Thread(target=from_board, daemon=True)
    thread.start()
    next_ping = next_stats = started
    try:
        while not done.is_set():
            now = time.monotonic()
            if now - last_pong > 2.25 or (not hello.is_set() and now - started > 3.5):
                raise LinkFault('board timeout')
            if now >= next_ping:
                write(PING, nonce)
                next_ping = now + 0.5
            if now >= next_stats + 15:
                event('usb.metrics', text=counts[TEXT], binary=counts[BINARY],
                      pongs=counts[PONG], discardedBytes=decoder.lost)
                next_stats = now
            try:
                frame = ws.recv(timeout=0.05)
            except TimeoutError:
                continue
            if not hello.is_set():
                raise LinkFault('command before hello')
            body = frame.encode('utf8') if isinstance(frame, str) else frame
            if len(body) > 8192:
                raise LinkFault('command too large')
            write(TEXT if isinstance(frame, str) else BINARY, body)
        if faults:
            raise faults[0]
    finally:
        done.set()
        thread.join(timeout=0.6)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--binding', required=True, type=Path)
    parser.add_argument('--cert', required=True, type=Path)
    parser.add_argument('--token-file', required=True, type=Path)
    parser.add_argument('--ws-port', required=True, type=int)
    args = parser.parse_args()
    binding = json.loads(args.binding.read_text(encoding='utf-8-sig'))
    tls = ssl.create_default_context(cafile=str(args.cert))
    token = args.token_file.read_text(encoding='utf8').strip()
    if not token or not 0 < args.ws_port < 65536:
        raise LinkFault('incorrect gateway configuration')
    url = f'wss://127.0.0.1:{args.ws_port}/device'
    event('relay.start')
    last = None
    while True:
        try:
            with open_board(binding) as board:
                with connect(url, ssl=tls, proxy=None, compression=None, open_timeout=3, close_timeout=1,
                             additional_headers={'Authorization': 'Bearer ' + token}, max_size=8192,
                             max_queue=32, ping_interval=None) as ws:
                    last = None
                    relay(board, ws, binding['device'])
        except Exception as exc:
            reason = str(exc) if isinstance(exc, LinkFault) else type(exc).__name__
            if reason != last:
                event('relay.offline', reason=reason)
                last = reason
            time.sleep(1)


if __name__ == '__main__':
    main()
