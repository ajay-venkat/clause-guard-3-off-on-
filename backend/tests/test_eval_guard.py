from __future__ import annotations

import pytest

from eval.ablation_eval import format_separate_markdown_tables
from eval.metrics import (
    bootstrap_ci,
    compute_coverage_curve,
    compute_retrieval_metrics,
    evaluate_gate_metrics,
)
from eval.split_guard import TestSplitAccessError, split_contracts_50_50


def test_split_guard_blocks_test_access_during_tuning():
    records = [{"contract_id": f"c{i}", "q": f"q{i}"} for i in range(8)]
    split = split_contracts_50_50(records, seed=42)
    assert len(split.dev_contracts & split.test_contracts) == 0
    assert len(split.get_dev_for_tuning()) == 4

    with pytest.raises(TestSplitAccessError):
        split.get_test_for_tuning()
    with pytest.raises(TestSplitAccessError):
        split.unlock_test_for_frozen_eval(frozen=False)

    test_items = split.unlock_test_for_frozen_eval(frozen=True)
    assert len(test_items) == 4


def test_retrieval_metrics_and_bootstrap_ci_deterministic():
    records = [
        {"retrieved_spans": [(10, 50), (80, 120)], "gold_spans": [(20, 60)]},   # partial overlap hit@1
        {"retrieved_spans": [(200, 240), (10, 50)], "gold_spans": [(10, 50)]},  # wrong top-1, hit@2
    ]
    m1 = compute_retrieval_metrics(records, seed=42)
    m2 = compute_retrieval_metrics(records, seed=42)
    assert m1 == m2
    assert m1["hit_at_1"] == 0.5
    assert m1["hit_at_3"] == 1.0
    assert m1["mrr"] == 0.75
    assert m1["wrong_citation_rate"] == 0.5
    assert m1["partial_overlap_rate"] == 0.5
    lo, hi = bootstrap_ci([1.0, 0.0, 1.0, 1.0], seed=42)
    assert 0.0 <= lo <= hi <= 1.0


def test_gate_metrics_and_curve():
    recs = [
        {"s1_sigmoid": 0.90, "s2_sigmoid": 0.20, "agreement": 0.8, "is_unanswerable": False, "top_hit": True},
        {"s1_sigmoid": 0.15, "s2_sigmoid": 0.12, "agreement": 0.0, "is_unanswerable": True, "top_hit": False},
    ]
    gm = evaluate_gate_metrics(recs, w1=0.60, w2=0.25, w3=0.15, tau=0.42, delta=0.05)
    assert gm["true_refusals"] == 1
    assert gm["false_refusals"] == 0
    assert gm["refusal_precision"] == 1.0
    curve = compute_coverage_curve(recs)
    assert len(curve) >= 5


def test_ablation_tables_stay_strictly_separate():
    offline = [
        {
            "label": "(c) Full Three-agent",
            "model": "qwen2.5:7b-instruct",
            "wrong_citation_rate": 0.05,
            "verifier_fail_rate": 0.10,
            "groundedness_entailed_rate": 0.80,
            "issue_precision": 0.85,
            "issue_recall": 0.78,
            "avg_latency_ms": 4200.0,
            "total_tokens": 1200,
        }
    ]
    md = format_separate_markdown_tables(offline, [])
    assert "Offline Local Model Ablations" in md
    assert "External API Model Ablations" in md
    assert "Not yet executed in this environment." in md
