"""Retrieval evaluation (no LLM): clause-level vs fixed token-level chunking on CUAD.

Outputs CSV and optional matplotlib chart under eval/results/.
"""

from __future__ import annotations

import csv
import json
from pathlib import Path
from typing import Any

from eval.metrics import compute_retrieval_metrics
from eval.split_guard import split_contracts_50_50


def load_cuad_cases(cuad_json: Path, *, max_contracts: int = 50) -> list[dict[str, Any]]:
    """Parse CUAD_v1.json into contract-grouped QA cases including unanswerable queries."""
    raw = json.loads(cuad_json.read_text(encoding="utf-8"))
    cases: list[dict[str, Any]] = []
    for doc_idx, entry in enumerate(raw.get("data", [])[:max_contracts]):
        title = entry.get("title", f"cuad-{doc_idx}")
        for para_idx, para in enumerate(entry.get("paragraphs", [])):
            context = para.get("context", "")
            for qa in para.get("qas", []):
                answers = qa.get("answers") or []
                gold_spans = [
                    (int(a["answer_start"]), int(a["answer_start"]) + len(a["text"]))
                    for a in answers
                    if a.get("text")
                ]
                cases.append(
                    {
                        "case_id": qa.get("id", f"{doc_idx}-{para_idx}"),
                        "contract_id": f"cuad-{doc_idx}",
                        "title": title,
                        "context": context,
                        "query": qa.get("question", ""),
                        "gold_spans": gold_spans,
                        "is_unanswerable": bool(qa.get("is_impossible", len(gold_spans) == 0)),
                    }
                )
    return cases


def run_retrieval_comparison(
    cases: list[dict[str, Any]],
    store: Any,
    *,
    out_dir: Path,
    seed: int = 42,
    top_k: int = 5,
) -> dict[str, Any]:
    """Compare hierarchical clause segmentation vs 512-token fixed chunk baseline (no LLM)."""
    from app.ingestion.parser import parse_text_bytes
    from app.ingestion.segmenter import segment_contract, segment_fixed_chunks

    out_dir.mkdir(parents=True, exist_ok=True)
    split = split_contracts_50_50(cases, seed=seed)
    test_cases = split.unlock_test_for_frozen_eval(frozen=True)

    indexed: set[str] = set()
    clause_records: list[dict[str, Any]] = []
    chunk_records: list[dict[str, Any]] = []

    for case in test_cases:
        cid = case["contract_id"]
        if cid not in indexed:
            parsed = parse_text_bytes(case["context"].encode("utf-8"), "txt")
            clauses, _w, _d = segment_contract(parsed)
            chunks = segment_fixed_chunks(parsed)
            store.index_contract(cid, clauses, chunks)
            indexed.add(cid)

        c_res = store.search(cid, case["query"], mode="clause", top_k=top_k, use_reranker=True)
        k_res = store.search(cid, case["query"], mode="chunk", top_k=top_k, use_reranker=True)

        clause_records.append(
            {
                "case_id": case["case_id"],
                "contract_id": cid,
                "gold_spans": case["gold_spans"],
                "is_unanswerable": case["is_unanswerable"],
                "retrieved_spans": [tuple(h.char_span) for h in c_res.hits],
                "s1_sigmoid": float(c_res.hits[0].rerank_score or 0.0) if c_res.hits else 0.0,
                "s2_sigmoid": float(c_res.hits[1].rerank_score or 0.0) if len(c_res.hits) > 1 else 0.0,
                "agreement": float(c_res.agreement),
                "top_hit": bool(
                    c_res.hits
                    and case["gold_spans"]
                    and any(c_res.hits[0].char_span[0] < g[1] and c_res.hits[0].char_span[1] > g[0] for g in case["gold_spans"])
                ),
            }
        )
        chunk_records.append(
            {
                "case_id": case["case_id"],
                "contract_id": cid,
                "gold_spans": case["gold_spans"],
                "is_unanswerable": case["is_unanswerable"],
                "retrieved_spans": [tuple(h.char_span) for h in k_res.hits],
                "s1_sigmoid": float(k_res.hits[0].rerank_score or 0.0) if k_res.hits else 0.0,
                "s2_sigmoid": float(k_res.hits[1].rerank_score or 0.0) if len(k_res.hits) > 1 else 0.0,
                "agreement": float(k_res.agreement),
                "top_hit": bool(
                    k_res.hits
                    and case["gold_spans"]
                    and any(k_res.hits[0].char_span[0] < g[1] and k_res.hits[0].char_span[1] > g[0] for g in case["gold_spans"])
                ),
            }
        )

    clause_metrics = compute_retrieval_metrics(clause_records, seed=seed)
    chunk_metrics = compute_retrieval_metrics(chunk_records, seed=seed)

    csv_path = out_dir / "retrieval_comparison.csv"
    with csv_path.open("w", newline="", encoding="utf-8") as fh:
        writer = csv.DictWriter(
            fh,
            fieldnames=["mode", "count", "hit_at_1", "hit_at_3", "hit_at_5", "mrr", "wrong_citation_rate", "partial_overlap_rate", "ci_hit_at_3", "ci_mrr"],
        )
        writer.writeheader()
        writer.writerow({"mode": "clause_level", **clause_metrics})
        writer.writerow({"mode": "token_chunk_512", **chunk_metrics})

    # Generate matplotlib comparison chart if matplotlib is installed
    chart_path = out_dir / "retrieval_comparison.png"
    try:
        import matplotlib

        matplotlib.use("Agg")
        import matplotlib.pyplot as plt

        labels = ["Hit@1", "Hit@3", "Hit@5", "MRR", "Wrong-Cite", "Partial-Overlap"]
        c_vals = [clause_metrics["hit_at_1"], clause_metrics["hit_at_3"], clause_metrics["hit_at_5"], clause_metrics["mrr"], clause_metrics["wrong_citation_rate"], clause_metrics["partial_overlap_rate"]]
        k_vals = [chunk_metrics["hit_at_1"], chunk_metrics["hit_at_3"], chunk_metrics["hit_at_5"], chunk_metrics["mrr"], chunk_metrics["wrong_citation_rate"], chunk_metrics["partial_overlap_rate"]]
        x = list(range(len(labels)))
        width = 0.36
        fig, ax = plt.subplots(figsize=(9, 4.8))
        ax.bar([i - width / 2 for i in x], c_vals, width, label="Clause-level (hierarchical)", color="#D4AF6A")
        ax.bar([i + width / 2 for i in x], k_vals, width, label="Token-level (512 / 64 overlap)", color="#64748B")
        ax.set_xticks(x)
        ax.set_xticklabels(labels)
        ax.set_ylim(0, 1.0)
        ax.set_ylabel("Rate / Score")
        ax.set_title("CUAD Retrieval: Clause-Level vs Token-Level (Test Split)")
        ax.legend()
        ax.grid(axis="y", alpha=0.25)
        fig.tight_layout()
        fig.savefig(chart_path, dpi=150)
        plt.close(fig)
    except ImportError:
        chart_path = None  # type: ignore[assignment]

    return {
        "seed": seed,
        "test_cases": len(test_cases),
        "clause_level": clause_metrics,
        "token_chunk_512": chunk_metrics,
        "csv_path": str(csv_path),
        "chart_path": str(chart_path) if chart_path else None,
        "clause_case_records": clause_records,
    }
