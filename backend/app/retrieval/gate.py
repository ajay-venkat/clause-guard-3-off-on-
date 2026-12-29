from __future__ import annotations

from app.models import GateConfig, GateResult, RetrievalBundle


def evaluate_confidence_gate(bundle: RetrievalBundle, config: GateConfig | None = None) -> GateResult:
    """Compute k = w1*s1 + w2*(s1 - s2) + w3*a where s1, s2 are cross-encoder sigmoid scores.

    The cross-encoder reranker is mandatory for the gate; refused queries NEVER invoke agents.
    """
    cfg = config or GateConfig(w1=0.60, w2=0.25, w3=0.15, tau=0.42, delta=0.05, use_reranker=True)
    if not bundle.hits:
        return GateResult(
            passed=False,
            reason_code="empty_retrieval",
            reason="No relevant clauses matched this query in the selected contract.",
            confidence_score=0.0,
            s1=0.0,
            s2=0.0,
            margin=0.0,
            agreement=bundle.agreement,
            top_candidates=[],
            config_used=cfg,
        )

    if not bundle.used_reranker or bundle.hits[0].rerank_score is None:
        return GateResult(
            passed=False,
            reason_code="low_confidence",
            reason="Cross-encoder sigmoid rerank_score is required before evaluating the confidence gate.",
            confidence_score=0.0,
            s1=0.0,
            s2=0.0,
            margin=0.0,
            agreement=bundle.agreement,
            top_candidates=bundle.hits[:3],
            config_used=cfg,
        )

    s1 = float(bundle.hits[0].rerank_score)
    s2 = (
        float(bundle.hits[1].rerank_score)
        if len(bundle.hits) > 1 and bundle.hits[1].rerank_score is not None
        else 0.0
    )
    margin = max(0.0, s1 - s2)
    a = float(bundle.agreement)
    k = cfg.w1 * s1 + cfg.w2 * margin + cfg.w3 * a

    if k < cfg.tau:
        return GateResult(
            passed=False,
            reason_code="low_confidence",
            reason=(
                f"Composite confidence k={k:.3f} fell below threshold tau={cfg.tau:.2f} "
                f"(cross-encoder s1={s1:.3f}, margin={margin:.3f}, agreement={a:.2f})."
            ),
            confidence_score=round(k, 4),
            s1=round(s1, 4),
            s2=round(s2, 4),
            margin=round(margin, 4),
            agreement=round(a, 4),
            top_candidates=bundle.hits[:3],
            config_used=cfg,
        )

    if len(bundle.hits) > 1 and margin < cfg.delta:
        return GateResult(
            passed=False,
            reason_code="ambiguous_margin",
            reason=(
                f"Top-2 cross-encoder sigmoid margin {margin:.3f} fell below delta={cfg.delta:.2f} "
                f"(s1={s1:.3f}, s2={s2:.3f}); evidence is too ambiguous to debate safely."
            ),
            confidence_score=round(k, 4),
            s1=round(s1, 4),
            s2=round(s2, 4),
            margin=round(margin, 4),
            agreement=round(a, 4),
            top_candidates=bundle.hits[:3],
            config_used=cfg,
        )

    return GateResult(
        passed=True,
        reason_code="passed",
        reason=f"Confidence gate passed (k={k:.3f} >= {cfg.tau:.2f}, sigmoid margin={margin:.3f} >= {cfg.delta:.2f}).",
        confidence_score=round(k, 4),
        s1=round(s1, 4),
        s2=round(s2, 4),
        margin=round(margin, 4),
        agreement=round(a, 4),
        top_candidates=bundle.hits[:3],
        config_used=cfg,
    )
