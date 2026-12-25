import json
import sys
from pathlib import Path
from threading import Timer

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from config import FakeChatBackend, FakeEmbeddingBackend, ServiceConfig
from memory_engine import MemoryEngine
from playbook import PlaybookStore
from trace_store import TraceStore


@pytest.mark.parametrize("store", ["trace", "memory", "playbook"])
def test_transient_windows_busy_retries_same_complete_snapshot(tmp_path, monkeypatch, store):
    if store == "trace":
        traces = TraceStore(tmp_path)
        save, path = traces._save, traces.path
    elif store == "memory":
        mem = MemoryEngine(ServiceConfig.from_env(data_dir=tmp_path, backend="fake"),
                           FakeChatBackend(), FakeChatBackend(), FakeEmbeddingBackend())
        save, path = mem._save_ledger, mem.ledger_path
    else:
        rules = PlaybookStore(tmp_path)
        save, path = rules._save, rules.state_path
    path.write_text('{"old":true}', encoding="utf-8")
    replace = Path.replace
    attempts = []

    def busy(source, target):
        if target != path:
            return replace(source, target)
        assert json.loads(target.read_text(encoding="utf-8")) == {"old": True}
        attempts.append(source.read_bytes())
        if len(attempts) <= 2:
            error = PermissionError("busy")
            error.winerror = 5 if len(attempts) == 1 else 32
            raise error
        return replace(source, target)

    monkeypatch.setattr(Path, "replace", busy)
    save()
    assert len(attempts) >= 3 and len(set(attempts)) == 1
    assert json.loads(path.read_bytes()) != {"old": True}
    assert path.read_bytes() == attempts[0]


@pytest.mark.parametrize("code", [5, 87, None])
def test_replace_still_surfaces_permission_error_without_losing_prior_file(tmp_path, monkeypatch, code):
    store = TraceStore(tmp_path)
    store.path.write_text("prior", encoding="utf-8")
    attempts = []
    error = PermissionError("access denied")
    error.winerror = code

    replace = Path.replace

    def denied(source, target):
        if target != store.path:
            return replace(source, target)
        attempts.append((source, target))
        raise error

    monkeypatch.setattr(Path, "replace", denied)
    with pytest.raises(PermissionError) as caught:
        store._save()
    assert caught.value is error and store.path.read_text(encoding="utf-8") == "prior"
    if code == 5:
        assert 1 < len(attempts) <= 8
    else:
        assert len(attempts) == 1


@pytest.mark.skipif(sys.platform != "win32", reason="Windows file sharing semantics")
def test_live_windows_reader_releases_trace_before_retry_limit(tmp_path):
    store = TraceStore(tmp_path)
    store._save()
    with store.path.open("rb") as reader:
        timer = Timer(0.04, reader.close)
        timer.start()
        try:
            store.save_feedback_result("write", {"ok": True})
        finally:
            timer.join()
    assert TraceStore(tmp_path).get_feedback_result("write") == {"ok": True}

