"""Live Qwen API Milestone 1 verification script for MemoProAgent + Dual-Loop RSI."""
from __future__ import annotations

import asyncio
import json
import os
import tempfile
from pathlib import Path

from fastapi.testclient import TestClient

from app import create_app
from config import ServiceConfig


def main() -> None:
    with tempfile.TemporaryDirectory(prefix="kairos_qwen_smoke_") as tmp:
        cfg = ServiceConfig.from_env(data_dir=Path(tmp), backend="qwen")
        if not cfg.api_key:
            raise SystemExit("No Qwen API key found in env")
        print(f"Using base_url={cfg.llm_base_url} llm={cfg.llm_model} gate={cfg.gate_model} embed={cfg.embed_model}")
        app = create_app(cfg)
        client = TestClient(app)

        # 1. Health check
        h = client.get("/health").json()
        print("[1] Health:", json.dumps(h, ensure_ascii=False))
        assert h["ok"] and h["backend"] == "qwen"

        # 2. Ingest weeks-old Chinese Feishu group history
        s1 = client.post(
            "/sources/upsert",
            json={
                "sourceId": "feishu:om_history_1",
                "revision": "1",
                "modality": "feishu",
                "conversationId": "oc_team",
                "actor": "ou_lead",
                "occurredAt": "2026-11-12T09:30:00Z",
                "text": "下次项目评审会一定要带好会议室门禁卡和纸质版架构对比材料，上次大家没带门禁卡被关在门外。",
                "syncRebuild": True,
            },
        )
        assert s1.status_code == 200, s1.text
        print("[2] Ingested Feishu history:", json.dumps(s1.json(), ensure_ascii=False))

        # 3. Ambient ESP32 observation recalls old memory and passes Gate
        obs1 = client.post(
            "/observe",
            json={
                "observationId": "obs_smoke_1",
                "modality": "vision",
                "occurredAt": "2026-12-09T10:00:00Z",
                "actor": "esp32",
                "text": "用户把门禁卡放在书桌上，正在整理电脑文件",
                "visualSummary": "书桌上放着门禁卡，用户正在整理文件",
            },
        )
        assert obs1.status_code == 200, obs1.text
        r1 = obs1.json()
        print("[3] Initial Gate observation:", json.dumps({
            "decision": r1["decision"],
            "traceId": r1["traceId"],
            "candidate": r1.get("candidate"),
            "gateReason": r1.get("gateReason"),
        }, ensure_ascii=False))

        # 4. Fast Loop explicit feedback: tighten Gate + Action channels
        fb = client.post(
            "/rsi/feedback",
            json={
                "feedbackId": "fb_smoke_1",
                "actor": "ou_owner",
                "text": "以后准备出门或去玄关时才提醒我带门禁卡，在书桌前不要打扰；另外这类提醒只发我飞书私聊，不要用音箱播。",
                "linkedTraceId": r1["traceId"],
                "modality": "voice",
                "occurredAt": "2026-12-09T10:02:00Z",
            },
        )
        assert fb.status_code == 200, fb.text
        fb_json = fb.json()
        print("[4] Fast Loop feedback committed:", json.dumps({
            "playbookVersion": fb_json["playbookVersion"],
            "changedSlots": fb_json["changedSlots"],
            "diffSummary": fb_json["diffSummary"],
            "gateRules": fb_json["rendered"]["gate"],
            "routerRules": fb_json["rendered"]["router"],
        }, ensure_ascii=False))
        assert fb_json["playbookVersion"] >= 1

        # 5. Re-observe at desk (should be SILENT under updated Gate!) vs at door (should fire CANDIDATE!)
        obs_desk = client.post(
            "/observe",
            json={
                "observationId": "obs_smoke_desk_2",
                "modality": "vision",
                "occurredAt": "2026-12-09T10:10:00Z",
                "text": "用户还在书桌前坐着，门禁卡放在桌上",
            },
        ).json()
        obs_door = client.post(
            "/observe",
            json={
                "observationId": "obs_smoke_door_2",
                "modality": "vision",
                "occurredAt": "2026-12-09T10:15:00Z",
                "text": "用户拿起背包走到玄关门口穿鞋准备出门去开评审会",
            },
        ).json()
        print("[5a] Desk after v1 Gate:", obs_desk["decision"], "| reason:", obs_desk.get("gateReason"))
        print("[5b] Door after v1 Gate:", obs_door["decision"], "| candidate:", obs_door.get("candidate"))

        # 6. Slow Loop reflection with simulated implicit barge-in + rollback
        client.post(f"/traces/{obs_door['traceId']}/decision", json={"outcome": "notified", "outboxIds": ["out_smoke_1"]})
        client.post("/traces/reaction-by-delivery", json={"kind": "barge_in", "polarity": "negative", "outboxId": "out_smoke_1"})
        refl = client.post("/rsi/reflect").json()
        print("[6] Slow Loop reflection:", json.dumps(refl, ensure_ascii=False))

        rb = client.post("/playbook/rollback", json={"targetVersion": 0, "reason": "smoke verification rollback"}).json()
        print("[7] Rollback to v0 -> active version:", rb["version"], "| active rules:", len([r for r in rb["rules"] if r["status"] == "active"]))


if __name__ == "__main__":
    main()
