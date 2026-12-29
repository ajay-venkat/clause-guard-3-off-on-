from __future__ import annotations

import inspect
import time
import uuid
from pathlib import Path
from typing import Any, Callable, Optional, TypedDict

from langgraph.graph import END, StateGraph

from app.agents.providers import is_small_model
from app.config import settings
from app.models import (
    AdversarialOutput,
    AgentRole,
    Claim,
    ClauseNode,
    DebateRoundSummary,
    DrafterOutput,
    GroundednessResult,
    MediatorOutput,
    MediatorVerdict,
    Objection,
    Rebuttal,
    RebuttalOutput,
    RetrievalHit,
    VerifierResult,
)
from app.verification.nli import NLIGroundednessChecker, default_nli_checker
from app.verification.verifier import log_verifier_failure, verify_quote_against_clauses

DEBATE_TOPICS = (
    "termination",
    "liability_cap",
    "indemnity",
    "ip_assignment",
    "non_compete",
    "governing_law",
    "auto_renewal",
    "confidentiality",
)

EventEmitter = Callable[[str, dict[str, Any]], None]


class DebateState(TypedDict, total=False):
    contract_id: str
    query: str
    clauses: list[ClauseNode]
    retrieved_hits: list[RetrievalHit]
    context_text: str
    allowed_ids: list[str]

    # Round 1
    drafter_attempt: int
    drafter_claims: list[Claim]
    drafter_checks: list[VerifierResult]
    drafter_feedback: str

    # Round 2
    adversarial_attempt: int
    objections: list[Objection]
    adversarial_checks: list[VerifierResult]
    adversarial_feedback: str

    # Round 3
    rebuttal_attempt: int
    contested_claim_ids: list[str]
    rebuttals: list[Rebuttal]
    rebuttal_checks: list[VerifierResult]
    rebuttal_feedback: str

    # Round 4
    mediator_attempt: int
    verdicts: list[MediatorVerdict]
    mediator_checks: list[VerifierResult]
    mediator_feedback: str

    # Aggregated traces & telemetry
    round_summaries: list[DebateRoundSummary]
    all_verifier_checks: list[VerifierResult]
    usage_summary: dict[str, Any]
    timings: dict[str, float]


def _role_to_card(role: AgentRole) -> str:
    if role in ("drafter", "drafter_rebuttal"):
        return "drafter"
    if role == "adversarial":
        return "adversarial"
    return "mediator"


def _empty_usage_summary(agent_models: dict[str, str]) -> dict[str, Any]:
    return {
        "prompt_tokens": 0,
        "completion_tokens": 0,
        "total_tokens": 0,
        "cost_usd": 0.0,
        "by_agent": {
            "drafter": {
                "model": agent_models.get("drafter", ""),
                "prompt_tokens": 0,
                "completion_tokens": 0,
                "total_tokens": 0,
                "cost_usd": 0.0,
                "turns": 0,
            },
            "adversarial": {
                "model": agent_models.get("adversarial", ""),
                "prompt_tokens": 0,
                "completion_tokens": 0,
                "total_tokens": 0,
                "cost_usd": 0.0,
                "turns": 0,
            },
            "mediator": {
                "model": agent_models.get("mediator", ""),
                "prompt_tokens": 0,
                "completion_tokens": 0,
                "total_tokens": 0,
                "cost_usd": 0.0,
                "turns": 0,
            },
        },
    }


def _record_usage(summary: dict[str, Any], role: AgentRole, model: str, usage: Optional[dict[str, Any]]) -> dict[str, Any]:
    updated = {
        **summary,
        "by_agent": {k: dict(v) for k, v in summary.get("by_agent", {}).items()},
    }
    card = _role_to_card(role)
    bucket = updated["by_agent"].setdefault(
        card,
        {"model": model, "prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0, "cost_usd": 0.0, "turns": 0},
    )
    bucket["model"] = model
    bucket["turns"] = int(bucket.get("turns", 0)) + 1
    if usage:
        pt = int(usage.get("prompt_tokens", 0))
        ct = int(usage.get("completion_tokens", 0))
        tt = int(usage.get("total_tokens", pt + ct))
        cost = float(usage.get("cost_usd", 0.0))
        bucket["prompt_tokens"] += pt
        bucket["completion_tokens"] += ct
        bucket["total_tokens"] += tt
        bucket["cost_usd"] = round(float(bucket["cost_usd"]) + cost, 8)
        updated["prompt_tokens"] += pt
        updated["completion_tokens"] += ct
        updated["total_tokens"] += tt
        updated["cost_usd"] = round(float(updated["cost_usd"]) + cost, 8)
    return updated


def _format_context(hits: list[RetrievalHit]) -> str:
    return "\n\n---\n\n".join(
        f"[Clause {i}] clause_id=\"{h.id}\" | heading=\"{h.heading}\" | pages={h.page_range[0]}-{h.page_range[1]}\n{h.text}"
        for i, h in enumerate(hits, start=1)
    )


def _prompt_for_round(role: AgentRole, allowed: str, small_model: bool) -> str:
    """Return full or compact <=4B compatibility prompt with one example."""
    if small_model:
        if role == "drafter":
            return (
                "Round 1 Drafter. Return JSON with 1-2 claims answering the query. "
                f"Use ONLY clause_id from: {allowed}. Put `message` FIRST (<20 words). Copy `quote` verbatim.\n"
                'Example: {"claims":[{"message":"Liability is capped at 12 months of fees.","claim_id":"CLM-1",'
                '"topic":"liability_cap","clause_id":"SEC-1.1","quote":"exact clause text here",'
                '"finding":"Cap equals 12 months fees.","risk_level":"medium"}]}'
            )
        if role == "adversarial":
            return (
                "Round 2 Adversarial Counsel. Challenge claims (unsupported|miscited|overbroad|missing_exception). "
                f"Use ONLY clause_id from: {allowed}. Put `message` FIRST (<20 words). Copy `counter_quote` verbatim.\n"
                'Example: {"objections":[{"message":"The cap excludes confidentiality breaches.","claim_id":"CLM-1",'
                '"clause_id":"SEC-1.1","attack_type":"missing_exception","reason":"Omits carve-out.",'
                '"counter_quote":"exact carve-out text","severity":"major"}]}'
            )
        if role == "drafter_rebuttal":
            return (
                "Round 3 Drafter Rebuttal. Answer objections (defend|amend|concede). "
                f"Use ONLY clause_id from: {allowed}. Put `message` FIRST (<20 words). Copy `rebuttal_quote` verbatim.\n"
                'Example: {"rebuttals":[{"message":"The cap still applies to general claims.","claim_id":"CLM-1",'
                '"clause_id":"SEC-1.1","stance":"defend","response":"Default cap holds.",'
                '"rebuttal_quote":"exact clause text here"}]}'
            )
        return (
            "Round 4 Mediator Judge. Issue verdicts (grounded|disputed|refused). "
            f"Use ONLY clause_id from: {allowed}. Put `message` FIRST (<20 words). Copy `quote` verbatim.\n"
            'Example: {"verdicts":[{"message":"Liability is capped with a confidentiality carve-out.",'
            '"claim_id":"CLM-1","topic":"liability_cap","clause_id":"SEC-1.1","status":"disputed",'
            '"risk_level":"high","finding":"Capped except carve-outs.","quote":"exact clause text here",'
            '"rationale":"Major carve-out applies.","dissent_summary":"Carve-out omitted.","confidence":0.85}]}'
        )

    if role == "drafter":
        return (
            "You are Round 1 (Drafter) in ClauseGuard. Extract 1-3 direct legal claims answering the user query. "
            f"Topics: {', '.join(DEBATE_TOPICS)}. Only cite clause_id from: {allowed}. "
            "Put `message` FIRST as one crisp plain-English sentence under 24 words for live display. "
            "Every quote MUST be an exact verbatim substring copied from the clause text."
        )
    if role == "adversarial":
        return (
            "You are Round 2 (Adversarial Counsel) in ClauseGuard. Challenge each claim for: "
            "unsupported, miscited, overbroad, or missing_exception. "
            "Put `message` FIRST as one crisp plain-English sentence under 24 words stating your challenge. "
            f"Only cite clause_id from: {allowed}. Every counter_quote MUST be verbatim."
        )
    if role == "drafter_rebuttal":
        return (
            "You are Round 3 (Drafter Rebuttal) in ClauseGuard. Respond to each contested objection "
            "with stance: defend, amend (provide amended_finding), or concede. "
            "Put `message` FIRST as one crisp plain-English sentence under 24 words answering the objection. "
            f"Only cite clause_id from: {allowed}. Every rebuttal_quote MUST be verbatim."
        )
    return (
        "You are Round 4 (Mediator Judge) in ClauseGuard. Issue final verdicts (grounded | disputed | refused). "
        "Preserve unresolved objections explicitly in dissent_summary and mark materially contested claims as disputed. "
        "Put `message` FIRST as one crisp plain-English sentence under 24 words giving your ruling. "
        f"Only cite clause_id from: {allowed}. Every quote MUST be verbatim."
    )


def _summarize_round(
    round_num: int,
    role: AgentRole,
    item_count: int,
    checks: list[VerifierResult],
    retried: bool,
    latency_ms: int,
    skipped: bool = False,
    skip_reason: str = "Skipped — no contested claims required rebuttal.",
) -> DebateRoundSummary:
    titles = {
        "drafter": "Round 1 · Drafter Claims",
        "adversarial": "Round 2 · Adversarial Counsel",
        "drafter_rebuttal": "Round 3 · Drafter Rebuttal",
        "mediator": "Round 4 · Mediator Verdict",
    }
    if skipped:
        return DebateRoundSummary(
            round=round_num,
            role=role,
            title=titles[role],
            item_count=0,
            verified_count=0,
            failed_count=0,
            retried=False,
            status="skipped",
            summary=skip_reason,
            latency_ms=0,
        )
    verified = sum(1 for c in checks if c.passed)
    failed = len(checks) - verified
    fuzzy = sum(1 for c in checks if c.fuzzy_pass)
    extra = f" ({fuzzy} fuzzy_pass)" if fuzzy else ""
    return DebateRoundSummary(
        round=round_num,
        role=role,
        title=titles[role],
        item_count=item_count,
        verified_count=verified,
        failed_count=failed,
        retried=retried,
        status="degraded" if failed > 0 else "complete",
        summary=f"{item_count} item(s); {verified} verified{extra}, {failed} failed.",
        latency_ms=latency_ms,
    )


def _enforce_mediator_verdicts(
    raw_verdicts: list[MediatorVerdict],
    checks: list[VerifierResult],
    verified_objections: list[Objection],
    rebuttals: list[Rebuttal],
    clauses: list[ClauseNode],
    *,
    enforce_verifier: bool = True,
) -> list[MediatorVerdict]:
    final: list[MediatorVerdict] = []
    clause_map = {c.clause_id: c for c in clauses}
    for v, ch in zip(raw_verdicts, checks):
        matching_objs = [o for o in verified_objections if o.claim_id == v.claim_id]
        matching_reb = next((r for r in rebuttals if r.claim_id == v.claim_id and r.verified), None)
        unresolved_major = any(
            o.severity == "major" and (matching_reb is None or matching_reb.stance != "concede")
            for o in matching_objs
        )
        status = v.status
        if enforce_verifier and not ch.passed:
            status = "refused"
        elif unresolved_major and status == "grounded":
            status = "disputed"

        dissent = v.dissent_summary
        if matching_objs and not dissent.strip():
            dissent = " | ".join(f"[{o.attack_type}] {o.reason}" for o in matching_objs)

        cl = clause_map.get(v.clause_id)
        final.append(
            v.model_copy(
                update={
                    "status": status,
                    "dissent_summary": dissent,
                    "unresolved_objections": len(matching_objs),
                    "match_score": ch.match_score,
                    "fuzzy_pass": ch.fuzzy_pass,
                    "char_span": ch.matched_span or (cl.char_span if cl else None),
                    "page_range": cl.page_range if cl else None,
                    "groundedness": ch.groundedness,
                }
            )
        )
    return final


async def _invoke_provider(
    client: Any,
    *,
    system_prompt: str,
    user_prompt: str,
    response_model: Any,
    model_override: Optional[str],
    temperature: float,
    on_token: Optional[Callable[[str], None]] = None,
):
    sig = inspect.signature(client.generate_structured)
    kwargs: dict[str, Any] = {
        "system_prompt": system_prompt,
        "user_prompt": user_prompt,
        "response_model": response_model,
    }
    if "model_override" in sig.parameters and model_override:
        kwargs["model_override"] = model_override
    if "temperature" in sig.parameters:
        kwargs["temperature"] = temperature
    if "on_token" in sig.parameters and on_token is not None:
        kwargs["on_token"] = on_token
    return await client.generate_structured(**kwargs)


def build_debate_graph(
    client: Any,
    *,
    emitter: Optional[EventEmitter] = None,
    verifier_log_path: Optional[Path] = None,
    verifier_threshold: float = 0.90,
    agent_models: Optional[dict[str, str]] = None,
    nli_checker: Optional[NLIGroundednessChecker] = None,
    enable_verifier: bool = True,
    enable_rebuttal: bool = True,
    single_agent_only: bool = False,
):
    """Build explicit LangGraph StateGraph implementing the 4-round, 3-agent verified debate."""
    models = agent_models or {
        "drafter": getattr(client, "model", ""),
        "adversarial": getattr(client, "model", ""),
        "mediator": getattr(client, "model", ""),
    }
    checker = nli_checker or default_nli_checker

    def emit(event_type: str, payload: dict[str, Any]) -> None:
        if emitter is not None:
            emitter(event_type, payload)

    def _model_for(role: AgentRole) -> str:
        return models.get(_role_to_card(role)) or getattr(client, "model", "")

    def _nli_for(clauses: list[ClauseNode], clause_id: str, finding: str) -> GroundednessResult:
        cl = next((c for c in clauses if c.clause_id == clause_id), None)
        if cl is None:
            return GroundednessResult(label="unavailable", score=0.0, model=checker.model_name, detail="Clause missing.")
        return checker.check(clause_text=cl.text, finding=finding)

    def _log_failed(state: DebateState, role: AgentRole, checks: list[VerifierResult], action: str) -> None:
        for ch in checks:
            if not ch.passed:
                log_verifier_failure(
                    log_path=verifier_log_path,
                    contract_id=state["contract_id"],
                    query=state["query"],
                    agent=role,
                    claim_id=ch.target_id,
                    clause_id=ch.clause_id,
                    quote=ch.quote,
                    match_score=ch.match_score,
                    reason=ch.reason,
                    action="retry" if action == "retry" else "refused",
                )

    def _make_token_cb(turn_id: str, round_num: int, role: AgentRole, attempt: int, model_name: str):
        card = _role_to_card(role)
        emitted_speaking = False

        def on_tok(piece: str) -> None:
            nonlocal emitted_speaking
            if not emitted_speaking:
                emitted_speaking = True
                emit("agent_status", {"role": card, "sub_role": role, "round": round_num, "status": "speaking", "model": model_name, "attempt": attempt})
            emit("agent_token", {"turn_id": turn_id, "round": round_num, "role": role, "model": model_name, "attempt": attempt, "delta": piece})

        return on_tok

    # ── Round 1: Drafter ────────────────────────────────────────────────────────
    async def drafter_node(state: DebateState) -> dict[str, Any]:
        attempt = state.get("drafter_attempt", 0) + 1
        timings = dict(state.get("timings", {}))
        timings.setdefault("r1_start", time.perf_counter())
        model_name = _model_for("drafter")
        turn_id = f"r1-a{attempt}-{uuid.uuid4().hex[:6]}"
        emit("agent_status", {"role": "drafter", "sub_role": "drafter", "round": 1, "status": "thinking", "model": model_name, "attempt": attempt})
        allowed = ", ".join(state["allowed_ids"])
        sys_prompt = _prompt_for_round("drafter", allowed, is_small_model(model_name))
        user_prompt = f"Query: {state['query']}\n\nRetrieved Clauses:\n{state['context_text']}"
        if state.get("drafter_feedback"):
            user_prompt += f"\n\nVERIFIER FEEDBACK (fix quotes verbatim):\n{state['drafter_feedback']}"

        out = await _invoke_provider(
            client,
            system_prompt=sys_prompt,
            user_prompt=user_prompt,
            response_model=DrafterOutput,
            model_override=model_name,
            temperature=settings.temperature_for_role("drafter"),
            on_token=_make_token_cb(turn_id, 1, "drafter", attempt, model_name),
        )
        emit("agent_token", {"turn_id": turn_id, "round": 1, "role": "drafter", "model": model_name, "attempt": attempt, "delta": "", "done": True})
        usage = getattr(client, "last_usage", None)
        usage_summary = _record_usage(state.get("usage_summary") or _empty_usage_summary(models), "drafter", model_name, usage)
        return {"drafter_attempt": attempt, "drafter_claims": out.claims, "timings": timings, "usage_summary": usage_summary}

    def verify_drafter_node(state: DebateState) -> dict[str, Any]:
        attempt = state["drafter_attempt"]
        if not enable_verifier:
            checks = [
                VerifierResult(
                    agent="drafter", round=1, attempt=attempt, target_id=c.claim_id, clause_id=c.clause_id,
                    clause_exists=True, match_score=1.0, passed=True, fuzzy_pass=False, match_type="exact_pass",
                    reason="Verifier disabled (ablation).", quote=c.quote,
                    groundedness=_nli_for(state["clauses"], c.clause_id, c.finding),
                )
                for c in state["drafter_claims"]
            ]
        else:
            checks = [
                verify_quote_against_clauses(
                    agent="drafter",
                    round_num=1,
                    attempt=attempt,
                    target_id=c.claim_id,
                    clause_id=c.clause_id,
                    quote=c.quote,
                    clauses=state["clauses"],
                    threshold=verifier_threshold,
                    groundedness=_nli_for(state["clauses"], c.clause_id, c.finding),
                )
                for c in state["drafter_claims"]
            ]
        has_fail = enable_verifier and any(not c.passed for c in checks)
        if has_fail and attempt == 1:
            _log_failed(state, "drafter", checks, "retry")
            emit("verifier_result", {"round": 1, "role": "drafter", "attempt": 1, "retrying": True, "checks": [c.model_dump() for c in checks]})
            fb = "\n".join(f"- {c.target_id} ({c.clause_id}): {c.reason}" for c in checks if not c.passed)
            return {"drafter_checks": checks, "drafter_feedback": fb}

        if has_fail:
            _log_failed(state, "drafter", checks, "refused")
        model_name = _model_for("drafter")
        latency_ms = int((time.perf_counter() - state["timings"]["r1_start"]) * 1000)
        summary = _summarize_round(1, "drafter", len(state["drafter_claims"]), checks, attempt > 1, latency_ms)
        emit("agent_status", {"role": "drafter", "sub_role": "drafter", "round": 1, "status": "done", "model": model_name, "attempt": attempt})
        emit("agent_turn", {"round": 1, "role": "drafter", "model": model_name, "attempt": attempt, "usage": getattr(client, "last_usage", None), "output": {"claims": [c.model_dump() for c in state["drafter_claims"]]}})
        emit("verifier_result", {"round": 1, "role": "drafter", "attempt": attempt, "retrying": False, "checks": [c.model_dump() for c in checks]})
        emit("debate_round_summary", summary.model_dump())

        if single_agent_only:
            # Convert verified drafter claims directly into verdicts for single-agent ablation
            clause_map = {c.clause_id: c for c in state["clauses"]}
            single_verdicts = [
                MediatorVerdict(
                    message=c.message or c.finding[:120],
                    claim_id=c.claim_id,
                    topic=c.topic,
                    clause_id=c.clause_id,
                    status=("grounded" if ch.passed else "refused"),
                    risk_level=c.risk_level,
                    finding=c.finding,
                    quote=c.quote,
                    rationale="Single-agent ablation verdict.",
                    dissent_summary="",
                    confidence=ch.match_score,
                    match_score=ch.match_score,
                    fuzzy_pass=ch.fuzzy_pass,
                    unresolved_objections=0,
                    char_span=ch.matched_span,
                    page_range=clause_map[c.clause_id].page_range if c.clause_id in clause_map else None,
                    groundedness=ch.groundedness,
                )
                for c, ch in zip(state["drafter_claims"], checks)
            ]
            return {
                "drafter_checks": checks,
                "drafter_feedback": "",
                "verdicts": single_verdicts,
                "round_summaries": [*state.get("round_summaries", []), summary],
                "all_verifier_checks": [*state.get("all_verifier_checks", []), *checks],
            }

        return {
            "drafter_checks": checks,
            "drafter_feedback": "",
            "round_summaries": [*state.get("round_summaries", []), summary],
            "all_verifier_checks": [*state.get("all_verifier_checks", []), *checks],
        }

    def route_after_verify_drafter(state: DebateState) -> str:
        if enable_verifier and any(not c.passed for c in state["drafter_checks"]) and state["drafter_attempt"] < 2:
            return "drafter"
        if single_agent_only:
            return END
        return "adversarial"

    # ── Round 2: Adversarial Counsel ────────────────────────────────────────────
    async def adversarial_node(state: DebateState) -> dict[str, Any]:
        attempt = state.get("adversarial_attempt", 0) + 1
        timings = dict(state.get("timings", {}))
        timings.setdefault("r2_start", time.perf_counter())
        model_name = _model_for("adversarial")
        turn_id = f"r2-a{attempt}-{uuid.uuid4().hex[:6]}"
        emit("agent_status", {"role": "adversarial", "sub_role": "adversarial", "round": 2, "status": "thinking", "model": model_name, "attempt": attempt})
        allowed = ", ".join(state["allowed_ids"])
        claims_json = [c.model_dump() for c in state["drafter_claims"]]
        sys_prompt = _prompt_for_round("adversarial", allowed, is_small_model(model_name))
        user_prompt = f"Query: {state['query']}\n\nDrafter Claims:\n{claims_json}\n\nClauses:\n{state['context_text']}"
        if state.get("adversarial_feedback"):
            user_prompt += f"\n\nVERIFIER FEEDBACK (fix counter_quote verbatim):\n{state['adversarial_feedback']}"

        out = await _invoke_provider(
            client,
            system_prompt=sys_prompt,
            user_prompt=user_prompt,
            response_model=AdversarialOutput,
            model_override=model_name,
            temperature=settings.temperature_for_role("adversarial"),
            on_token=_make_token_cb(turn_id, 2, "adversarial", attempt, model_name),
        )
        emit("agent_token", {"turn_id": turn_id, "round": 2, "role": "adversarial", "model": model_name, "attempt": attempt, "delta": "", "done": True})
        usage = getattr(client, "last_usage", None)
        usage_summary = _record_usage(state.get("usage_summary") or _empty_usage_summary(models), "adversarial", model_name, usage)
        return {"adversarial_attempt": attempt, "objections": out.objections, "timings": timings, "usage_summary": usage_summary}

    def verify_adversarial_node(state: DebateState) -> dict[str, Any]:
        attempt = state["adversarial_attempt"]
        if not enable_verifier:
            checks = [
                VerifierResult(
                    agent="adversarial", round=2, attempt=attempt, target_id=o.claim_id, clause_id=o.clause_id,
                    clause_exists=True, match_score=1.0, passed=True, fuzzy_pass=False, match_type="exact_pass",
                    reason="Verifier disabled (ablation).", quote=o.counter_quote,
                    groundedness=_nli_for(state["clauses"], o.clause_id, o.reason),
                )
                for o in state["objections"]
            ]
        else:
            checks = [
                verify_quote_against_clauses(
                    agent="adversarial",
                    round_num=2,
                    attempt=attempt,
                    target_id=o.claim_id,
                    clause_id=o.clause_id,
                    quote=o.counter_quote,
                    clauses=state["clauses"],
                    threshold=verifier_threshold,
                    groundedness=_nli_for(state["clauses"], o.clause_id, o.reason),
                )
                for o in state["objections"]
            ]
        has_fail = enable_verifier and any(not c.passed for c in checks)
        if has_fail and attempt == 1:
            _log_failed(state, "adversarial", checks, "retry")
            emit("verifier_result", {"round": 2, "role": "adversarial", "attempt": 1, "retrying": True, "checks": [c.model_dump() for c in checks]})
            fb = "\n".join(f"- {c.target_id} ({c.clause_id}): {c.reason}" for c in checks if not c.passed)
            return {"adversarial_checks": checks, "adversarial_feedback": fb}

        if has_fail:
            _log_failed(state, "adversarial", checks, "refused")
        enriched = [
            o.model_copy(update={"verified": ch.passed, "fuzzy_pass": ch.fuzzy_pass, "match_score": ch.match_score, "char_span": ch.matched_span})
            for o, ch in zip(state["objections"], checks)
        ]
        claim_ids = {c.claim_id for c in state["drafter_claims"]}
        contested = sorted({o.claim_id for o in enriched if o.claim_id in claim_ids and (o.verified or o.severity == "major")})
        model_name = _model_for("adversarial")
        latency_ms = int((time.perf_counter() - state["timings"]["r2_start"]) * 1000)
        summary = _summarize_round(2, "adversarial", len(enriched), checks, attempt > 1, latency_ms)
        emit("agent_status", {"role": "adversarial", "sub_role": "adversarial", "round": 2, "status": "done", "model": model_name, "attempt": attempt})
        emit("agent_turn", {"round": 2, "role": "adversarial", "model": model_name, "attempt": attempt, "usage": getattr(client, "last_usage", None), "output": {"objections": [o.model_dump() for o in enriched]}})
        emit("verifier_result", {"round": 2, "role": "adversarial", "attempt": attempt, "retrying": False, "checks": [c.model_dump() for c in checks]})
        emit("debate_round_summary", summary.model_dump())
        return {
            "objections": enriched,
            "adversarial_checks": checks,
            "adversarial_feedback": "",
            "contested_claim_ids": contested,
            "round_summaries": [*state.get("round_summaries", []), summary],
            "all_verifier_checks": [*state.get("all_verifier_checks", []), *checks],
        }

    def route_after_verify_adversarial(state: DebateState) -> str:
        if enable_verifier and any(not c.passed for c in state["adversarial_checks"]) and state["adversarial_attempt"] < 2:
            return "adversarial"
        if enable_rebuttal and state.get("contested_claim_ids"):
            return "rebuttal"
        return "skip_rebuttal"

    # ── Round 3: Drafter Rebuttal (conditional) ─────────────────────────────────
    def skip_rebuttal_node(state: DebateState) -> dict[str, Any]:
        reason = "Skipped — rebuttal disabled (ablation)." if not enable_rebuttal else "Skipped — no contested claims required rebuttal."
        summary = _summarize_round(3, "drafter_rebuttal", 0, [], False, 0, skipped=True, skip_reason=reason)
        emit("debate_round_summary", summary.model_dump())
        return {
            "rebuttals": [],
            "rebuttal_checks": [],
            "round_summaries": [*state.get("round_summaries", []), summary],
        }

    async def rebuttal_node(state: DebateState) -> dict[str, Any]:
        attempt = state.get("rebuttal_attempt", 0) + 1
        timings = dict(state.get("timings", {}))
        timings.setdefault("r3_start", time.perf_counter())
        model_name = _model_for("drafter_rebuttal")
        turn_id = f"r3-a{attempt}-{uuid.uuid4().hex[:6]}"
        emit("agent_status", {"role": "drafter", "sub_role": "drafter_rebuttal", "round": 3, "status": "thinking", "model": model_name, "attempt": attempt})
        contested = set(state.get("contested_claim_ids", []))
        allowed = ", ".join(state["allowed_ids"])
        claims_json = [c.model_dump() for c in state["drafter_claims"] if c.claim_id in contested]
        objs_json = [o.model_dump() for o in state["objections"] if o.claim_id in contested]
        sys_prompt = _prompt_for_round("drafter_rebuttal", allowed, is_small_model(model_name))
        user_prompt = f"Query: {state['query']}\n\nContested Claims:\n{claims_json}\n\nObjections:\n{objs_json}\n\nClauses:\n{state['context_text']}"
        if state.get("rebuttal_feedback"):
            user_prompt += f"\n\nVERIFIER FEEDBACK (fix rebuttal_quote verbatim):\n{state['rebuttal_feedback']}"

        out = await _invoke_provider(
            client,
            system_prompt=sys_prompt,
            user_prompt=user_prompt,
            response_model=RebuttalOutput,
            model_override=model_name,
            temperature=settings.temperature_for_role("drafter_rebuttal"),
            on_token=_make_token_cb(turn_id, 3, "drafter_rebuttal", attempt, model_name),
        )
        emit("agent_token", {"turn_id": turn_id, "round": 3, "role": "drafter_rebuttal", "model": model_name, "attempt": attempt, "delta": "", "done": True})
        usage = getattr(client, "last_usage", None)
        usage_summary = _record_usage(state.get("usage_summary") or _empty_usage_summary(models), "drafter_rebuttal", model_name, usage)
        return {"rebuttal_attempt": attempt, "rebuttals": out.rebuttals, "timings": timings, "usage_summary": usage_summary}

    def verify_rebuttal_node(state: DebateState) -> dict[str, Any]:
        attempt = state["rebuttal_attempt"]
        if not enable_verifier:
            checks = [
                VerifierResult(
                    agent="drafter_rebuttal", round=3, attempt=attempt, target_id=r.claim_id, clause_id=r.clause_id,
                    clause_exists=True, match_score=1.0, passed=True, fuzzy_pass=False, match_type="exact_pass",
                    reason="Verifier disabled (ablation).", quote=r.rebuttal_quote,
                    groundedness=_nli_for(state["clauses"], r.clause_id, r.response),
                )
                for r in state["rebuttals"]
            ]
        else:
            checks = [
                verify_quote_against_clauses(
                    agent="drafter_rebuttal",
                    round_num=3,
                    attempt=attempt,
                    target_id=r.claim_id,
                    clause_id=r.clause_id,
                    quote=r.rebuttal_quote,
                    clauses=state["clauses"],
                    threshold=verifier_threshold,
                    groundedness=_nli_for(state["clauses"], r.clause_id, r.response),
                )
                for r in state["rebuttals"]
            ]
        has_fail = enable_verifier and any(not c.passed for c in checks)
        if has_fail and attempt == 1:
            _log_failed(state, "drafter_rebuttal", checks, "retry")
            emit("verifier_result", {"round": 3, "role": "drafter_rebuttal", "attempt": 1, "retrying": True, "checks": [c.model_dump() for c in checks]})
            fb = "\n".join(f"- {c.target_id} ({c.clause_id}): {c.reason}" for c in checks if not c.passed)
            return {"rebuttal_checks": checks, "rebuttal_feedback": fb}

        if has_fail:
            _log_failed(state, "drafter_rebuttal", checks, "refused")
        enriched = [
            r.model_copy(update={"verified": ch.passed, "fuzzy_pass": ch.fuzzy_pass, "match_score": ch.match_score, "char_span": ch.matched_span})
            for r, ch in zip(state["rebuttals"], checks)
        ]
        model_name = _model_for("drafter_rebuttal")
        latency_ms = int((time.perf_counter() - state["timings"]["r3_start"]) * 1000)
        summary = _summarize_round(3, "drafter_rebuttal", len(enriched), checks, attempt > 1, latency_ms)
        emit("agent_status", {"role": "drafter", "sub_role": "drafter_rebuttal", "round": 3, "status": "done", "model": model_name, "attempt": attempt})
        emit("agent_turn", {"round": 3, "role": "drafter_rebuttal", "model": model_name, "attempt": attempt, "usage": getattr(client, "last_usage", None), "output": {"rebuttals": [r.model_dump() for r in enriched]}})
        emit("verifier_result", {"round": 3, "role": "drafter_rebuttal", "attempt": attempt, "retrying": False, "checks": [c.model_dump() for c in checks]})
        emit("debate_round_summary", summary.model_dump())
        return {
            "rebuttals": enriched,
            "rebuttal_checks": checks,
            "rebuttal_feedback": "",
            "round_summaries": [*state.get("round_summaries", []), summary],
            "all_verifier_checks": [*state.get("all_verifier_checks", []), *checks],
        }

    def route_after_verify_rebuttal(state: DebateState) -> str:
        if enable_verifier and any(not c.passed for c in state["rebuttal_checks"]) and state["rebuttal_attempt"] < 2:
            return "rebuttal"
        return "mediator"

    # ── Round 4: Mediator ───────────────────────────────────────────────────────
    async def mediator_node(state: DebateState) -> dict[str, Any]:
        attempt = state.get("mediator_attempt", 0) + 1
        timings = dict(state.get("timings", {}))
        timings.setdefault("r4_start", time.perf_counter())
        model_name = _model_for("mediator")
        turn_id = f"r4-a{attempt}-{uuid.uuid4().hex[:6]}"
        emit("agent_status", {"role": "mediator", "sub_role": "mediator", "round": 4, "status": "thinking", "model": model_name, "attempt": attempt})
        allowed = ", ".join(state["allowed_ids"])
        claims_json = [c.model_dump() for c in state["drafter_claims"]]
        objs_json = [o.model_dump() for o in state["objections"] if o.verified]
        rebs_json = [r.model_dump() for r in state.get("rebuttals", []) if r.verified]
        sys_prompt = _prompt_for_round("mediator", allowed, is_small_model(model_name))
        user_prompt = (
            f"Query: {state['query']}\n\n"
            f"Claims: {claims_json}\n\nVerified Objections: {objs_json}\n\n"
            f"Verified Rebuttals: {rebs_json}\n\nClauses:\n{state['context_text']}"
        )
        if state.get("mediator_feedback"):
            user_prompt += f"\n\nVERIFIER FEEDBACK (fix quote verbatim):\n{state['mediator_feedback']}"

        out = await _invoke_provider(
            client,
            system_prompt=sys_prompt,
            user_prompt=user_prompt,
            response_model=MediatorOutput,
            model_override=model_name,
            temperature=settings.temperature_for_role("mediator"),
            on_token=_make_token_cb(turn_id, 4, "mediator", attempt, model_name),
        )
        emit("agent_token", {"turn_id": turn_id, "round": 4, "role": "mediator", "model": model_name, "attempt": attempt, "delta": "", "done": True})
        usage = getattr(client, "last_usage", None)
        usage_summary = _record_usage(state.get("usage_summary") or _empty_usage_summary(models), "mediator", model_name, usage)
        return {"mediator_attempt": attempt, "verdicts": out.verdicts, "timings": timings, "usage_summary": usage_summary}

    def verify_mediator_node(state: DebateState) -> dict[str, Any]:
        attempt = state["mediator_attempt"]
        if not enable_verifier:
            checks = [
                VerifierResult(
                    agent="mediator", round=4, attempt=attempt, target_id=v.claim_id, clause_id=v.clause_id,
                    clause_exists=True, match_score=1.0, passed=True, fuzzy_pass=False, match_type="exact_pass",
                    reason="Verifier disabled (ablation).", quote=v.quote,
                    groundedness=_nli_for(state["clauses"], v.clause_id, v.finding),
                )
                for v in state["verdicts"]
            ]
        else:
            checks = [
                verify_quote_against_clauses(
                    agent="mediator",
                    round_num=4,
                    attempt=attempt,
                    target_id=v.claim_id,
                    clause_id=v.clause_id,
                    quote=v.quote,
                    clauses=state["clauses"],
                    threshold=verifier_threshold,
                    groundedness=_nli_for(state["clauses"], v.clause_id, v.finding),
                )
                for v in state["verdicts"]
            ]
        has_fail = enable_verifier and any(not c.passed for c in checks)
        if has_fail and attempt == 1:
            _log_failed(state, "mediator", checks, "retry")
            emit("verifier_result", {"round": 4, "role": "mediator", "attempt": 1, "retrying": True, "checks": [c.model_dump() for c in checks]})
            fb = "\n".join(f"- {c.target_id} ({c.clause_id}): {c.reason}" for c in checks if not c.passed)
            return {"mediator_checks": checks, "mediator_feedback": fb}

        if has_fail:
            _log_failed(state, "mediator", checks, "refused")

        verified_objs = [o for o in state["objections"] if o.verified]
        final_verdicts = _enforce_mediator_verdicts(
            state["verdicts"],
            checks,
            verified_objs,
            state.get("rebuttals", []),
            state["clauses"],
            enforce_verifier=enable_verifier,
        )
        model_name = _model_for("mediator")
        latency_ms = int((time.perf_counter() - state["timings"]["r4_start"]) * 1000)
        summary = _summarize_round(4, "mediator", len(final_verdicts), checks, attempt > 1, latency_ms)
        emit("agent_status", {"role": "mediator", "sub_role": "mediator", "round": 4, "status": "done", "model": model_name, "attempt": attempt})
        emit("agent_turn", {"round": 4, "role": "mediator", "model": model_name, "attempt": attempt, "usage": getattr(client, "last_usage", None), "output": {"verdicts": [v.model_dump() for v in final_verdicts]}})
        emit("verifier_result", {"round": 4, "role": "mediator", "attempt": attempt, "retrying": False, "checks": [c.model_dump() for c in checks]})
        emit("debate_round_summary", summary.model_dump())
        return {
            "verdicts": final_verdicts,
            "mediator_checks": checks,
            "mediator_feedback": "",
            "round_summaries": [*state.get("round_summaries", []), summary],
            "all_verifier_checks": [*state.get("all_verifier_checks", []), *checks],
        }

    def route_after_verify_mediator(state: DebateState) -> str:
        if enable_verifier and any(not c.passed for c in state["mediator_checks"]) and state["mediator_attempt"] < 2:
            return "mediator"
        return END

    graph = StateGraph(DebateState)
    graph.add_node("drafter", drafter_node)
    graph.add_node("verify_drafter", verify_drafter_node)
    graph.add_node("adversarial", adversarial_node)
    graph.add_node("verify_adversarial", verify_adversarial_node)
    graph.add_node("skip_rebuttal", skip_rebuttal_node)
    graph.add_node("rebuttal", rebuttal_node)
    graph.add_node("verify_rebuttal", verify_rebuttal_node)
    graph.add_node("mediator", mediator_node)
    graph.add_node("verify_mediator", verify_mediator_node)

    graph.set_entry_point("drafter")
    graph.add_edge("drafter", "verify_drafter")
    graph.add_conditional_edges("verify_drafter", route_after_verify_drafter, {"drafter": "drafter", "adversarial": "adversarial", END: END})
    graph.add_edge("adversarial", "verify_adversarial")
    graph.add_conditional_edges(
        "verify_adversarial",
        route_after_verify_adversarial,
        {"adversarial": "adversarial", "rebuttal": "rebuttal", "skip_rebuttal": "skip_rebuttal"},
    )
    graph.add_edge("skip_rebuttal", "mediator")
    graph.add_edge("rebuttal", "verify_rebuttal")
    graph.add_conditional_edges("verify_rebuttal", route_after_verify_rebuttal, {"rebuttal": "rebuttal", "mediator": "mediator"})
    graph.add_edge("mediator", "verify_mediator")
    graph.add_conditional_edges("verify_mediator", route_after_verify_mediator, {"mediator": "mediator", END: END})
    return graph.compile()


async def run_debate_pipeline(
    *,
    contract_id: str,
    query: str,
    clauses: list[ClauseNode],
    hits: list[RetrievalHit],
    client: Any,
    emitter: Optional[EventEmitter] = None,
    verifier_log_path: Optional[Path] = None,
    verifier_threshold: float = 0.90,
    agent_models: Optional[dict[str, str]] = None,
    nli_checker: Optional[NLIGroundednessChecker] = None,
    enable_verifier: bool = True,
    enable_rebuttal: bool = True,
    single_agent_only: bool = False,
) -> DebateState:
    models = agent_models or {
        "drafter": getattr(client, "model", ""),
        "adversarial": getattr(client, "model", ""),
        "mediator": getattr(client, "model", ""),
    }
    app = build_debate_graph(
        client,
        emitter=emitter,
        verifier_log_path=verifier_log_path,
        verifier_threshold=verifier_threshold,
        agent_models=models,
        nli_checker=nli_checker,
        enable_verifier=enable_verifier,
        enable_rebuttal=enable_rebuttal,
        single_agent_only=single_agent_only,
    )
    initial_state: DebateState = {
        "contract_id": contract_id,
        "query": query,
        "clauses": clauses,
        "retrieved_hits": hits,
        "context_text": _format_context(hits),
        "allowed_ids": [h.id for h in hits],
        "round_summaries": [],
        "all_verifier_checks": [],
        "usage_summary": _empty_usage_summary(models),
        "timings": {},
    }
    return await app.ainvoke(initial_state)
