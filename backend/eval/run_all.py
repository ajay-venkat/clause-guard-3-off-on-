"""One-command reproducible evaluation orchestrator (`make eval`).

Runs:
1. Retrieval comparison (no LLM): clause-level vs 512-token fixed chunks.
2. Confidence Gate tuning (dev split ONLY, test split guarded) + held-out test curve.
3. Optional 5-variant agent ablations (offline and external saved in separate tables).
4. Writes CSVs, matplotlib charts, eval/results/RESULTS.md, and eval/results/summary.json.
"""

from __future__ import annotations

import argparse
import asyncio
import json
from datetime import datetime, timezone
from pathlib import Path

from eval.ablation_eval import format_separate_markdown_tables, run_ablations_for_provider
from eval.gate_eval import run_gate_evaluation
from eval.retrieval_eval import load_cuad_cases, run_retrieval_comparison
from eval.split_guard import split_contracts_50_50


def write_results_markdown(
    *,
    out_dir: Path,
    retrieval: dict,
    gate: dict,
    offline_ablations: list[dict],
    external_ablations: list[dict],
    seed: int,
) -> Path:
    cl = retrieval["clause_level"]
    ck = retrieval["token_chunk_512"]
    gt = gate["test_metrics"]
    cfg = gate["tuned_on_dev"]["config"]

    md = f"""# ClauseGuard Evaluation Results

Generated: `{datetime.now(timezone.utc).isoformat()}` · Seed: `{seed}` · Split: contract-stratified 50/50 dev/test (test split read-only during tuning).

## 1. Retrieval Comparison (No LLM, Test Split)

| Chunking Strategy | Cases | Hit@1 | Hit@3 (95% CI) | Hit@5 | MRR (95% CI) | Wrong-Cite Rate | Partial-Overlap Rate |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Clause-level (hierarchical) | {cl['count']} | {cl['hit_at_1']:.1%} | {cl['hit_at_3']:.1%} [{cl['ci_hit_at_3'][0]:.2f}, {cl['ci_hit_at_3'][1]:.2f}] | {cl['hit_at_5']:.1%} | {cl['mrr']:.3f} [{cl['ci_mrr'][0]:.2f}, {cl['ci_mrr'][1]:.2f}] | {cl['wrong_citation_rate']:.1%} | {cl['partial_overlap_rate']:.1%} |
| Token-level (512 / 64 overlap) | {ck['count']} | {ck['hit_at_1']:.1%} | {ck['hit_at_3']:.1%} [{ck['ci_hit_at_3'][0]:.2f}, {ck['ci_hit_at_3'][1]:.2f}] | {ck['hit_at_5']:.1%} | {ck['mrr']:.3f} [{ck['ci_mrr'][0]:.2f}, {ck['ci_mrr'][1]:.2f}] | {ck['wrong_citation_rate']:.1%} | {ck['partial_overlap_rate']:.1%} |

## 2. Confidence Gate (Tuned on Dev ONLY → Frozen `{gate['tuned_on_dev']['fingerprint']}` → Test Split)

- Frozen config: `w1={cfg['w1']}, w2={cfg['w2']}, w3={cfg['w3']}, tau={cfg['tau']}, delta={cfg['delta']}`
- Answerable: `{gt['answerable_count']}` · Unanswerable: `{gt['unanswerable_count']}`

| Metric | Held-Out Test Value |
| :--- | ---: |
| Coverage (answered fraction) | {gt['coverage']:.1%} |
| Answered Accuracy | {gt['answered_accuracy']:.1%} |
| Refusal Precision | {gt['refusal_precision']:.1%} |
| True Refusal Rate | {gt['true_refusal_rate']:.1%} |
| False Refusal Rate | {gt['false_refusal_rate']:.1%} |
| Abstention F1 | {gt['abstention_f1']:.3f} |

## 3. Agent Ablations (Offline vs. External Reported Separately)

{format_separate_markdown_tables(offline_ablations, external_ablations)}
"""
    md_path = out_dir / "RESULTS.md"
    md_path.write_text(md, encoding="utf-8")
    return md_path


def main() -> None:
    parser = argparse.ArgumentParser(description="Run reproducible ClauseGuard evaluation suite.")
    parser.add_argument("--cuad", default="data/cuad/CUAD_v1.json", help="Path to cached CUAD_v1.json")
    parser.add_argument("--out", default="eval/results", help="Output directory for CSVs, PNGs, and RESULTS.md")
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--max-contracts", type=int, default=50)
    parser.add_argument("--run-offline-ablations", action="store_true")
    parser.add_argument("--run-external-ablations", action="store_true")
    args = parser.parse_args()

    cuad_path = Path(args.cuad)
    if not cuad_path.exists():
        raise SystemExit(
            f"CUAD dataset not found at {cuad_path}. Run: python3 -m backend.eval.download_cuad --out data/cuad"
        )

    from app.config import settings
    from app.models import GateConfig
    from app.retrieval.store import ChromaDBStore

    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    cases = load_cuad_cases(cuad_path, max_contracts=args.max_contracts)
    store = ChromaDBStore(use_in_memory=True)

    retrieval = run_retrieval_comparison(cases, store, out_dir=out_dir, seed=args.seed)
    gate_split = split_contracts_50_50(retrieval["clause_case_records"], seed=args.seed)
    gate = run_gate_evaluation(gate_split, out_dir=out_dir, false_refusal_limit=settings.false_refusal_limit)

    offline_rows: list[dict] = []
    external_rows: list[dict] = []
    frozen = gate["tuned_on_dev"]["config"]
    gate_cfg = GateConfig(w1=frozen["w1"], w2=frozen["w2"], w3=frozen["w3"], tau=frozen["tau"], delta=frozen["delta"], use_reranker=True)

    if args.run_offline_ablations:
        from app.agents.providers import OllamaProvider

        offline_rows = asyncio.run(
            run_ablations_for_provider(
                run_mode="offline",
                provider_label="ollama",
                model_label=settings.ollama_model,
                cases=retrieval["clause_case_records"][:10],
                store=store,
                client_factory=lambda: OllamaProvider(),
                gate_config=gate_cfg,
                out_dir=out_dir,
                seed=args.seed,
            )
        )

    if args.run_external_ablations:
        from app.agents.external_providers import OpenRouterProvider

        external_rows = asyncio.run(
            run_ablations_for_provider(
                run_mode="external",
                provider_label="openrouter",
                model_label=settings.safe_model_map()["drafter"],
                cases=retrieval["clause_case_records"][:10],
                store=store,
                client_factory=lambda: OpenRouterProvider(),
                gate_config=gate_cfg,
                out_dir=out_dir,
                seed=args.seed,
            )
        )

    md_path = write_results_markdown(
        out_dir=out_dir,
        retrieval=retrieval,
        gate=gate,
        offline_ablations=offline_rows,
        external_ablations=external_rows,
        seed=args.seed,
    )
    summary_payload = {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "seed": args.seed,
        "retrieval": {k: v for k, v in retrieval.items() if k != "clause_case_records"},
        "gate": gate,
        "offline_ablations": offline_rows,
        "external_ablations": external_rows,
        "results_markdown": str(md_path),
    }
    (out_dir / "summary.json").write_text(json.dumps(summary_payload, indent=2), encoding="utf-8")
    print(f"[EVAL] Complete. Wrote {md_path} and {out_dir / 'summary.json'}")


if __name__ == "__main__":
    main()
