"""Agent ablation evaluation keeping OFFLINE and EXTERNAL model results strictly separated.

Ablation variants:
  (a) single_agent_verifier
  (b) three_agent_no_rebuttal
  (c) full_three_agent
  (d) full_no_verifier
  (e) full_no_gate
"""

from __future__ import annotations

import asyncio
import csv
import time
from pathlib import Path
from typing import Any, Callable

from app.agents.debate_graph import run_debate_pipeline
from app.retrieval.gate import evaluate_confidence_gate
from app.models import GateConfig

ABLATION_CONFIGS = [
    {"id": "single_agent_verifier", "label": "(a) Single-agent + Verifier", "single": True, "rebuttal": False, "verifier": True, "gate": True},
    {"id": "three_agent_no_rebuttal", "label": "(b) Three-agent (no rebuttal)", "single": False, "rebuttal": False, "verifier": True, "gate": True},
    {"id": "full_three_agent", "label": "(c) Full Three-agent", "single": False, "rebuttal": True, "verifier": True, "gate": True},
    {"id": "full_no_verifier", "label": "(d) Full (no verifier)", "single": False, "rebuttal": True, "verifier": False, "gate": True},
    {"id": "full_no_gate", "label": "(e) Full (no Gate)", "single": False, "rebuttal": True, "verifier": True, "gate": False},
]


async def run_ablations_for_provider(
    *,
    run_mode: str,
    provider_label: str,
    model_label: str,
    cases: list[dict[str, Any]],
    store: Any,
    client_factory: Callable[[], Any],
    gate_config: GateConfig,
    out_dir: Path,
    seed: int = 42,
) -> list[dict[str, Any]]:
    """Run all 5 ablations for a single provider mode and save its own dedicated CSV table."""
    out_dir.mkdir(parents=True, exist_ok=True)
    rows: list[dict[str, Any]] = []
    client = client_factory()

    for ab in ABLATION_CONFIGS:
        wrong_cites = 0
        verifier_fails = 0
        total_checks = 0
        entailed_count = 0
        nli_total = 0
        latencies: list[float] = []
        total_tokens = 0
        tp = fp = fn = 0

        for case in cases:
            cid = case["contract_id"]
            t0 = time.perf_counter()
            retrieval = store.search(cid, case["query"], mode="clause", top_k=5, use_reranker=True)
            if ab["gate"]:
                gate = evaluate_confidence_gate(retrieval, gate_config)
                if not gate.passed:
                    latencies.append((time.perf_counter() - t0) * 1000)
                    continue

            state = await run_debate_pipeline(
                contract_id=cid,
                query=case["query"],
                clauses=case["clauses"],
                hits=retrieval.hits,
                client=client,
                enable_verifier=ab["verifier"],
                enable_rebuttal=ab["rebuttal"],
                single_agent_only=ab["single"],
            )
            latencies.append((time.perf_counter() - t0) * 1000)
            checks = state.get("all_verifier_checks", [])
            verdicts = state.get("verdicts", [])
            gold = case.get("gold_spans") or []

            total_tokens += int((state.get("usage_summary") or {}).get("total_tokens", 0))
            for ch in checks:
                total_checks += 1
                if not ch.passed:
                    verifier_fails += 1
                if ch.groundedness and ch.groundedness.label != "unavailable":
                    nli_total += 1
                    if ch.groundedness.label == "entailed":
                        entailed_count += 1

            for v in verdicts:
                if v.char_span and gold:
                    hit = any(v.char_span[0] < g[1] and v.char_span[1] > g[0] for g in gold)
                    if not hit:
                        wrong_cites += 1
                    if v.risk_level in ("high", "critical"):
                        if hit:
                            tp += 1
                        else:
                            fp += 1
                elif gold:
                    fn += 1

        prec = tp / max(1, tp + fp)
        rec = tp / max(1, tp + fn)
        n = max(1, len(cases))
        rows.append(
            {
                "run_mode": run_mode,
                "provider": provider_label,
                "model": model_label,
                "ablation": ab["id"],
                "label": ab["label"],
                "seed": seed,
                "cases": len(cases),
                "wrong_citation_rate": round(wrong_cites / n, 4),
                "verifier_fail_rate": round(verifier_fails / max(1, total_checks), 4),
                "groundedness_entailed_rate": round(entailed_count / max(1, nli_total), 4),
                "issue_precision": round(prec, 4),
                "issue_recall": round(rec, 4),
                "avg_latency_ms": round(sum(latencies) / max(1, len(latencies)), 1),
                "total_tokens": total_tokens,
            }
        )

    csv_name = f"ablations_{run_mode}_{provider_label}.csv"
    csv_path = out_dir / csv_name
    with csv_path.open("w", newline="", encoding="utf-8") as fh:
        writer = csv.DictWriter(fh, fieldnames=list(rows[0].keys()) if rows else ["ablation"])
        writer.writeheader()
        writer.writerows(rows)
    return rows


def format_separate_markdown_tables(offline_rows: list[dict[str, Any]], external_rows: list[dict[str, Any]]) -> str:
    """Render strictly separate Markdown tables for offline-local vs external-API models."""
    def _table(title: str, rows: list[dict[str, Any]]) -> str:
        lines = [f"### {title}", ""]
        if not rows:
            lines.append("_Not yet executed in this environment._")
            lines.append("")
            return "\n".join(lines)
        lines.append("| Variant | Model | Wrong-Cite | Verifier Fail | Grounded (NLI) | Prec | Rec | Avg Latency (ms) | Tokens |")
        lines.append("| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |")
        for r in rows:
            lines.append(
                f"| {r['label']} | `{r['model']}` | {r['wrong_citation_rate']:.1%} | "
                f"{r['verifier_fail_rate']:.1%} | {r['groundedness_entailed_rate']:.1%} | "
                f"{r['issue_precision']:.2f} | {r['issue_recall']:.2f} | {r['avg_latency_ms']:.1f} | {r['total_tokens']} |"
            )
        lines.append("")
        return "\n".join(lines)

    return _table("Offline Local Model Ablations (Ollama — never mixed with external)", offline_rows) + "\n" + _table(
        "External API Model Ablations (OpenRouter / Gemini — never mixed with offline)", external_rows
    )
