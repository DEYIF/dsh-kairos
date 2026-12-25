"""Isolated USB framing/relay tests. Never open a physical port."""
import json
from pathlib import Path
from queue import Queue, Empty
import sys
import unittest
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import duplex_usb as usb


class Port:
    def __init__(self):
        self.rx = Queue()
        self.tx = []
        self.sent = False
        self.in_waiting = 1
        self.short = False

    def read(self, _):
        try:
            return self.rx.get(timeout=0.02)
        except Empty:
            return b''

    def write(self, data):
        if self.short:
            return 0
        magic, kind, size = usb.HEADER.unpack_from(data)
        body = data[usb.HEADER.size:]
        assert len(body) == size and magic == b'KDU6'
        if kind == usb.PING:
            self.rx.put(usb.packet(usb.PONG, body))
            if not self.sent:
                self.sent = True
                self.rx.put(usb.packet(usb.BINARY, b'unsolicited'))
                self.rx.put(usb.packet(usb.TEXT, json.dumps(dict(type='hello', deviceId='board', transport='usb')).encode()))
                self.rx.put(usb.packet(usb.BINARY, b'opaque'))
        else:
            self.tx.append((kind, body))
        return len(data)


class Socket:
    def __init__(self):
        self.rx = Queue()
        self.sent = []

    def send(self, data):
        self.sent.append(data)
        self.rx.put('ack' if isinstance(data, str) else b'bytes')

    def recv(self, timeout):
        if len(self.sent) == 2 and self.rx.empty():
            raise EOFError()
        try:
            return self.rx.get(timeout=timeout)
        except Empty:
            raise TimeoutError()


class UsbCase(unittest.TestCase):
    def test_identity(self):
        binding = dict(device='board', port='COM92', serial='ABC')
        p = SimpleNamespace(vid=0x303A, pid=0x1001, device='COM92', serial_number='abc')
        self.assertEqual(usb.require_binding(binding, [p]), 'COM92')
        p.serial_number = 'other'
        with self.assertRaises(usb.LinkFault):
            usb.require_binding(binding, [p])
        p.serial_number = 'abc'
        p.device = 'COM93'
        with self.assertRaises(usb.LinkFault):
            usb.require_binding(binding, [p])

    def test_mixed_stream(self):
        entries = [(1, b'{}'), (2, b'KDU6\0\n' * 488), (4, b'A' * 16), (2, b'\x00' * 65535)]
        blob = b'rom\r\nKDU6xx' + b''.join(usb.packet(k, v) for k, v in entries)
        for step in [1, 5, 64, 3000, len(blob)]:
            decoder = usb.Decoder()
            output = [v for i in range(0, len(blob), step) for v in decoder.feed(blob[i:i+step])]
            self.assertEqual(entries, output)
            self.assertEqual(decoder.lost, 11)

    def test_bidirectional(self):
        port, ws = Port(), Socket()
        with self.assertRaises(EOFError):
            usb.relay(port, ws, 'board')
        self.assertEqual(port.tx, [(usb.TEXT, b'ack'), (usb.BINARY, b'bytes')])
        self.assertEqual(ws.sent[1:], [b'opaque'])

    def test_invalid(self):
        port, ws = Port(), Socket()
        with self.assertRaisesRegex(usb.LinkFault, 'unexpected hello'):
            usb.relay(port, ws, 'wrong')
        self.assertEqual(ws.sent, [])
        port.short = True
        with self.assertRaisesRegex(usb.LinkFault, 'incomplete write'):
            usb.relay(port, ws, 'board')


if __name__ == '__main__':
    unittest.main()
