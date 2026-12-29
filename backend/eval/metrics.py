"""Statistical and retrieval/gating metrics with fixed-seed bootstrap 95% CIs."""

from __future__ import annotations

import math
import random
from typing import Iterable, Sequence


def spans_overlap(a: tuple[int, int], b: tuple[int, int]) -> bool:
    return a[0] < b[1] and a[1] > b[0]


def overlap_fraction(a: tuple[int, int], b: tuple[int, int]) -> float:
    """Return |intersection| / |gold_span| (0.0 if disjoint)."""
    inter = max(0, min(a[1], b[1]) - max(a[0], b[0]))
    gold_len = max(1, b[1] - b[0])
    return inter / gold_len


def bootstrap_ci(
    values: Sequence[float],
    *,
    seed: int = 42,
    n_resamples: int = 1000,
    alpha: float = 0.05,
) -> tuple[float, float]:
    """Compute non-parametric bootstrap (1 - alpha) confidence interval for the mean."""
    if not values:
        return (0.0, 0.0)
    n = len(values)
    rng = random.Random(seed)
    means: list[float] = []
    for _ in range(n_resamples):
        sample_sum = 0.0
        for _ in range(n):
            sample_sum += values[rng.randrange(n)]
        means.append(sample_sum / n)
    means.sort()
    lo_idx = max(0, int(math.floor((alpha / 2.0) * n_resamples)))
    hi_idx = min(n_resamples - 1, int(math.ceil((1.0 - alpha / 2.0) * n_resamples)) - 1)
    return (round(means[lo_idx], 4), round(means[hi_idx], 4))


def compute_retrieval_metrics(
    records: Iterable[dict],
    *,
    ks: tuple[int, ...] = (1, 3, 5),
    seed: int = 42,
) -> dict:
    """Compute hit@k, MRR, wrong-citation rate (zero overlap), partial-overlap rate, and 95% CIs.

    Each record expects:
      - retrieved_spans: list[tuple[int, int]] (ordered rank 1..N)
      - gold_spans: list[tuple[int, int]] (empty => unanswerable, skipped here)
    """
    ans_records = [r for r in records if r.get("gold_spans")]
    if not ans_records:
        return {
            "count": 0,
            **{f"hit_at_{k}": 0.0 for k in ks},
            "mrr": 0.0,
            "wrong_citation_rate": 0.0,
            "partial_overlap_rate": 0.0,
            "ci_hit_at_3": [0.0, 0.0],
            "ci_mrr": [0.0, 0.0],
            "ci_wrong_citation": [0.0, 0.0],
        }

    hit_lists: dict[int, list[float]] = {k: [] for k in ks}
    rr_list: list[float] = []
    wrong_list: list[float] = []
    partial_list: list[float] = []

    for rec in ans_records:
        ret_spans: list[tuple[int, int]] = rec.get("retrieved_spans") or []
        gold_spans: list[tuple[int, int]] = rec.get("gold_spans") or []

        def _is_hit(span: tuple[int, int]) -> bool:
            return any(spans_overlap(span, g) for g in gold_spans)

        for k in ks:
            hit_lists[k].append(1.0 if any(_is_hit(s) for s in ret_spans[:k]) else 0.0)

        rr = 0.0
        for rank, s in enumerate(ret_spans, start=1):
            if _is_hit(s):
                rr = 1.0 / rank
                break
        rr_list.append(rr)

        if ret_spans:
            top = ret_spans[0]
            best_ov = max(overlap_fraction(top, g) for g in gold_spans)
            wrong_list.append(1.0 if best_ov == 0.0 else 0.0)
            partial_list.append(1.0 if 0.0 < best_ov < 0.99 else 0.0)
        else:
            wrong_list.append(1.0)
            partial_list.append(0.0)

    n = len(ans_records)
    return {
        "count": n,
        **{f"hit_at_{k}": round(sum(hit_lists[k]) / n, 4) for k in ks},
        "mrr": round(sum(rr_list) / n, 4),
        "wrong_citation_rate": round(sum(wrong_list) / n, 4),
        "partial_overlap_rate": round(sum(partial_list) / n, 4),
        "ci_hit_at_3": list(bootstrap_ci(hit_lists[3] if 3 in hit_lists else [], seed=seed)),
        "ci_mrr": list(bootstrap_ci(rr_list, seed=seed)),
        "ci_wrong_citation": list(bootstrap_ci(wrong_list, seed=seed)),
    }


def evaluate_gate_metrics(
    records: Sequence[dict],
    *,
    w1: float,
    w2: float,
    w3: float,
    tau: float,
    delta: float,
) -> dict:
    """Compute abstention metrics, refusal precision, and answerable-vs-unanswerable breakdown."""
    tr = fr = ta = fa = 0
    correct_answered = 0
    for rec in records:
        s1 = float(rec["s1_sigmoid"])
        s2 = float(rec["s2_sigmoid"])
        a = float(rec["agreement"])
        margin = max(0.0, s1 - s2)
        k = w1 * s1 + w2 * margin + w3 * a
        passed = (k >= tau) and (margin >= delta)
        is_unanswerable = bool(rec.get("is_unanswerable", False))
        if is_unanswerable:
            if not passed:
                tr += 1
            else:
                fa += 1
        else:
            if not passed:
                fr += 1
            else:
                ta += 1
                if rec.get("top_hit", False):
                    correct_answered += 1

    total = max(1, len(records))
    ans_total = max(1, ta + fr)
    unans_total = max(1, tr + fa)
    refusal_prec = tr / max(1, tr + fr) if (tr + fr) > 0 else 0.0
    refusal_rec = tr / unans_total
    abst_f1 = (2 * refusal_prec * refusal_rec / (refusal_prec + refusal_rec)) if (refusal_prec + refusal_rec) > 0 else 0.0
    answered = ta + fa
    return {
        "total": len(records),
        "answerable_count": ta + fr,
        "unanswerable_count": tr + fa,
        "true_refusals": tr,
        "false_refusals": fr,
        "true_accepts": ta,
        "false_accepts": fa,
        "coverage": round(answered / total, 4),
        "answered_accuracy": round(correct_answered / max(1, answered), 4) if answered else 0.0,
        "refusal_precision": round(refusal_prec, 4),
        "true_refusal_rate": round(refusal_rec, 4),
        "false_refusal_rate": round(fr / ans_total, 4),
        "abstention_f1": round(abst_f1, 4),
    }


def compute_coverage_curve(
    records: Sequence[dict],
    *,
    w1: float = 0.60,
    w2: float = 0.25,
    w3: float = 0.15,
    delta: float = 0.05,
    taus: Sequence[float] = (0.10, 0.20, 0.30, 0.35, 0.40, 0.42, 0.45, 0.50, 0.55, 0.60, 0.70, 0.80),
) -> list[dict]:
    points = []
    for tau in taus:
        m = evaluate_gate_metrics(records, w1=w1, w2=w2, w3=w3, tau=tau, delta=delta)
        points.append(
            {
                "tau": round(float(tau), 2),
                "coverage": m["coverage"],
                "accuracy": m["answered_accuracy"],
                "refusal_precision": m["refusal_precision"],
                "false_refusal_rate": m["false_refusal_rate"],
            }
        )
    return points
