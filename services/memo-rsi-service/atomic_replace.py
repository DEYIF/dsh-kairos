"""Commit an already written snapshot without exposing a partial destination."""
import time
from pathlib import Path


def replace_snapshot(source: Path, target: Path) -> None:
    # A Windows reader can temporarily deny delete-sharing on either path.
    # Retry just the atomic rename. Never truncate, unlink or rewrite a target.
    for delay in (0.01, 0.02, 0.04, 0.08, 0.16):
        try:
            source.replace(target)
            return
        except PermissionError as error:
            if getattr(error, "winerror", None) not in (5, 32):
                raise
            time.sleep(delay)
    source.replace(target)

