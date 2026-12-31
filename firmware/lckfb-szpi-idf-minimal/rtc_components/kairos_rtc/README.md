# ESP32 WebRTC peer

Run these commands in the ESP-IDF 5.4.5 environment from
`firmware/lckfb-szpi-idf-minimal` with the existing local Wi-Fi configuration.
The preparation step uses Python 3.11, curl, Git and CMake. It needs network
access the first time. Run it before configuring the WebRTC build and avoid
changing its cache while a build is running.

```powershell
python -X utf8 rtc_components/kairos_rtc/prepare.py
idf.py -B build/rtc8b -D KAIROS_WEBRTC=ON -D KAIROS_USB_SERIAL=OFF build
```

USB and Wi-Fi WebSocket builds use their own build directories and skip these
components. The ignored `.cache/` directory holds all external sources and a
private copy of the IDF Mbed TLS wrapper. Recreate it with `prepare.py` after
changing SDK installations. The script leaves the installed IDF untouched.

## Transport

- The board offers a bundled, IPv4 host-only session on the local Wi-Fi network.
  The authenticated WSS connection carries the SDP exchange and lifetime
  signals. It remains open. The peer validates the answer's DTLS fingerprint.
- Opus uses SRTP with 20 ms frames and a 48 kHz RTP clock. The board passes the
  timestamp of each authenticated, reordered packet to the playback handler.
  The application keeps its existing audio processing, privacy switch and
  playback acknowledgements.
- The PC opens two ordered, reliable DCEP channels. `kairos-control` carries
  UTF-8 text commands and binary sensor results in one FIFO, keeping
  `sense.done` behind the data. `kairos-video` carries binary JPEG fragments.
  The board discovers stream IDs by label. Continuous audio has a separate
  send queue and never waits for a complete JPEG.
- Only the owner task polls or destroys the peer. Local stop invalidates the
  session immediately. Clearing media invalidates pending media and retries
  while allowing queued text receipts through. Already transmitted data
  cannot be recalled. The drop counter tracks queue pressure and failed
  sends, excluding media discarded intentionally on privacy changes.

## Source provenance and redistribution

`prepare.py` verifies the SHA-256 of the pinned
[OpenAI live peer](https://github.com/openai/openai-live-esp32/tree/4d7aacd963479d09f14b685946e8e4d0c42b8fa2/packages/peer)
archive and the three archives pinned by its preparation scripts. The
integration uses the upstream ESP-IDF adaptations for libSRTP, usrsctp and
Mbed TLS 3.6.8. The local adapter selects the cache location, exposes the
received RTP timestamp and SCTP message type, and provides binary sends on
the selected stream. It preserves the peer's consent and DTLS/SRTP checks.

OpenAI's peer is Apache-2.0 and includes MIT-licensed libpeer code. libSRTP
and usrsctp retain their BSD notices. Mbed TLS uses its Apache-2.0 option.
When distributing a compiled firmware image, include the license texts and
notices in `.cache/packages/peer/LICENSE`, `LICENSE.libpeer`, `NOTICE` and
`licenses/` together with applicable IDF and other dependency notices.
The upstream `.cache/packages/peer/docs/provenance.md` records the individual
source revisions and modifications.
