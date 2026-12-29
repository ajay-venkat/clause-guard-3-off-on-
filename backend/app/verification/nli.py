"""Separate local NLI groundedness checker (cross-encoder/nli-deberta-v3-base).

Checks whether the cited clause text entails the agent's finding. Reported
independently as `groundedness` — never silently overrides quote verification.
"""

from __future__ import annotations

import logging
import math
from typing import Optional

from app.config import settings
from app.models import GroundednessResult

logger = logging.getLogger("clauseguard.nli")

_NLI_MODEL = None
_NLI_LOAD_ATTEMPTED = False
_DEFAULT_LABELS = {0: "contradicted", 1: "entailed", 2: "neutral"}


def _softmax(logits: list[float]) -> list[float]:
    if not logits:
        return []
    m = max(logits)
    exps = [math.exp(x - m) for x in logits]
    s = sum(exps) or 1.0
    return [e / s for e in exps]


def _normalize_label(raw_label: str) -> str:
    low = (raw_label or "").lower()
    if "entail" in low:
        return "entailed"
    if "contra" in low:
        return "contradicted"
    return "neutral"


def _load_nli_model():
    global _NLI_MODEL, _NLI_LOAD_ATTEMPTED
    if _NLI_LOAD_ATTEMPTED:
        return _NLI_MODEL
    _NLI_LOAD_ATTEMPTED = True
    try:
        from sentence_transformers import CrossEncoder

        _NLI_MODEL = CrossEncoder(settings.nli_model_name, local_files_only=True)
        logger.info("Loaded local NLI groundedness model: %s", settings.nli_model_name)
    except Exception as exc:
        logger.warning("Local NLI model '%s' unavailable offline: %s", settings.nli_model_name, exc)
        _NLI_MODEL = None
    return _NLI_MODEL


class NLIGroundednessChecker:
    """Entailment checker comparing (premise=clause_text, hypothesis=finding)."""

    def __init__(self, model_name: Optional[str] = None, scorer: object = None):
        self.model_name = model_name or settings.nli_model_name
        self._scorer = scorer

    def check(self, *, clause_text: str, finding: str) -> GroundednessResult:
        if not settings.use_nli_groundedness and self._scorer is None:
            return GroundednessResult(
                label="unavailable",
                score=0.0,
                model=self.model_name,
                detail="NLI groundedness checking disabled via configuration.",
            )
        if not (clause_text or "").strip() or not (finding or "").strip():
            return GroundednessResult(
                label="unavailable",
                score=0.0,
                model=self.model_name,
                detail="Clause text or finding was empty.",
            )

        model = self._scorer if self._scorer is not None else _load_nli_model()
        if model is None:
            return GroundednessResult(
                label="unavailable",
                score=0.0,
                model=self.model_name,
                detail=f"Local NLI model '{self.model_name}' not cached offline. Run scripts/setup_offline.sh to download it.",
            )

        try:
            raw_scores = model.predict([(clause_text[:1500], finding[:600])])
            row = raw_scores[0]
            logits = [float(x) for x in (row.tolist() if hasattr(row, "tolist") else row)]
            probs = _softmax(logits)
            best_idx = max(range(len(probs)), key=lambda i: probs[i])
            id2label = getattr(getattr(model, "model", None), "config", None)
            id2label = getattr(id2label, "id2label", None) if id2label is not None else None
            if isinstance(id2label, dict) and best_idx in id2label:
                label = _normalize_label(str(id2label[best_idx]))
            else:
                label = _DEFAULT_LABELS.get(best_idx, "neutral")
            return GroundednessResult(
                label=label,  # type: ignore[arg-type]
                score=round(probs[best_idx], 4),
                model=self.model_name,
                detail=f"NLI {label} ({probs[best_idx] * 100:.1f}% confidence) via {self.model_name}.",
            )
        except Exception as exc:
            logger.warning("NLI groundedness scoring failed: %s", exc)
            return GroundednessResult(
                label="unavailable",
                score=0.0,
                model=self.model_name,
                detail=f"NLI scoring error: {exc}",
            )


default_nli_checker = NLIGroundednessChecker()
