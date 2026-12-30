"""Prepare the pinned ESP32 WebRTC peer without changing the ESP-IDF checkout."""

import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile

ROOT = Path(__file__).resolve().parent
CACHE = ROOT / ".cache"
DEPS = CACHE / "deps"
REV = "4d7aacd963479d09f14b685946e8e4d0c42b8fa2"
SHA256 = "a06f1a531fe8cb12b379f697931cdb400d671ea070b8b5d4d6849dae79805a81"


def extract(url, filename, sha, dest, paths=()):
    archive = CACHE / filename
    if not archive.exists() or hashlib.sha256(archive.read_bytes()).hexdigest() != sha:
        subprocess.run(["curl", "--fail", "--location", "--retry", "3",
                        "--output", str(archive), url], check=True)
    if hashlib.sha256(archive.read_bytes()).hexdigest() != sha:
        raise ValueError(f"SHA-256 mismatch for {filename}")
    # IDF's Windows Python can predate tarfile's data filter. Never extract
    # links, filesystem metadata or paths outside the destination.
    with tarfile.open(archive) as source:
        for member in source:
            if not member.isfile():
                continue
            rel = member.name.split("/", 1)[1]
            if paths and not rel.startswith(paths):
                continue
            target = (dest / rel).resolve()
            if not target.is_relative_to(dest):
                raise ValueError("Unexpected archive member path")
            target.parent.mkdir(parents=True, exist_ok=True)
            with source.extractfile(member) as src, target.open("wb") as out:
                shutil.copyfileobj(src, out)


def adapt_peer():
    # Keep the integration surface small and fail hard if upstream changes.
    def change(file, old, new):
        path = CACHE / file
        text = path.read_text(encoding="utf-8")
        if text.count(old) != 1:
            raise ValueError(f"Unexpected {file} in {REV}")
        notice = ("# Kairos local dependency paths\n" if file.endswith(".txt")
                  else "/* Modified by Kairos for RTP timestamps and SCTP message types. */\n")
        path.write_text(notice + text.replace(old, new), encoding="utf-8", newline="\n")

    change("components/live_peer/CMakeLists.txt", 'set(deps "$ENV{LIVE_PEER_DEPS_DIR}")',
           'set(deps "${CMAKE_CURRENT_LIST_DIR}/../../deps")')
    peer = "packages/peer/"
    change(peer + "src/rtp.h", "struct RtpDecoder {",
           "struct RtpDecoder {\n  uint32_t received_timestamp;")
    change(peer + "src/rtp.c", "  if (length && d->on_packet)",
           "  d->received_timestamp = wire_u32(p + 4);\n  if (length && d->on_packet)")
    change(peer + "src/sctp.h", "typedef struct Sctp {",
           "typedef struct Sctp {\n  int received_binary;")
    change(peer + "src/sctp.c", "  if (s->onmessage)",
           "  s->received_binary = ppid == PPID_BINARY || ppid == PPID_BINARY_EMPTY;\n"
           "  if (s->onmessage)")
    change(peer + "include/peer_connection.h", "typedef struct PeerConnection PeerConnection;",
           """typedef struct PeerConnection PeerConnection;
uint32_t peer_connection_received_timestamp(PeerConnection *);
int peer_connection_received_binary(PeerConnection *);
int peer_connection_send_binary_sid(PeerConnection *, char *, size_t, uint16_t);""")
    with (CACHE / peer / "src/peer_connection.c").open("a", encoding="utf-8", newline="\n") as out:
        out.write("""
/* Modified by Kairos. Called from the peer owner task only. */
uint32_t peer_connection_received_timestamp(PeerConnection *pc) {
  return pc->decoder.received_timestamp;
}
int peer_connection_received_binary(PeerConnection *pc) {
  return pc->sctp.received_binary;
}
int peer_connection_send_binary_sid(PeerConnection *pc, char *message, size_t n, uint16_t sid) {
  if (!pc || pc->state != PEER_CONNECTION_CONNECTED || !agent_has_consent(&pc->agent))
    return -1;
  return sctp_outgoing_data(&pc->sctp, message, n, PPID_BINARY, sid);
}
""")


def prepare():
    idf = Path(os.environ["IDF_PATH"]).resolve()
    wrapper = idf / "components/mbedtls"
    CACHE.mkdir(exist_ok=True)
    marker = CACHE / ".prepared"
    version = hashlib.sha256(Path(__file__).read_bytes() + str(idf).encode() +
                             (wrapper / "CMakeLists.txt").read_bytes()).hexdigest()
    if marker.exists() and marker.read_text() == version and all(path.is_file() for path in (
            CACHE / "components/live_peer/CMakeLists.txt", DEPS / "mbedtls/mbedtls/library/ssl_tls.c",
            DEPS / "srtp/include/srtp.h", DEPS / "usrsctp/usrsctplib/usrsctp.h")):
        return
    marker.write_text("")
    extract(f"https://codeload.github.com/openai/openai-live-esp32/tar.gz/{REV}",
            "openai.tgz", SHA256, CACHE,
            ("LICENSE", "NOTICE", "components/live_peer/", "packages/peer/",
             "tools/prepare_mbedtls.py", "tools/prepare_peer.py"))
    adapt_peer()
    sys.path.insert(0, str(CACHE / "tools"))
    from prepare_mbedtls import PATCHES, RELEASES
    from prepare_peer import PINS, prepare_sctp_srtp

    for name, (repo, commit, digest) in PINS.items():
        extract(f"https://codeload.github.com/{repo}/tar.gz/{commit}",
                f"{name}.tgz", digest, DEPS / name)
    prepare_sctp_srtp(DEPS)
    # Use a private wrapper with a real subdirectory. Windows developer mode
    # and symlink privileges are unnecessary and the SDK stays untouched.
    shutil.copytree(wrapper, DEPS / "mbedtls", dirs_exist_ok=True,
                    ignore=lambda src, _: {"mbedtls", ".git"} if Path(src) == wrapper else {".git"})
    ver, digest = RELEASES[3]
    crypto = DEPS / "mbedtls/mbedtls"
    extract(f"https://github.com/Mbed-TLS/mbedtls/releases/download/"
            f"mbedtls-{ver}/mbedtls-{ver}.tar.bz2", "mbedtls.tar.bz2", digest, crypto)
    # git apply inside the Kairos worktree would skip patches outside its cwd.
    subprocess.run(["git", "apply", "--whitespace=nowarn",
                    str(PATCHES / f"mbedtls-{ver}-esp.patch")], cwd=crypto,
                   env=dict(os.environ, GIT_CEILING_DIRECTORIES=str(crypto.parent)), check=True)
    subprocess.run(["cmake", f"-DPEER_MBEDTLS_SOURCE_DIR={crypto.as_posix()}",
                    "-P", str(PATCHES / "mbedtls-empty-name.cmake")], check=True)
    marker.write_text(version)


if __name__ == "__main__":
    prepare()
