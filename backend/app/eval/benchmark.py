"""Single-agent latency benchmark and CUAD evaluation metrics for ClauseGuard.

Implements:
1. Single-agent-call benchmark to set timeout and estimate full evaluation runtime.
2. Wrong-citation rate = cited spans with ZERO overlap with the CUAD gold span.
3. Verifier failure rate reported separately from wrong-citation rate.
4. 50/50 validation/test split with separate retrieval vs gate (tau/delta) tuning
   optimizing abstention F1 subject to a false-refusal ceiling.
"""

from __future__ import annotations

import asyncio
import time
from typing import Iterable, Optional

from app.agents.ollama_client import OllamaStructuredClient
from app.models import DrafterOutput, GateConfig


def spans_overlap(a: tuple[int, int], b: tuple[int, int]) -> bool:
    return a[0] < b[1] and a[1] > b[0]


def compute_wrong_citation_and_verifier_rates(
    *,
    cited_records: Iterable[dict],
) -> dict[str, float]:
    """Compute wrong-citation rate (no overlap with gold span) separately from verifier failure rate.

    Each record expects:
      - cited_span: tuple[int, int] | None
      - gold_spans: list[tuple[int, int]]
      - verifier_passed: bool
    """
    records = list(cited_records)
    if not records:
        return {"wrong_citation_rate": 0.0, "verifier_failure_rate": 0.0}

    wrong_citations = 0
    verifier_failures = 0
    for rec in records:
        cspan = rec.get("cited_span")
        gspans = rec.get("gold_spans") or []
        if not cspan or not any(spans_overlap(cspan, gs) for gs in gspans):
            wrong_citations += 1
        if not rec.get("verifier_passed", False):
            verifier_failures += 1

    n = len(records)
    return {
        "wrong_citation_rate": round(wrong_citations / n, 4),
        "verifier_failure_rate": round(verifier_failures / n, 4),
    }


def split_50_50_stratified(items: list[dict], seed_key: str = "contract_id") -> tuple[list[dict], list[dict]]:
    """Deterministic 50/50 validation/test split grouped by contract_id to prevent leakage."""
    groups: dict[str, list[dict]] = {}
    for it in items:
        groups.setdefault(str(it.get(seed_key, "default")), []).append(it)

    val_items: list[dict] = []
    test_items: list[dict] = []
    for idx, key in enumerate(sorted(groups.keys())):
        if idx % 2 == 0:
            val_items.extend(groups[key])
        else:
            test_items.extend(groups[key])
    return val_items, test_items


def tune_gate_for_abstention_f1(
    validation_records: list[dict],
    *,
    false_refusal_limit: float = 0.15,
) -> GateConfig:
    """Tune tau and delta on validation sigmoid scores (s1, s2, a) to maximize abstention F1
    subject to false_refusal_rate <= false_refusal_limit.
    """
    best_cfg: Optional[GateConfig] = None
    best_f1 = -1.0

    for tau in (0.25, 0.30, 0.35, 0.40, 0.42, 0.45, 0.50, 0.55, 0.60):
        for delta in (0.02, 0.04, 0.05, 0.08):
            tr = fr = ans_total = oos_total = 0
            for rec in validation_records:
                s1 = float(rec["s1_sigmoid"])
                s2 = float(rec["s2_sigmoid"])
                a = float(rec["agreement"])
                margin = max(0.0, s1 - s2)
                k = 0.60 * s1 + 0.25 * margin + 0.15 * a
                passed = (k >= tau) and (margin >= delta)
                is_oos = bool(rec["is_out_of_scope"])
                if is_oos:
                    oos_total += 1
                    if not passed:
                        tr += 1
                else:
                    ans_total += 1
                    if not passed:
                        fr += 1

            fr_rate = fr / max(1, ans_total)
            if fr_rate > false_refusal_limit:
                continue
            prec = tr / max(1, tr + fr) if (tr + fr) > 0 else 0.0
            rec_rate = tr / max(1, oos_total) if oos_total > 0 else 0.0
            f1 = (2 * prec * rec_rate / (prec + rec_rate)) if (prec + rec_rate) > 0 else 0.0
            if f1 > best_f1:
                best_f1 = f1
                best_cfg = GateConfig(w1=0.60, w2=0.25, w3=0.15, tau=tau, delta=delta, use_reranker=True)

    return best_cfg or GateConfig(w1=0.60, w2=0.25, w3=0.15, tau=0.42, delta=0.05, use_reranker=True)


async def benchmark_single_agent_call(
    client: OllamaStructuredClient,
    *,
    num_eval_queries: int = 100,
    avg_turns_per_query: float = 3.5,
) -> dict:
    """Measure one structured agent call and estimate timeouts + full evaluation wall-clock time."""
    t0 = time.perf_counter()
    await client.generate_structured(
        system_prompt="Return a single valid Claim citing SEC-1.1 verbatim.",
        user_prompt=(
            "Query: What is the liability cap?\n"
            "Clause SEC-1.1: Liability shall not exceed fees paid in the preceding twelve months."
        ),
        response_model=DrafterOutput,
    )
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    recommended_timeout_s = max(15.0, round((elapsed_ms / 1000.0) * 3.0, 1))
    est_total_s = round((elapsed_ms / 1000.0) * avg_turns_per_query * num_eval_queries, 1)
    return {
        "single_call_ms": round(elapsed_ms, 1),
        "recommended_timeout_seconds": recommended_timeout_s,
        "estimated_full_eval_seconds": est_total_s,
        "estimated_full_eval_minutes": round(est_total_s / 60.0, 1),
    }


if __name__ == "__main__":
    result = asyncio.run(benchmark_single_agent_call(OllamaStructuredClient()))
    print(result)
