from __future__ import annotations

from app.models import ClauseNode, GroundednessResult
from app.verification.nli import NLIGroundednessChecker
from app.verification.verifier import (
    check_critical_token_consistency,
    extract_critical_tokens,
    normalize_for_verify,
    verify_quote_against_clauses,
)


def _sample_clauses() -> list[ClauseNode]:
    return [
        ClauseNode(
            clause_id="SEC-1.1",
            level="section",
            heading="Liability Cap",
            text=(
                "Except for confidentiality breaches, Provider\u2019s aggregate liability "
                "shall not exceed $500,000 or fees paid within 12 months before January 15, 2026."
            ),
            section_path="Article I > Section 1.1",
            page_range=(1, 1),
            char_span=(0, 146),
            token_count=30,
        ),
        ClauseNode(
            clause_id="SEC-1.2",
            level="section",
            heading="Governing Law",
            text="This Agreement shall be governed by the laws of the State of Delaware.",
            section_path="Article I > Section 1.2",
            page_range=(1, 1),
            char_span=(148, 218),
            token_count=16,
        ),
    ]


def test_identical_quote_passes_exact():
    clauses = _sample_clauses()
    res = verify_quote_against_clauses(
        agent="drafter",
        round_num=1,
        attempt=1,
        target_id="CLM-1",
        clause_id="SEC-1.2",
        quote="This Agreement shall be governed by the laws of the State of Delaware.",
        clauses=clauses,
    )
    assert res.passed is True
    assert res.fuzzy_pass is False
    assert res.match_type == "exact_pass"
    assert res.match_score == 1.0


def test_whitespace_smart_quotes_and_hyphenation_normalize():
    clauses = [
        ClauseNode(
            clause_id="SEC-2.1",
            level="section",
            heading="Confidentiality",
            text="Provider\u2019s   confiden-\ntiality duties \u2014 excluding public info \u2014 last 3 years.",
            section_path="SEC-2.1",
            page_range=(1, 1),
            char_span=(0, 80),
            token_count=20,
        )
    ]
    res = verify_quote_against_clauses(
        agent="drafter",
        round_num=1,
        attempt=1,
        target_id="CLM-1",
        clause_id="SEC-2.1",
        quote="Provider's confidentiality duties - excluding public info - last 3 years.",
        clauses=clauses,
    )
    assert res.passed is True
    assert res.fuzzy_pass is False
    assert res.match_type == "exact_pass"


def test_safe_minor_fuzzy_typo_sets_fuzzy_pass_flag():
    clauses = _sample_clauses()
    # Minor non-critical typo ("governed" -> "governd")
    res = verify_quote_against_clauses(
        agent="drafter",
        round_num=1,
        attempt=1,
        target_id="CLM-1",
        clause_id="SEC-1.2",
        quote="This Agreement shall be governd by the laws of the State of Delaware.",
        clauses=clauses,
    )
    assert res.passed is True
    assert res.fuzzy_pass is True
    assert res.match_type == "fuzzy_pass"
    assert res.match_score >= 0.90


def test_flipped_shall_vs_shall_not_rejected():
    clauses = _sample_clauses()
    res = verify_quote_against_clauses(
        agent="drafter",
        round_num=1,
        attempt=1,
        target_id="CLM-1",
        clause_id="SEC-1.1",
        quote="Provider's aggregate liability shall exceed $500,000 or fees paid within 12 months before January 15, 2026.",
        clauses=clauses,
    )
    assert res.passed is False
    assert res.fuzzy_pass is False
    assert res.match_type == "rejected_critical_token"
    assert any("modals" in issue or "negations" in issue for issue in res.critical_token_issues)


def test_changed_number_and_currency_rejected():
    clauses = _sample_clauses()
    res = verify_quote_against_clauses(
        agent="drafter",
        round_num=1,
        attempt=1,
        target_id="CLM-1",
        clause_id="SEC-1.1",
        quote="Provider's aggregate liability shall not exceed $500,001 or fees paid within 12 months before January 15, 2026.",
        clauses=clauses,
    )
    assert res.passed is False
    assert res.match_type == "rejected_critical_token"
    assert any("numbers" in issue or "currencies" in issue for issue in res.critical_token_issues)


def test_changed_date_rejected():
    clauses = _sample_clauses()
    res = verify_quote_against_clauses(
        agent="drafter",
        round_num=1,
        attempt=1,
        target_id="CLM-1",
        clause_id="SEC-1.1",
        quote="Provider's aggregate liability shall not exceed $500,000 or fees paid within 12 months before January 16, 2026.",
        clauses=clauses,
    )
    assert res.passed is False
    assert res.match_type == "rejected_critical_token"
    assert any("dates" in issue for issue in res.critical_token_issues)


def test_changed_duration_rejected():
    clauses = _sample_clauses()
    res = verify_quote_against_clauses(
        agent="drafter",
        round_num=1,
        attempt=1,
        target_id="CLM-1",
        clause_id="SEC-1.1",
        quote="Provider's aggregate liability shall not exceed $500,000 or fees paid within 24 months before January 15, 2026.",
        clauses=clauses,
    )
    assert res.passed is False
    assert res.match_type == "rejected_critical_token"
    assert any("durations" in issue or "numbers" in issue for issue in res.critical_token_issues)


def test_quote_from_wrong_clause_rejected():
    clauses = _sample_clauses()
    res = verify_quote_against_clauses(
        agent="drafter",
        round_num=1,
        attempt=1,
        target_id="CLM-1",
        clause_id="SEC-1.1",
        quote="This Agreement shall be governed by the laws of the State of Delaware.",
        clauses=clauses,
    )
    assert res.passed is False
    assert res.match_type == "rejected_low_similarity"


def test_nli_groundedness_reported_independently_never_overrides_verifier():
    class FakeNLI:
        def predict(self, pairs):
            # Logits favoring contradiction (index 0)
            return [[4.0, -2.0, -1.0]]

    checker = NLIGroundednessChecker(model_name="fake-nli", scorer=FakeNLI())
    g = checker.check(
        clause_text="Liability shall not exceed fees paid.",
        finding="Liability is completely unlimited.",
    )
    assert g.label == "contradicted"
    assert g.score > 0.9

    clauses = _sample_clauses()
    res = verify_quote_against_clauses(
        agent="drafter",
        round_num=1,
        attempt=1,
        target_id="CLM-1",
        clause_id="SEC-1.2",
        quote="This Agreement shall be governed by the laws of the State of Delaware.",
        clauses=clauses,
        groundedness=g,
    )
    # Verifier still passes verbatim quote; contradiction is surfaced separately as groundedness
    assert res.passed is True
    assert res.groundedness is not None
    assert res.groundedness.label == "contradicted"


def test_critical_token_helpers():
    assert normalize_for_verify("A\u2014B\u2019s  doc-\nument") == "a-b's document"
    toks = extract_critical_tokens("Provider shall not pay more than $100 within 30 days.")
    assert "shall not" in toks["modals"]
    assert "not" in toks["negations"]
    assert "$100" in toks["currencies"]
    assert "30 day" in toks["durations"]
    issues = check_critical_token_consistency(
        "Provider shall pay $100 within 30 days.",
        "Provider shall not pay $100 within 30 days.",
    )
    assert len(issues) >= 1
