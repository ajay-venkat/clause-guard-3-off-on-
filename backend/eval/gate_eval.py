"""Confidence Gate tuning & held-out evaluation using read-only test-split guard.

Tunes (w1, w2, w3, tau, delta) on the dev split ONLY, freezes them with a SHA-256
fingerprint, then unlocks the test split ONCE to report final abstention metrics
and coverage-vs-accuracy curve.
"""

from __future__ import annotations

import csv
from pathlib import Path
from typing import Any

from eval.metrics import compute_coverage_curve, evaluate_gate_metrics
from eval.split_guard import StratifiedSplit, hash_frozen_config

WEIGHT_CANDIDATES = (
    (0.60, 0.25, 0.15),
    (0.55, 0.25, 0.20),
    (0.70, 0.20, 0.10),
    (0.50, 0.30, 0.20),
)
TAU_CANDIDATES = (0.25, 0.30, 0.35, 0.40, 0.42, 0.45, 0.50, 0.55, 0.60, 0.65)
DELTA_CANDIDATES = (0.02, 0.04, 0.05, 0.08, 0.10)


def tune_gate_on_dev_only(
    split: StratifiedSplit[dict[str, Any]],
    *,
    false_refusal_limit: float = 0.15,
) -> dict[str, Any]:
    """Grid-search Gate weights and thresholds using split.get_dev_for_tuning() ONLY."""
    dev_records = split.get_dev_for_tuning()
    best_cfg: dict[str, float] | None = None
    best_f1 = -1.0

    for w1, w2, w3 in WEIGHT_CANDIDATES:
        for tau in TAU_CANDIDATES:
            for delta in DELTA_CANDIDATES:
                metrics = evaluate_gate_metrics(dev_records, w1=w1, w2=w2, w3=w3, tau=tau, delta=delta)
                if metrics["false_refusal_rate"] > false_refusal_limit:
                    continue
                if metrics["abstention_f1"] > best_f1:
                    best_f1 = metrics["abstention_f1"]
                    best_cfg = {"w1": w1, "w2": w2, "w3": w3, "tau": tau, "delta": delta}

    frozen_cfg = best_cfg or {"w1": 0.60, "w2": 0.25, "w3": 0.15, "tau": 0.42, "delta": 0.05}
    fingerprint = hash_frozen_config(frozen_cfg)
    return {"config": frozen_cfg, "fingerprint": fingerprint, "dev_best_f1": round(max(0.0, best_f1), 4)}


def run_gate_evaluation(
    split: StratifiedSplit[dict[str, Any]],
    *,
    out_dir: Path,
    false_refusal_limit: float = 0.15,
) -> dict[str, Any]:
    """Tune on dev, freeze, then evaluate on test split ONCE."""
    out_dir.mkdir(parents=True, exist_ok=True)
    tuned = tune_gate_on_dev_only(split, false_refusal_limit=false_refusal_limit)
    cfg = tuned["config"]

    # Explicitly unlock held-out test split only AFTER tuning is frozen
    test_records = split.unlock_test_for_frozen_eval(frozen=True)
    test_metrics = evaluate_gate_metrics(
        test_records,
        w1=cfg["w1"],
        w2=cfg["w2"],
        w3=cfg["w3"],
        tau=cfg["tau"],
        delta=cfg["delta"],
    )
    curve = compute_coverage_curve(
        test_records,
        w1=cfg["w1"],
        w2=cfg["w2"],
        w3=cfg["w3"],
        delta=cfg["delta"],
    )

    csv_path = out_dir / "gate_curve.csv"
    with csv_path.open("w", newline="", encoding="utf-8") as fh:
        writer = csv.DictWriter(fh, fieldnames=["tau", "coverage", "accuracy", "refusal_precision", "false_refusal_rate"])
        writer.writeheader()
        writer.writerows(curve)

    chart_path = out_dir / "gate_coverage_accuracy.png"
    try:
        import matplotlib

        matplotlib.use("Agg")
        import matplotlib.pyplot as plt

        pts = sorted(curve, key=lambda p: p["coverage"])
        fig, ax = plt.subplots(figsize=(7.5, 4.6))
        ax.plot([p["coverage"] for p in pts], [p["accuracy"] for p in pts], marker="o", color="#D4AF6A", linewidth=2.2, label="Answered Accuracy")
        ax.plot([p["coverage"] for p in pts], [p["refusal_precision"] for p in pts], marker="s", color="#3FBF8F", linewidth=1.8, linestyle="--", label="Refusal Precision")
        ax.set_xlabel("Coverage (Fraction of Queries Answered)")
        ax.set_ylabel("Score")
        ax.set_title("Confidence Gate Coverage vs. Accuracy (Held-Out Test Split)")
        ax.set_xlim(0, 1.02)
        ax.set_ylim(0, 1.02)
        ax.legend()
        ax.grid(alpha=0.25)
        fig.tight_layout()
        fig.savefig(chart_path, dpi=150)
        plt.close(fig)
    except ImportError:
        chart_path = None  # type: ignore[assignment]

    return {
        "tuned_on_dev": tuned,
        "test_metrics": test_metrics,
        "coverage_curve": curve,
        "csv_path": str(csv_path),
        "chart_path": str(chart_path) if chart_path else None,
    }
