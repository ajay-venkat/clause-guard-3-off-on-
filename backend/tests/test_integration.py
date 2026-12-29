from __future__ import annotations

import json
from pathlib import Path
from typing import Type, TypeVar

import pytest
from fastapi.testclient import TestClient
from pydantic import BaseModel

from app.agents.ollama_client import OllamaStructuredClient
from app.ingestion.parser import ScannedPDFError, parse_pdf_bytes
from app.main import create_app
from app.models import (
    AdversarialOutput,
    Claim,
    DrafterOutput,
    GateConfig,
    MediatorOutput,
    MediatorVerdict,
    Objection,
    Rebuttal,
    RebuttalOutput,
)
from app.retrieval.store import ChromaDBStore

T = TypeVar("T", bound=BaseModel)

SAMPLE_CONTRACT_TEXT = """ARTICLE I — LIABILITY AND TERM

Section 1.1 Liability Cap
Except for breach of confidentiality obligations, Provider's aggregate liability shall not exceed the fees paid in the preceding twelve months.

Section 1.2 Governing Law
This Agreement shall be governed by and construed in accordance with the laws of the State of Delaware.

Section 1.3 Confidentiality
Receiving Party shall keep Confidential Information strictly confidential for three years after termination.
"""

OTHER_CONTRACT_TEXT = """ARTICLE I — SUPPLY

Section 1.1 Venue
This supply contract is governed exclusively by the laws of the State of Oregon.
"""


class ScriptedOllamaClient(OllamaStructuredClient):
    """Deterministic test double simulating Ollama structured responses across debate rounds."""

    def __init__(self, script: dict[type, list[BaseModel]]):
        super().__init__(base_url="http://offline.test", model="qwen2.5:3b")
        self.script = {k: list(v) for k, v in script.items()}
        self.calls: list[str] = []

    async def generate_structured(
        self,
        *,
        system_prompt: str,
        user_prompt: str,
        response_model: Type[T],
    ) -> T:
        self.calls.append(response_model.__name__)
        queue = self.script.get(response_model)
        if not queue:
            raise AssertionError(f"Unexpected LLM call for {response_model.__name__}")
        return queue.pop(0)  # type: ignore[return-value]


def _parse_sse(raw_text: str) -> list[tuple[str, dict]]:
    events: list[tuple[str, dict]] = []
    for block in raw_text.strip().split("\n\n"):
        if not block.strip():
            continue
        etype = ""
        data = ""
        for line in block.splitlines():
            if line.startswith("event:"):
                etype = line[6:].strip()
            elif line.startswith("data:"):
                data += line[5:].strip()
        if data:
            parsed = json.loads(data)
            events.append((etype or parsed.get("type", ""), parsed.get("payload", {})))
    return events


def _make_blank_image_pdf_bytes() -> bytes:
    """Create a 1-page PDF with zero extractable text to trigger ScannedPDFError."""
    import fitz

    doc = fitz.open()
    doc.new_page(width=612, height=792)
    raw = doc.tobytes()
    doc.close()
    return raw


def test_scanned_pdf_rejected_via_parser_and_upload(tmp_path: Path):
    blank_pdf = _make_blank_image_pdf_bytes()
    with pytest.raises(ScannedPDFError):
        parse_pdf_bytes(blank_pdf)

    store = ChromaDBStore(use_in_memory=True, allow_fallback_for_tests=True)
    llm = ScriptedOllamaClient({})
    app = create_app(
        vector_store=store,
        ollama_client=llm,
        contracts_dir=tmp_path / "contracts",
        verifier_log_path=tmp_path / "verifier_failures.jsonl",
    )
    client = TestClient(app)
    resp = client.post(
        "/upload",
        data={"title": "Scanned Scan", "category": "MSA"},
        files={"file": ("scan.pdf", blank_pdf, "application/pdf")},
    )
    assert resp.status_code == 422
    assert "scanned pdf" in resp.json()["detail"].lower()


def test_gate_refusal_never_invokes_debate_graph(tmp_path: Path):
    store = ChromaDBStore(use_in_memory=True, allow_fallback_for_tests=True)
    llm = ScriptedOllamaClient({})
    app = create_app(
        vector_store=store,
        ollama_client=llm,
        contracts_dir=tmp_path / "contracts",
        verifier_log_path=tmp_path / "verifier_failures.jsonl",
    )
    client = TestClient(app)
    up = client.post(
        "/upload",
        data={"title": "MSA Alpha"},
        files={"file": ("msa.txt", SAMPLE_CONTRACT_TEXT.encode("utf-8"), "text/plain")},
    )
    cid = up.json()["contract"]["id"]

    resp = client.post(
        f"/query/{cid}/stream",
        json={
            "query": "cryptocurrency staking rewards token vesting schedule",
            "gate_config": {"w1": 0.55, "w2": 0.25, "w3": 0.20, "tau": 0.65, "delta": 0.05},
        },
    )
    assert resp.status_code == 200
    events = _parse_sse(resp.text)
    types = [t for t, _ in events]
    assert "retrieval_result" in types
    assert "gate_decision" in types
    assert "final_answer" in types
    assert "agent_turn" not in types
    assert llm.calls == [], "Agents must NEVER run when confidence gate refuses"

    gate_payload = next(p for t, p in events if t == "gate_decision")
    assert gate_payload["passed"] is False


def test_hallucinated_quote_triggers_retry_refusal_and_jsonl_log(tmp_path: Path):
    vlog = tmp_path / "verifier_failures.jsonl"
    store = ChromaDBStore(use_in_memory=True, allow_fallback_for_tests=True)
    llm = ScriptedOllamaClient(
        {
            DrafterOutput: [
                DrafterOutput(
                    claims=[
                        Claim(
                            claim_id="CLM-1",
                            topic="liability_cap",
                            clause_id="SEC-1.1",
                            quote="Provider owes ten billion dollars in punitive damages automatically.",
                            finding="Liability is ten billion dollars.",
                            risk_level="critical",
                        )
                    ]
                ),
                DrafterOutput(
                    claims=[
                        Claim(
                            claim_id="CLM-1",
                            topic="liability_cap",
                            clause_id="SEC-1.1",
                            quote="Provider still owes unlimited punitive damages under maritime law.",
                            finding="Liability is unlimited.",
                            risk_level="critical",
                        )
                    ]
                ),
            ],
            AdversarialOutput: [AdversarialOutput(objections=[])],
            MediatorOutput: [
                MediatorOutput(
                    verdicts=[
                        MediatorVerdict(
                            claim_id="CLM-1",
                            topic="liability_cap",
                            clause_id="SEC-1.1",
                            status="grounded",
                            risk_level="critical",
                            finding="Unverified claim",
                            quote="Fabricated quote not in clause text at all.",
                            rationale="Attempt 1",
                            dissent_summary="",
                            confidence=0.9,
                        )
                    ]
                ),
                MediatorOutput(
                    verdicts=[
                        MediatorVerdict(
                            claim_id="CLM-1",
                            topic="liability_cap",
                            clause_id="SEC-1.1",
                            status="grounded",
                            risk_level="critical",
                            finding="Still unverified claim",
                            quote="Second fabricated quote absent from contract.",
                            rationale="Attempt 2",
                            dissent_summary="",
                            confidence=0.9,
                        )
                    ]
                ),
            ],
        }
    )
    app = create_app(
        vector_store=store,
        ollama_client=llm,
        contracts_dir=tmp_path / "contracts",
        verifier_log_path=vlog,
    )
    client = TestClient(app)
    up = client.post(
        "/upload",
        data={"title": "MSA Beta"},
        files={"file": ("msa.txt", SAMPLE_CONTRACT_TEXT.encode("utf-8"), "text/plain")},
    )
    cid = up.json()["contract"]["id"]

    resp = client.post(
        f"/query/{cid}/stream",
        json={
            "query": "aggregate liability cap preceding twelve months",
            "gate_config": {"w1": 0.55, "w2": 0.25, "w3": 0.20, "tau": 0.10, "delta": 0.0},
        },
    )
    events = _parse_sse(resp.text)
    final_payload = next(p for t, p in events if t == "final_answer")
    assert final_payload["verdicts"][0]["status"] == "refused"
    assert llm.calls.count("DrafterOutput") == 2
    assert llm.calls.count("MediatorOutput") == 2
    assert vlog.exists()
    logged = [json.loads(line) for line in vlog.read_text(encoding="utf-8").splitlines() if line.strip()]
    assert any(entry["action"] == "retry" for entry in logged)
    assert any(entry["action"] == "refused" for entry in logged)


def test_multi_contract_isolation_and_deletion(tmp_path: Path):
    store = ChromaDBStore(use_in_memory=True, allow_fallback_for_tests=True)
    llm = ScriptedOllamaClient({})
    app = create_app(
        vector_store=store,
        ollama_client=llm,
        contracts_dir=tmp_path / "contracts",
        verifier_log_path=tmp_path / "verifier_failures.jsonl",
    )
    client = TestClient(app)

    c1 = client.post(
        "/upload",
        data={"title": "Delaware MSA"},
        files={"file": ("de.txt", SAMPLE_CONTRACT_TEXT.encode("utf-8"), "text/plain")},
    ).json()["contract"]["id"]
    c2 = client.post(
        "/upload",
        data={"title": "Oregon Supply"},
        files={"file": ("or.txt", OTHER_CONTRACT_TEXT.encode("utf-8"), "text/plain")},
    ).json()["contract"]["id"]

    de_res = store.search(c1, "Delaware governing law", mode="clause", top_k=3)
    or_res = store.search(c2, "Oregon governing law", mode="clause", top_k=3)
    assert all("Oregon" not in h.text for h in de_res.hits)
    assert all("Delaware" not in h.text for h in or_res.hits)

    del_resp = client.delete(f"/contracts/{c1}")
    assert del_resp.status_code == 200
    assert store.search(c1, "Delaware", mode="clause", top_k=3).hits == []
    assert len(store.search(c2, "Oregon", mode="clause", top_k=3).hits) > 0


def test_full_four_round_debate_sse_trace_preserves_dissent(tmp_path: Path):
    store = ChromaDBStore(use_in_memory=True, allow_fallback_for_tests=True)
    llm = ScriptedOllamaClient(
        {
            DrafterOutput: [
                DrafterOutput(
                    claims=[
                        Claim(
                            claim_id="CLM-1",
                            topic="liability_cap",
                            clause_id="SEC-1.1",
                            quote="Provider's aggregate liability shall not exceed the fees paid in the preceding twelve months.",
                            finding="Liability is strictly capped at 12 months of fees.",
                            risk_level="high",
                        )
                    ]
                )
            ],
            AdversarialOutput: [
                AdversarialOutput(
                    objections=[
                        Objection(
                            claim_id="CLM-1",
                            clause_id="SEC-1.1",
                            attack_type="missing_exception",
                            reason="Claim omits the confidentiality breach carve-out from the cap.",
                            counter_quote="Except for breach of confidentiality obligations",
                            severity="major",
                        )
                    ]
                )
            ],
            RebuttalOutput: [
                RebuttalOutput(
                    rebuttals=[
                        Rebuttal(
                            claim_id="CLM-1",
                            clause_id="SEC-1.1",
                            stance="defend",
                            response="The 12-month cap remains the default ceiling for general claims.",
                            rebuttal_quote="aggregate liability shall not exceed the fees paid in the preceding twelve months",
                        )
                    ]
                )
            ],
            MediatorOutput: [
                MediatorOutput(
                    verdicts=[
                        MediatorVerdict(
                            claim_id="CLM-1",
                            topic="liability_cap",
                            clause_id="SEC-1.1",
                            status="grounded",
                            risk_level="high",
                            finding="Liability is capped at 12 months of fees, subject to confidentiality carve-out.",
                            quote="Provider's aggregate liability shall not exceed the fees paid in the preceding twelve months.",
                            rationale="Verified cap with an active major carve-out.",
                            dissent_summary="",
                            confidence=0.88,
                        )
                    ]
                )
            ],
        }
    )
    app = create_app(
        vector_store=store,
        ollama_client=llm,
        contracts_dir=tmp_path / "contracts",
        verifier_log_path=tmp_path / "verifier_failures.jsonl",
    )
    client = TestClient(app)
    cid = client.post(
        "/upload",
        data={"title": "Full Debate MSA"},
        files={"file": ("msa.txt", SAMPLE_CONTRACT_TEXT.encode("utf-8"), "text/plain")},
    ).json()["contract"]["id"]

    resp = client.post(
        f"/query/{cid}/stream",
        json={
            "query": "aggregate liability cap preceding twelve months confidentiality",
            "gate_config": {"w1": 0.55, "w2": 0.25, "w3": 0.20, "tau": 0.10, "delta": 0.0},
        },
    )
    assert resp.status_code == 200
    events = _parse_sse(resp.text)
    agent_turns = [p for t, p in events if t == "agent_turn"]
    assert [t["round"] for t in agent_turns] == [1, 2, 3, 4]
    assert [t["role"] for t in agent_turns] == [
        "drafter",
        "adversarial",
        "drafter_rebuttal",
        "mediator",
    ]
    round_summaries = [p for t, p in events if t == "debate_round_summary"]
    assert len(round_summaries) == 4

    final_payload = next(p for t, p in events if t == "final_answer")
    verdict = final_payload["verdicts"][0]
    assert verdict["status"] == "disputed"
    assert verdict["unresolved_objections"] == 1
    assert "missing_exception" in verdict["dissent_summary"]


def test_token_budgets_enforce_450_clause_and_512_chunk_ceilings():
    from app.ingestion.parser import parse_text_bytes
    from app.ingestion.segmenter import segment_contract, segment_fixed_chunks

    repeated = (
        "Provider shall maintain encrypted backups, audit logs, and role-based access "
        "controls across redundant availability zones continuously during the Term. "
    )
    raw = f"Section 5.1 Security Controls\n{repeated * 90}".encode("utf-8")
    doc = parse_text_bytes(raw)
    clauses, _warnings, _depth = segment_contract(doc)
    assert len(clauses) >= 2
    assert all(cl.token_count <= 450 for cl in clauses)

    chunks = segment_fixed_chunks(doc)
    assert len(chunks) >= 2
    assert all(ch.token_count <= 512 for ch in chunks)


def test_gate_requires_cross_encoder_sigmoid_rerank_score():
    from app.models import RetrievalBundle, RetrievalHit
    from app.retrieval.gate import evaluate_confidence_gate

    hit = RetrievalHit(
        id="SEC-1.1",
        kind="clause",
        text="Liability is capped at twelve months of fees.",
        section_path="Article I > Section 1.1",
        heading="Liability Cap",
        page_range=[1, 1],
        char_span=[0, 44],
        dense_score=0.9,
        bm25_score=0.9,
        rrf_score=0.03,
        final_score=0.9,
        rerank_score=None,
    )
    bundle = RetrievalBundle(
        contract_id="c1",
        query="liability cap",
        mode="clause",
        hits=[hit],
        agreement=1.0,
        used_reranker=False,
        latency_ms=1.0,
    )
    res = evaluate_confidence_gate(bundle)
    assert res.passed is False
    assert "rerank_score" in res.reason.lower()


def test_eval_metrics_separate_wrong_citation_from_verifier_and_split_50_50():
    from app.eval.benchmark import compute_wrong_citation_and_verifier_rates, split_50_50_stratified

    rates = compute_wrong_citation_and_verifier_rates(
        cited_records=[
            {"cited_span": (10, 40), "gold_spans": [(20, 50)], "verifier_passed": False},
            {"cited_span": (100, 140), "gold_spans": [(20, 50)], "verifier_passed": True},
        ]
    )
    assert rates["wrong_citation_rate"] == 0.5
    assert rates["verifier_failure_rate"] == 0.5

    val, test_items = split_50_50_stratified(
        [{"contract_id": f"c{i}", "q": f"q{i}"} for i in range(6)]
    )
    assert len(val) == 3
    assert len(test_items) == 3


def test_offline_full_review_zero_non_localhost_connections(tmp_path: Path):
    """Run a full 4-round review in offline mode with network guard active and assert zero external attempts."""
    from app.security.network_guard import network_guard

    store = ChromaDBStore(use_in_memory=True, allow_fallback_for_tests=True)
    llm = ScriptedOllamaClient(
        {
            DrafterOutput: [
                DrafterOutput(
                    claims=[
                        Claim(
                            message="Liability is capped at twelve months of fees.",
                            claim_id="CLM-1",
                            topic="liability_cap",
                            clause_id="SEC-1.1",
                            quote="Provider's aggregate liability shall not exceed the fees paid in the preceding twelve months.",
                            finding="Liability is capped at 12 months of fees.",
                            risk_level="high",
                        )
                    ]
                )
            ],
            AdversarialOutput: [AdversarialOutput(objections=[])],
            MediatorOutput: [
                MediatorOutput(
                    verdicts=[
                        MediatorVerdict(
                            message="Liability is capped at twelve months of fees.",
                            claim_id="CLM-1",
                            topic="liability_cap",
                            clause_id="SEC-1.1",
                            status="grounded",
                            risk_level="high",
                            finding="Liability is capped at 12 months of fees.",
                            quote="Provider's aggregate liability shall not exceed the fees paid in the preceding twelve months.",
                            rationale="Verified verbatim quote.",
                            dissent_summary="",
                            confidence=0.92,
                        )
                    ]
                )
            ],
        }
    )
    network_guard.reset_counters()
    app = create_app(
        vector_store=store,
        ollama_client=llm,
        contracts_dir=tmp_path / "contracts",
        debates_dir=tmp_path / "debates",
        verifier_log_path=tmp_path / "verifier_failures.jsonl",
        gate_log_path=tmp_path / "gate_decisions.jsonl",
        run_mode_override="offline",
        enforce_network_guard=True,
    )
    try:
        client = TestClient(app)
        health = client.get("/health").json()
        assert health["run_mode"] == "offline"
        assert health["network_guard_active"] is True
        assert health["network_guard_blocked_count"] == 0

        cid = client.post(
            "/upload",
            data={"title": "Offline MSA"},
            files={"file": ("msa.txt", SAMPLE_CONTRACT_TEXT.encode("utf-8"), "text/plain")},
        ).json()["contract"]["id"]

        resp = client.post(
            f"/query/{cid}/stream",
            json={
                "query": "aggregate liability cap preceding twelve months",
                "gate_config": {"w1": 0.60, "w2": 0.25, "w3": 0.15, "tau": 0.10, "delta": 0.0},
            },
        )
        assert resp.status_code == 200
        events = _parse_sse(resp.text)
        final_payload = next(p for t, p in events if t == "final_answer")
        assert final_payload["run_mode"] == "offline"
        assert final_payload["status"] == "complete"
        assert network_guard.snapshot()["blocked_count"] == 0
        assert network_guard.get_non_localhost_attempts() == []
    finally:
        network_guard.uninstall()


