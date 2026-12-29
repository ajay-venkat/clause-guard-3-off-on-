from __future__ import annotations

from datetime import datetime, timezone
from typing import Any, Literal, Optional
from pydantic import BaseModel, Field

RunMode = Literal["offline", "external"]
ProviderId = Literal["ollama", "openrouter", "gemini"]

LegalTopic = Literal[
    "termination",
    "liability_cap",
    "indemnity",
    "ip_assignment",
    "non_compete",
    "governing_law",
    "auto_renewal",
    "confidentiality",
    "general",
]

RiskLevel = Literal["low", "medium", "high", "critical"]
AttackType = Literal["unsupported", "miscited", "overbroad", "missing_exception"]
RebuttalStance = Literal["defend", "concede", "amend"]
VerdictStatus = Literal["grounded", "disputed", "refused"]
AgentRole = Literal["drafter", "adversarial", "drafter_rebuttal", "mediator"]
AgentCardId = Literal["drafter", "adversarial", "mediator"]
ClauseLevel = Literal["article", "section", "clause", "subclause", "window"]
VerifierMatchType = Literal[
    "exact_pass",
    "fuzzy_pass",
    "rejected_missing_clause",
    "rejected_too_short",
    "rejected_critical_token",
    "rejected_low_similarity",
]
GroundednessLabel = Literal["entailed", "neutral", "contradicted", "unavailable"]


class PageSpan(BaseModel):
    page_number: int
    start_char: int
    end_char: int
    text: str


class ParsedDocument(BaseModel):
    text: str
    pages: list[PageSpan]
    source_format: Literal["pdf", "docx", "txt", "md"]
    warnings: list[str] = Field(default_factory=list)
    char_count: int
    word_count: int


class ClauseNode(BaseModel):
    clause_id: str
    parent_id: Optional[str] = None
    level: ClauseLevel
    heading: str
    text: str
    section_path: str
    page_range: tuple[int, int]
    char_span: tuple[int, int]
    token_count: int
    part_index: Optional[int] = None
    total_parts: Optional[int] = None
    cross_refs: list[str] = Field(default_factory=list)
    children_ids: list[str] = Field(default_factory=list)
    fallback_warning: Optional[str] = None


class ChunkNode(BaseModel):
    chunk_id: str
    text: str
    page_range: tuple[int, int]
    char_span: tuple[int, int]
    token_count: int
    heading: str = "Fixed Chunk"


class ContractRecord(BaseModel):
    id: str
    title: str
    category: str = "Commercial Agreement"
    file_name: str
    source_format: Literal["pdf", "docx", "txt", "md"]
    page_count: int
    clause_count: int
    chunk_count: int
    cross_ref_count: int
    max_depth: int
    warnings: list[str] = Field(default_factory=list)
    full_text: str
    pages: list[PageSpan]
    clauses: list[ClauseNode]
    chunks: list[ChunkNode]
    created_at: str = Field(default_factory=lambda: datetime.now(timezone.utc).isoformat())


class ContractSummary(BaseModel):
    id: str
    title: str
    category: str
    file_name: str
    source_format: str
    page_count: int
    clause_count: int
    chunk_count: int
    cross_ref_count: int
    max_depth: int
    warning_count: int
    created_at: str


class RetrievalHit(BaseModel):
    id: str
    heading: str
    section_path: str
    text: str
    page_range: tuple[int, int]
    char_span: tuple[int, int]
    dense_score: float
    bm25_score: float
    rrf_score: float
    rerank_score: Optional[float] = None
    final_score: float
    dense_rank: Optional[int] = None
    bm25_rank: Optional[int] = None


class RetrievalBundle(BaseModel):
    mode: Literal["clause", "chunk"]
    hits: list[RetrievalHit]
    agreement: float
    used_reranker: bool = False
    latency_ms: float
    top_dense_ids: list[str] = Field(default_factory=list)
    top_bm25_ids: list[str] = Field(default_factory=list)


class GateConfig(BaseModel):
    w1: float = 0.60
    w2: float = 0.25
    w3: float = 0.15
    tau: float = 0.42
    delta: float = 0.05
    use_reranker: bool = True


class GateResult(BaseModel):
    passed: bool
    reason_code: Literal["passed", "empty_retrieval", "low_confidence", "ambiguous_margin"]
    reason: str
    confidence_score: float
    s1: float
    s2: float
    margin: float
    agreement: float
    top_candidates: list[RetrievalHit] = Field(default_factory=list)
    config_used: GateConfig


# `message` is declared FIRST in every agent output schema so streamed JSON feeds the speech bubble first.
class Claim(BaseModel):
    message: str = Field(default="", description="One crisp plain-English sentence under 24 words for live display.")
    claim_id: str
    topic: LegalTopic = "general"
    clause_id: str
    quote: str = Field(min_length=8)
    finding: str
    risk_level: RiskLevel = "medium"


class DrafterOutput(BaseModel):
    claims: list[Claim] = Field(default_factory=list)


class Objection(BaseModel):
    message: str = Field(default="", description="One crisp plain-English sentence under 24 words stating the challenge.")
    claim_id: str
    clause_id: str
    attack_type: AttackType
    reason: str
    counter_quote: str = Field(min_length=8)
    severity: Literal["minor", "major"] = "major"
    verified: bool = False
    fuzzy_pass: bool = False
    match_score: float = 0.0
    char_span: Optional[tuple[int, int]] = None


class AdversarialOutput(BaseModel):
    objections: list[Objection] = Field(default_factory=list)


class Rebuttal(BaseModel):
    message: str = Field(default="", description="One crisp plain-English sentence under 24 words answering the objection.")
    claim_id: str
    clause_id: str
    stance: RebuttalStance
    response: str
    rebuttal_quote: str = Field(min_length=8)
    amended_finding: Optional[str] = None
    verified: bool = False
    fuzzy_pass: bool = False
    match_score: float = 0.0
    char_span: Optional[tuple[int, int]] = None


class RebuttalOutput(BaseModel):
    rebuttals: list[Rebuttal] = Field(default_factory=list)


class MediatorVerdict(BaseModel):
    message: str = Field(default="", description="One crisp plain-English sentence under 24 words giving the ruling.")
    claim_id: str
    topic: LegalTopic = "general"
    clause_id: str
    status: VerdictStatus
    risk_level: RiskLevel = "medium"
    finding: str
    quote: str = Field(min_length=8)
    rationale: str
    dissent_summary: str = ""
    confidence: float = Field(ge=0.0, le=1.0, default=0.5)
    match_score: float = 0.0
    fuzzy_pass: bool = False
    unresolved_objections: int = 0
    char_span: Optional[tuple[int, int]] = None
    page_range: Optional[tuple[int, int]] = None
    groundedness: Optional["GroundednessResult"] = None


class MediatorOutput(BaseModel):
    verdicts: list[MediatorVerdict] = Field(default_factory=list)


class GroundednessResult(BaseModel):
    label: GroundednessLabel = "unavailable"
    score: float = 0.0
    model: str = ""
    detail: str = ""


class VerifierResult(BaseModel):
    agent: AgentRole
    round: int
    attempt: int
    target_id: str
    clause_id: str
    clause_exists: bool
    match_score: float
    passed: bool
    fuzzy_pass: bool = False
    match_type: VerifierMatchType = "exact_pass"
    critical_token_issues: list[str] = Field(default_factory=list)
    reason: str
    matched_span: Optional[tuple[int, int]] = None
    quote: str
    groundedness: Optional[GroundednessResult] = None


class TokenUsage(BaseModel):
    prompt_tokens: int = 0
    completion_tokens: int = 0
    total_tokens: int = 0
    cost_usd: float = 0.0
    cost_source: Literal["provider", "catalog", "local", "unknown"] = "unknown"


class AgentUsageSummary(BaseModel):
    model: str = ""
    prompt_tokens: int = 0
    completion_tokens: int = 0
    total_tokens: int = 0
    cost_usd: float = 0.0
    turns: int = 0


class DebateUsageSummary(BaseModel):
    prompt_tokens: int = 0
    completion_tokens: int = 0
    total_tokens: int = 0
    cost_usd: float = 0.0
    by_agent: dict[str, AgentUsageSummary] = Field(default_factory=dict)


class DebateRoundSummary(BaseModel):
    round: int
    role: AgentRole
    title: str
    item_count: int
    verified_count: int
    failed_count: int
    retried: bool
    status: Literal["complete", "skipped", "degraded"]
    summary: str
    latency_ms: int


class QueryRequest(BaseModel):
    query: str = Field(min_length=3, max_length=600)
    gate_config: Optional[GateConfig] = None
    top_k: int = Field(default=5, ge=1, le=10)
    provider: Optional[ProviderId] = None
    external_confirmed: bool = False


class CompareRequest(BaseModel):
    contract_id: str = Field(min_length=3, max_length=80)
    query: str = Field(min_length=3, max_length=600)
    gate_config: Optional[GateConfig] = None


class EvaluateRequest(BaseModel):
    gate_config: Optional[GateConfig] = None
    re_tune: bool = False


class ModeUpdateRequest(BaseModel):
    run_mode: RunMode
    provider: Optional[ProviderId] = None
    external_confirmed: bool = False


class SSEEventEnvelope(BaseModel):
    type: Literal[
        "queue_status",
        "stage_status",
        "retrieval_result",
        "gate_decision",
        "agent_status",
        "agent_token",
        "agent_turn",
        "verifier_result",
        "debate_round_summary",
        "debate_saved",
        "final_answer",
        "error",
    ]
    timestamp: str = Field(default_factory=lambda: datetime.now(timezone.utc).isoformat())
    payload: dict[str, Any]
