from __future__ import annotations

import json
from typing import Any

from scope import SCOPEOptimizer
from scope.models import Message as ScopeMessage, ModelResponse, SyncModelAdapter

from config import ServiceConfig, load_prompt
from delivery_replay import candidates as delivery_candidates
from memoproagent.backends.base import ChatBackend, GenerationConfig, Message
from memory_engine import MemoryEngine, _parse_json_obj
from playbook import PlaybookRule, PlaybookSlot, PlaybookStore, SLOTS, utc_now
from replay_gate import ReplayRegressionGate, gate_target
from trace_store import SCOPE_KEYS, TraceStore, scoped_to


CURATOR_SYSTEM_PROMPT = (
    "CURATOR_PATCH_JSON: 你是一个主动式个人助理的策略策展器（ACE Curator + SCOPE Synthesizer）。\n"
    "你的任务是根据用户的明确反馈或慢回路轨迹反思诊断，生成精确、不臃肿、不自相矛盾的 Playbook 更新补丁。\n"
    "4 个策略槽位：\n"
    "- gate: 控制环境感知关注点与 MemoProAgent 门控（例如：视觉/常驻感知应多留意哪些线索、忽略哪些画面细节，何时放行主动提醒，以及哪些琐事保持静默）\n"
    "- agenda: 控制 DSH Router 是否形成待办议程、合并或忽略候选\n"
    "- arbitration: 控制何时行动 vs 延后等待（例如：通话中先等挂断、夜间静默、忙碌后延）\n"
    "- action: 控制用什么渠道（飞书私聊 / ESP32 语音 / 两者）、回复长度、是否派 Worker\n\n"
    "规则：\n"
    "1. 一条反馈可以同时更新多个槽位。\n"
    "2. 如果已有激活规则与新规则主题冲突（例如以前允许 ESP32 播报、现在改只发飞书私聊），把旧规则 id 放进 supersede_ids。\n"
    "3. 只提取可长期复用的个人偏好（kind='strategic'）或针对当前任务的短期调整（kind='tactical'）。\n"
    "4. 输出严格 JSON：\n"
    '{"summary":"一句变更摘要","supersede_ids":["old_rule_id"],"rules":[{"slot":"gate|agenda|arbitration|action","kind":"strategic|tactical","scope":"owner","text":"简洁清晰的可执行规则"}]}\n'
)


class _BackendScopeAdapter(SyncModelAdapter):
    """Bridges our ChatBackend (Qwen or Fake) into SCOPE's SyncModelAdapter."""

    def __init__(self, chat_backend: ChatBackend) -> None:
        self.chat_backend = chat_backend

    def generate_sync(self, messages: list[ScopeMessage]) -> ModelResponse:
        converted = self._convert_messages(messages)
        # In fake mode, respond with SCOPE's expected JSON schema so SCOPEOptimizer runs end-to-end offline.
        if self.chat_backend.__class__.__name__ == "FakeChatBackend":
            joined = "\n".join(str(m.get("content", "")) for m in converted)
            if "domain" in joined.lower() or "update_text" in joined.lower() or "strategic" in joined.lower():
                return ModelResponse(
                    content=json.dumps(
                        {
                            "update_text": "Respect user proactive delivery timing and channel preferences across sessions.",
                            "rationale": "Synthesized from user interaction trace.",
                            "confidence": 0.9,
                            "scope": "strategic",
                            "domain": "action",
                        },
                        ensure_ascii=False,
                    )
                )
        mpa_msgs = [
            Message(role=m["role"] if m["role"] in ("system", "user", "assistant") else "user", text=str(m["content"]))
            for m in converted
        ]
        raw = self.chat_backend.chat(mpa_msgs, GenerationConfig(max_tokens=1024, temperature=0.0))
        return ModelResponse(content=raw)


class RSIEngine:
    """Dual-loop RSI engine combining SCOPE, ACE-style Playbook curation, and GEPA-style Replay Gate."""

    def __init__(
        self,
        *,
        config: ServiceConfig,
        chat_backend: ChatBackend,
        playbook_store: PlaybookStore,
        trace_store: TraceStore,
        memory_engine: MemoryEngine,
        replay_gate: ReplayRegressionGate,
    ) -> None:
        self.config = config
        self.chat_backend = chat_backend
        self.playbook_store = playbook_store
        self.trace_store = trace_store
        self.memory_engine = memory_engine
        self.replay_gate = replay_gate

        self.scope_dir = config.data_dir / "scope_data"
        self.scope_dir.mkdir(parents=True, exist_ok=True)
        self.scope = SCOPEOptimizer(
            synthesizer_model=_BackendScopeAdapter(chat_backend),
            exp_path=str(self.scope_dir),
            auto_accept_threshold="medium",
            strategic_confidence_threshold=0.75,
            max_strategic_rules_per_domain=10,
            synthesis_mode="efficiency",
            enable_rule_optimization=True,
            custom_domains=list(SLOTS),
        )

    def _curate_patch(self, feedback_or_diagnosis: str, active_rules: list[PlaybookRule], trace_context: str = "") -> dict[str, Any]:
        if self.config.backend == "fake":
            return self._fake_curate(feedback_or_diagnosis, active_rules)

        active_json = json.dumps(
            [{"id": r.id, "slot": r.slot, "kind": r.kind, "text": r.text} for r in active_rules if r.status == "active"],
            ensure_ascii=False,
        )
        scope_strategic = self.scope.get_strategic_rules_for_agent("kairos_router") or ""
        user_prompt = (
            f"## 现有生效规则\n{active_json}\n\n"
            f"## SCOPE 跨任务战略提炼\n{scope_strategic or '无'}\n\n"
            f"## 轨迹上下文\n{trace_context or '无'}\n\n"
            f"## 待策展的用户反馈/反思诊断\n{feedback_or_diagnosis}"
        )
        curator_prompt = load_prompt(self.config.prompts_dir, "rsi-curator", CURATOR_SYSTEM_PROMPT)
        raw = self.chat_backend.chat(
            [Message(role="system", text=curator_prompt), Message(role="user", text=user_prompt)],
            GenerationConfig(max_tokens=1024, temperature=0.0),
        )
        try:
            return _parse_json_obj(raw)
        except Exception:
            strict_prompt = (
                user_prompt
                + "\n\n注意：上一轮输出未包含合法 JSON。请直接输出严格合法的单个 JSON 对象，不要附加任何解释或 Markdown。"
            )
            retry_raw = self.chat_backend.chat(
                [Message(role="system", text=curator_prompt), Message(role="user", text=strict_prompt)],
                GenerationConfig(max_tokens=1024, temperature=0.0),
            )
            return _parse_json_obj(retry_raw)

    def _fake_curate(self, text: str, active_rules: list[PlaybookRule]) -> dict[str, Any]:
        rules: list[dict[str, Any]] = []
        supersede: list[str] = []
        lowered = text.strip()

        if "出门" in lowered or "玄关" in lowered:
            for r in active_rules:
                if r.status == "active" and r.slot in ("gate", "agenda") and ("钥匙" in r.text or "出门" in r.text):
                    supersede.append(r.id)
            rules.append({"slot": "gate", "kind": "strategic", "scope": "owner", "text": "仅在用户准备出门或位于玄关时才触发带钥匙/随身物提醒；日常放钥匙保持静默。"})
            rules.append({"slot": "agenda", "kind": "strategic", "scope": "owner", "text": "未到出门触发条件前不为带钥匙创建主动提醒议程。"})

        if "通话" in lowered or "挂断" in lowered:
            rules.append({"slot": "arbitration", "kind": "strategic", "scope": "owner", "text": "用户通话中先保持待办，等挂断后再介入提醒。"})

        if "私聊" in lowered or "飞书" in lowered or "不播" in lowered or "别用音箱" in lowered or "打断" in lowered or "静音" in lowered:
            for r in active_rules:
                if r.status == "active" and r.slot == "action" and any(k in r.text for k in ("音箱", "ESP32", "飞书", "私聊", "渠道")):
                    supersede.append(r.id)
            rules.append({"slot": "action", "kind": "strategic", "scope": "owner", "text": "主动提醒优先仅发飞书私聊（owner_private），不要触发 ESP32 音箱语音播报。"})

        if not rules:
            rules.append({"slot": "arbitration", "kind": "strategic", "scope": "owner", "text": lowered[:200]})

        return {
            "summary": f"Curated {len(rules)} rule(s) from feedback",
            "supersede_ids": list(dict.fromkeys(supersede)),
            "rules": rules,
        }

    def _build_next_rules(
        self,
        current_rules: list[PlaybookRule],
        patch: dict[str, Any],
        source: str,
        evidence_trace_ids: list[str],
    ) -> tuple[list[PlaybookRule], list[PlaybookSlot]]:
        supersede_ids = set(str(i) for i in (patch.get("supersede_ids") or []))
        next_rules: list[PlaybookRule] = []
        for r in current_rules:
            cloned = PlaybookRule.from_dict(r.to_dict())
            if cloned.id in supersede_ids and cloned.status == "active":
                cloned.status = "superseded"
                cloned.updatedAt = utc_now()
            next_rules.append(cloned)

        changed_slots: list[PlaybookSlot] = []
        for item in patch.get("rules") or []:
            slot = str(item.get("slot") or "arbitration")
            if slot not in SLOTS:
                continue
            text = str(item.get("text") or "").strip()
            if not text:
                continue
            # Avoid exact duplicate active text in same slot
            if any(r.status == "active" and r.slot == slot and r.text == text for r in next_rules):
                continue
            kind = "tactical" if item.get("kind") == "tactical" else "strategic"
            next_rules.append(
                PlaybookRule(
                    id=PlaybookStore.new_rule_id(slot),  # type: ignore[arg-type]
                    slot=slot,  # type: ignore[arg-type]
                    scope=str(item.get("scope") or "owner"),
                    kind=kind,  # type: ignore[arg-type]
                    text=text,
                    source=source,  # type: ignore[arg-type]
                    confidence=0.92 if source == "explicit_feedback" else 0.85,
                    evidenceTraceIds=list(evidence_trace_ids),
                )
            )
            if slot not in changed_slots:
                changed_slots.append(slot)  # type: ignore[arg-type]
        return next_rules, changed_slots

    async def apply_explicit_feedback(self, feedback: dict[str, Any]) -> dict[str, Any]:
        feedback_id = str(feedback["feedbackId"])
        existing = self.trace_store.get_feedback_result(feedback_id)
        if existing is not None:
            return {**existing, "duplicate": True}

        text = str(feedback["text"])
        linked_trace_id = feedback.get("linkedTraceId")
        linked = self.trace_store.get(linked_trace_id) if linked_trace_id else None
        if linked_trace_id and linked is None:
            raise ValueError("Unknown linked trace")
        snap = self.playbook_store.active()
        binding = linked.binding_for(feedback) if linked else {}
        if not scoped_to(binding, feedback):
            raise ValueError("Feedback does not match the linked action")
        if (feedback.get("serviceId") or feedback.get("action") or feedback.get("preference")
                or binding.get("serviceId")
                or linked and (linked.actionBindings or any(d.get("serviceId") for d in linked.deliveryOutcomes)
                               or "changes" in (linked.candidate or {}))):
            scope = {**binding, **feedback}
            if linked and (linked.deliveryOutcomes or linked.actionBindings):
                actions = [*linked.actionBindings.values(), *linked.deliveryOutcomes]
                matches = [d for d in actions if scoped_to(d, scope)]
                if not matches:
                    raise ValueError("Feedback does not match the linked recipient")
                for field in SCOPE_KEYS:
                    candidates = {d[field] for d in matches if d.get(field)}
                    if len(candidates) == 1:
                        scope.setdefault(field, next(iter(candidates)))
            if not all(scope.get(k) for k in SCOPE_KEYS):
                raise ValueError("Scoped feedback requires actor, serviceId and action")
            if feedback.get("preference"):
                self.trace_store.set_preference({
                    **feedback, **{k: scope[k] for k in SCOPE_KEYS}
                })
            if linked:
                self.trace_store.add_reaction(linked.traceId, {
                    **{k: scope[k] for k in SCOPE_KEYS}, "eventId": feedback_id, "kind": "explicit_feedback",
                    "polarity": "neutral", "text": text, "at": feedback["occurredAt"],
                })
            result = {
                "ok": True, "duplicate": False, "playbookVersion": snap.version, "changedSlots": [],
                "diffSummary": "Recorded feedback for this actor, service and action only",
                "rendered": snap.rendered(),
                "preference": self.trace_store.preference(scope["actor"], scope["serviceId"], scope["action"]),
            }
            self.trace_store.save_feedback_result(feedback_id, result)
            return result

        if linked:
            self.trace_store.add_reaction(
                linked.traceId, {"kind": "explicit_feedback", "polarity": "neutral", "text": text,
                                  "eventId": feedback_id, "at": feedback["occurredAt"]},
            )
        try:
            await self.scope.on_step_complete(
                agent_name="kairos_router",
                agent_role="Proactive Personal Assistant Router",
                task="Decide whether/when/how to proactively intervene for the user",
                model_output=f"Linked trace={linked_trace_id or 'none'}",
                error=RuntimeError(f"User explicit feedback correction: {text}"),
                current_system_prompt=snap.rendered().get("router", ""),
                task_id=feedback_id,
            )
        except Exception:
            # SCOPE synthesis failure must not block ACE Curator commit.
            pass

        patch = self._curate_patch(text, snap.rules, trace_context=f"linkedTraceId={linked_trace_id or 'none'}")
        evidence_ids = [linked_trace_id] if linked_trace_id else []
        next_rules, changed_slots = self._build_next_rules(snap.rules, patch, "explicit_feedback", evidence_ids)

        if not changed_slots:
            result = {
                "ok": True,
                "duplicate": False,
                "playbookVersion": snap.version,
                "changedSlots": [],
                "diffSummary": "No new rules added (already covered)",
                "rendered": snap.rendered(),
            }
            self.trace_store.save_feedback_result(feedback_id, result)
            return result

        committed = self.playbook_store.commit_rules(
            next_rules,
            trigger_type="fast_explicit",
            change_summary=str(patch.get("summary") or text[:120]),
        )
        result = {
            "ok": True,
            "duplicate": False,
            "playbookVersion": committed.version,
            "changedSlots": changed_slots,
            "diffSummary": committed.changeSummary,
            "rendered": committed.rendered(),
        }
        self.trace_store.save_feedback_result(feedback_id, result)
        return result

    def delivery_policy(self, actor: str, at: str) -> dict[str, Any] | None:
        # A replay-derived view of the durable ledger. No stale promotions:
        # evidence expiry or a regression automatically restores the baseline.
        return next(iter(delivery_candidates(self.trace_store, actor, at)), None)

    async def run_slow_reflection(self) -> dict[str, Any]:
        result = await self._reflect_gate()
        result["deliveryCandidates"] = delivery_candidates(self.trace_store)
        return result

    async def _reflect_gate(self) -> dict[str, Any]:
        snap = self.playbook_store.active()
        unreflected = self.trace_store.unreflected_with_reactions()
        if not unreflected:
            return {
                "promoted": False,
                "fromVersion": snap.version,
                "toVersion": snap.version,
                "diagnosedPatterns": [],
                "candidateScores": [],
                "reason": "No unreflected traces with reactions",
            }

        all_traces = self.trace_store.recent(1000)[::-1]
        neg_traces = [t for t in unreflected if gate_target(t) == "SILENT"]
        post_obs = [t for t in unreflected if any(r["kind"] == "post_intervention_observation" for r in t.reactions)]
        scopes = {
            tuple(d[k] for k in SCOPE_KEYS)
            for t in unreflected for d, _ in t.feedback_by_action()
            if all(d.get(k) for k in SCOPE_KEYS)
        }
        scoped = [self.trace_store.preference(*key) for key in sorted(scopes)]
        patterns: list[str] = []
        if post_obs:
            patterns.append(f"观察到 {len(post_obs)} 条介入后现场记录，单独保留现场变化。")
        if scoped:
            patterns.append(f"已按人、服务和动作分别评估 {len(scoped)} 组反馈。")
        if not neg_traces:
            self.trace_store.mark_reflected([t.traceId for t in unreflected], unreflected)
            return {
                "promoted": False,
                "fromVersion": snap.version,
                "toVersion": snap.version,
                "diagnosedPatterns": patterns,
                "scopedPreferences": scoped,
                "candidateScores": [],
                "reason": "No new owner dismissals attributable to the global Gate",
            }
        patterns.append(f"检测到 {len(neg_traces)} 次已送达后由 owner 明确驳回的主动介入，仅评估 gate 规则。")
        diagnosis = "\n".join(patterns)
        trace_summary = "\n".join(
            f"- {t.traceId} ({t.modality}): obs={t.observationText[:80]}"
            for t in neg_traces[-8:]
        )

        try:
            await self.scope.on_step_complete(
                agent_name="kairos_router",
                agent_role="Proactive Personal Assistant Router",
                task="Slow-loop reflection across recent proactive deliveries",
                model_output=trace_summary,
                error=RuntimeError(diagnosis),
                current_system_prompt=snap.rendered().get("router", ""),
                task_id=f"reflect_v{snap.version}",
            )
        except Exception:
            pass

        patch = self._curate_patch(diagnosis, snap.rules, trace_context=trace_summary)
        next_rules, changed_slots = self._build_next_rules(
            snap.rules, patch, "implicit_reflection", [t.traceId for t in neg_traces]
        )
        if not changed_slots:
            self.trace_store.mark_reflected([t.traceId for t in unreflected], unreflected)
            return {
                "promoted": False,
                "fromVersion": snap.version,
                "toVersion": snap.version,
                "diagnosedPatterns": patterns,
                "candidateScores": [],
                "reason": "Curator produced no distinct Playbook changes",
            }

        from playbook import PlaybookSnapshot

        candidate_snap = PlaybookSnapshot(
            version=self.playbook_store.next_version_number(),
            parentVersion=snap.version,
            triggerType="slow_reflection",
            changeSummary=str(patch.get("summary") or diagnosis[:120]),
            createdAt=utc_now(),
            rules=next_rules,
        )
        score = self.replay_gate.evaluate(
            candidate_snap=candidate_snap,
            baseline_snap=snap,
            traces=all_traces,
            memory_engine=self.memory_engine,
        )
        score_dict = {
            "summary": candidate_snap.changeSummary,
            "regressions": score.regressions,
            "targetImprovement": score.targetImprovement,
            "accepted": score.accepted,
            "reason": score.reason,
        }

        if self.playbook_store.active().version != snap.version:
            return {
                "promoted": False,
                "fromVersion": snap.version,
                "toVersion": self.playbook_store.active().version,
                "diagnosedPatterns": patterns,
                "candidateScores": [score_dict],
                "reason": "Playbook changed during reflection; retry on current policy",
            }

        if not score.accepted:
            self.trace_store.mark_reflected([t.traceId for t in unreflected], unreflected)
            return {
                "promoted": False,
                "fromVersion": snap.version,
                "toVersion": snap.version,
                "diagnosedPatterns": patterns,
                "candidateScores": [score_dict],
                "reason": score.reason,
            }

        committed = self.playbook_store.commit_rules(
            next_rules,
            trigger_type="slow_reflection",
            change_summary=candidate_snap.changeSummary,
            regression_report=score_dict,
        )
        self.trace_store.mark_reflected([t.traceId for t in unreflected], unreflected)
        return {
            "promoted": True,
            "fromVersion": snap.version,
            "toVersion": committed.version,
            "diagnosedPatterns": patterns,
            "candidateScores": [score_dict],
            "reason": score.reason,
        }
