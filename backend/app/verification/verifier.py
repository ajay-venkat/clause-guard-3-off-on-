"""Non-LLM verbatim quote verifier with normalization, fuzzy_pass flagging, and critical-token checks.

Primary check: exact substring match after normalization (case, whitespace,
smart quotes/dashes, line-break hyphenation).
Fallback check: fuzzy partial alignment >= threshold (default 0.90), flagged
as `fuzzy_pass=True`. Any fuzzy pass that alters negations, modal verbs,
numbers, currencies, dates, or durations is REJECTED.
"""

from __future__ import annotations

import json
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal, Optional

from app.models import AgentRole, ClauseNode, GroundednessResult, VerifierResult

try:
    from rapidfuzz import fuzz as _rapidfuzz
except ImportError:  # pragma: no cover - fallback strictly for minimal stdlib test environments
    _rapidfuzz = None

_TRANSLATE_TABLE = str.maketrans(
    {
        "\u2018": "'",
        "\u2019": "'",
        "\u201c": '"',
        "\u201d": '"',
        "\u2013": "-",
        "\u2014": "-",
        "\u2212": "-",
        "\u00a0": " ",
    }
)

_NEGATIONS = ("neither", "never", "nor", "without", "unless", "except", "not", "no")
_MODAL_PHRASES = ("shall not", "must not", "may not", "will not")
_SINGLE_MODALS = ("shall", "must", "may", "will")

_NUMBER_WORD_MAP = {
    "one": "1",
    "two": "2",
    "three": "3",
    "four": "4",
    "five": "5",
    "six": "6",
    "seven": "7",
    "eight": "8",
    "nine": "9",
    "ten": "10",
    "twelve": "12",
    "fifteen": "15",
    "twenty": "20",
    "thirty": "30",
    "forty-five": "45",
    "sixty": "60",
    "ninety": "90",
}

_CURRENCY_RE = re.compile(
    r"(?:\$|€|£)\s*\d[\d,]*(?:\.\d+)?|\b(?:usd|eur|gbp|cad|aud|inr)\s*\d[\d,]*(?:\.\d+)?",
    re.IGNORECASE,
)
_DATE_RE = re.compile(
    r"\b(?:\d{4}-\d{1,2}-\d{1,2}|\d{1,2}/\d{1,2}/\d{2,4}|"
    r"(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|"
    r"aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{1,2}(?:,?\s*\d{4})?|"
    r"\d{1,2}\s+(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|"
    r"aug(?:ust)?|sep(?:tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?:\s+\d{4})?)\b",
    re.IGNORECASE,
)
_DURATION_RE = re.compile(
    r"\b(\d+(?:\.\d+)?|one|two|three|four|five|six|seven|eight|nine|ten|twelve|fifteen|twenty|thirty|forty-five|sixty|ninety)\s+"
    r"(?:business\s+|calendar\s+)?(hour|hours|day|days|week|weeks|month|months|year|years)\b",
    re.IGNORECASE,
)
_NUMBER_RE = re.compile(r"\b\d+(?:,\d{3})*(?:\.\d+)?%?\b")


def normalize_for_verify(text: str) -> str:
    """Normalize case, hyphenation, smart quotes/dashes, and whitespace."""
    if not text:
        return ""
    # Rejoin line-break hyphenated words (e.g., "confiden-\ntial" -> "confidential")
    s = re.sub(r"([A-Za-z])-\s*\r?\n\s*([a-z])", r"\1\2", text)
    s = s.translate(_TRANSLATE_TABLE)
    s = s.lower()
    s = re.sub(r"\s+", " ", s).strip()
    return s


def _normalize_number_token(tok: str) -> str:
    t = tok.lower().replace(",", "").strip()
    return _NUMBER_WORD_MAP.get(t, t)


def extract_critical_tokens(text: str) -> dict[str, set[str]]:
    """Extract legally critical tokens that must match identically on fuzzy quote passes."""
    norm = normalize_for_verify(text)

    # Extract multi-word modal negations first and mask them so single modals don't double-count
    modals: set[str] = set()
    masked = norm
    for phrase in _MODAL_PHRASES:
        if re.search(rf"\b{re.escape(phrase)}\b", masked):
            modals.add(phrase)
            masked = re.sub(rf"\b{re.escape(phrase)}\b", " __MODAL_NEG__ ", masked)
    for m in _SINGLE_MODALS:
        if re.search(rf"\b{m}\b", masked):
            modals.add(m)

    negations: set[str] = set()
    for neg in _NEGATIONS:
        if re.search(rf"\b{neg}\b", norm):
            negations.add(neg)

    currencies = {re.sub(r"\s+", "", c.lower()).replace(",", "") for c in _CURRENCY_RE.findall(norm)}
    dates = {re.sub(r"[\s,]+", " ", d.lower()).strip() for d in _DATE_RE.findall(norm)}
    durations = {
        f"{_normalize_number_token(num)} {unit.lower().rstrip('s')}"
        for num, unit in _DURATION_RE.findall(norm)
    }
    numbers = {_normalize_number_token(n) for n in _NUMBER_RE.findall(norm)}

    return {
        "negations": negations,
        "modals": modals,
        "numbers": numbers,
        "currencies": currencies,
        "dates": dates,
        "durations": durations,
    }


def check_critical_token_consistency(quote: str, clause_excerpt: str) -> list[str]:
    """Compare critical legal tokens between a quote and the matched clause excerpt.

    Returns a list of human-readable mismatches; empty list means consistent.
    """
    qt = extract_critical_tokens(quote)
    ct = extract_critical_tokens(clause_excerpt)
    issues: list[str] = []

    for category in ("modals", "negations", "currencies", "dates", "durations", "numbers"):
        q_set = qt[category]
        c_set = ct[category]
        if q_set != c_set:
            only_q = sorted(q_set - c_set)
            only_c = sorted(c_set - q_set)
            if only_q or only_c:
                issues.append(
                    f"{category} mismatch (quote={only_q or sorted(q_set)}, clause={only_c or sorted(c_set)})"
                )
    return issues


def _fuzzy_align(norm_quote: str, norm_text: str) -> tuple[float, int, int]:
    """Return (score_0_to_1, dest_start, dest_end) for best partial alignment."""
    if _rapidfuzz is not None:
        alignment = _rapidfuzz.partial_ratio_alignment(norm_quote, norm_text)
        if alignment is None:
            return (0.0, 0, 0)
        return (float(alignment.score) / 100.0, int(alignment.dest_start), int(alignment.dest_end))

    # Pure-stdlib sliding window fallback strictly for minimal test environments without rapidfuzz
    import difflib

    q_len = len(norm_quote)
    if q_len == 0 or len(norm_text) == 0:
        return (0.0, 0, 0)
    if q_len >= len(norm_text):
        ratio = difflib.SequenceMatcher(None, norm_quote, norm_text).ratio()
        return (ratio, 0, len(norm_text))

    best_score = 0.0
    best_span = (0, q_len)
    # Use anchor-guided + sliding window search for reasonable accuracy & speed
    step = max(1, q_len // 12)
    win_sizes = {q_len, max(1, q_len - 8), min(len(norm_text), q_len + 12)}
    for w in win_sizes:
        if w > len(norm_text):
            continue
        for start in range(0, len(norm_text) - w + 1, step):
            cand = norm_text[start : start + w]
            r = difflib.SequenceMatcher(None, norm_quote, cand).ratio()
            if r > best_score:
                best_score = r
                best_span = (start, start + w)
    # Refine around best_span
    s0 = max(0, best_span[0] - step)
    s1 = min(len(norm_text) - q_len, best_span[0] + step)
    for start in range(s0, max(s0, s1) + 1):
        cand = norm_text[start : min(len(norm_text), start + q_len)]
        r = difflib.SequenceMatcher(None, norm_quote, cand).ratio()
        if r > best_score:
            best_score = r
            best_span = (start, start + len(cand))
    return (best_score, best_span[0], best_span[1])


def log_verifier_failure(
    *,
    log_path: Optional[Path],
    contract_id: str,
    query: str,
    agent: AgentRole,
    claim_id: str,
    clause_id: str,
    quote: str,
    match_score: float,
    reason: str,
    action: Literal["retry", "refused"],
) -> None:
    if log_path is None:
        from app.config import settings

        path = settings.verifier_log_path
    else:
        path = log_path
    path.parent.mkdir(parents=True, exist_ok=True)
    entry = {
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "contract_id": contract_id,
        "query": query,
        "agent": agent,
        "claim_id": claim_id,
        "clause_id": clause_id,
        "quote": quote,
        "match_score": match_score,
        "reason": reason,
        "action": action,
    }
    with path.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps(entry) + "\n")


def verify_quote_against_clauses(
    *,
    agent: AgentRole,
    round_num: int,
    attempt: int,
    target_id: str,
    clause_id: str,
    quote: str,
    clauses: list[ClauseNode],
    threshold: Optional[float] = None,
    groundedness: Optional[GroundednessResult] = None,
) -> VerifierResult:
    """Verify clause_id exists and quote matches clause text verbatim or safe fuzzy >= threshold.

    Exact match after normalization is primary. Fuzzy match (>= threshold) is fallback
    and flagged `fuzzy_pass=True`. Critical-token mismatches (negations, modals, numbers,
    currencies, dates, durations) cause rejection even if fuzzy similarity >= threshold.
    """
    min_score = 0.90 if threshold is None else float(threshold)
    clause = next((c for c in clauses if c.clause_id == clause_id), None)
    if clause is None:
        return VerifierResult(
            agent=agent,
            round=round_num,
            attempt=attempt,
            target_id=target_id,
            clause_id=clause_id,
            clause_exists=False,
            match_score=0.0,
            passed=False,
            fuzzy_pass=False,
            match_type="rejected_missing_clause",
            reason=f"Cited clause_id '{clause_id}' does not exist in segmented contract clauses.",
            quote=quote,
            groundedness=groundedness,
        )

    norm_quote = normalize_for_verify(quote)
    norm_text = normalize_for_verify(clause.text)
    if len(norm_quote) < 8:
        return VerifierResult(
            agent=agent,
            round=round_num,
            attempt=attempt,
            target_id=target_id,
            clause_id=clause_id,
            clause_exists=True,
            match_score=0.0,
            passed=False,
            fuzzy_pass=False,
            match_type="rejected_too_short",
            reason="Quote is too short (< 8 normalized characters) to verify reliably.",
            quote=quote,
            groundedness=groundedness,
        )

    # 1. Exact substring match after normalization (primary path)
    exact_idx = norm_text.find(norm_quote)
    if exact_idx != -1:
        raw_idx = clause.text.lower().find(quote.strip().lower()[:24])
        start = clause.char_span[0] + (raw_idx if raw_idx >= 0 else exact_idx)
        end = min(clause.char_span[1], start + len(quote.strip()))
        return VerifierResult(
            agent=agent,
            round=round_num,
            attempt=attempt,
            target_id=target_id,
            clause_id=clause_id,
            clause_exists=True,
            match_score=1.0,
            passed=True,
            fuzzy_pass=False,
            match_type="exact_pass",
            reason="Exact match verified after normalization.",
            matched_span=(start, end),
            quote=quote,
            groundedness=groundedness,
        )

    # 2. Fuzzy alignment fallback (flagged fuzzy_pass + critical-token consistency check)
    score, dest_start, dest_end = _fuzzy_align(norm_quote, norm_text)
    if score < min_score:
        return VerifierResult(
            agent=agent,
            round=round_num,
            attempt=attempt,
            target_id=target_id,
            clause_id=clause_id,
            clause_exists=True,
            match_score=round(score, 4),
            passed=False,
            fuzzy_pass=False,
            match_type="rejected_low_similarity",
            reason=f"Hallucinated or altered quote: fuzzy match {score:.3f} < {min_score:.2f} threshold.",
            quote=quote,
            groundedness=groundedness,
        )

    # Expand matched excerpt slightly on word boundaries so trailing tokens (e.g. "not") are included
    win_start = max(0, dest_start - 10)
    win_end = min(len(norm_text), dest_end + 10)
    while win_start > 0 and norm_text[win_start - 1].isalnum():
        win_start -= 1
    while win_end < len(norm_text) and norm_text[win_end].isalnum():
        win_end += 1
    # Narrow cleanly back to quote-aligned excerpt if it starts/ends cleanly inside expanded window
    aligned_excerpt = norm_text[dest_start:dest_end]
    expanded_excerpt = norm_text[win_start:win_end]

    # Check critical tokens against aligned excerpt (and check "shall not" boundary via expanded excerpt)
    token_issues = check_critical_token_consistency(norm_quote, aligned_excerpt)
    if not token_issues:
        # Guard against missing trailing "not" directly after "shall"/"must"/"may"
        q_tokens = extract_critical_tokens(norm_quote)
        e_tokens = extract_critical_tokens(expanded_excerpt)
        for neg_modal in _MODAL_PHRASES:
            base = neg_modal.split()[0]
            if neg_modal in e_tokens["modals"] and base in q_tokens["modals"] and neg_modal not in q_tokens["modals"]:
                token_issues.append(
                    f"modals mismatch (quote='{base}', clause='{neg_modal}')"
                )

    if token_issues:
        return VerifierResult(
            agent=agent,
            round=round_num,
            attempt=attempt,
            target_id=target_id,
            clause_id=clause_id,
            clause_exists=True,
            match_score=round(score, 4),
            passed=False,
            fuzzy_pass=False,
            match_type="rejected_critical_token",
            critical_token_issues=token_issues,
            reason=f"Fuzzy match {score:.3f} rejected due to critical-token mismatch: {'; '.join(token_issues)}.",
            quote=quote,
            groundedness=groundedness,
        )

    span_len = max(len(quote.strip()), dest_end - dest_start)
    start = min(clause.char_span[1], clause.char_span[0] + dest_start)
    end = min(clause.char_span[1], start + span_len)
    return VerifierResult(
        agent=agent,
        round=round_num,
        attempt=attempt,
        target_id=target_id,
        clause_id=clause_id,
        clause_exists=True,
        match_score=round(score, 4),
        passed=True,
        fuzzy_pass=True,
        match_type="fuzzy_pass",
        reason=f"Fuzzy fallback match {score:.3f} >= {min_score:.2f} passed critical-token checks (flagged fuzzy_pass).",
        matched_span=(start, end),
        quote=quote,
        groundedness=groundedness,
    )
