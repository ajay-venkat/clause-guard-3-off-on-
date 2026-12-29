from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, AsyncIterator, Optional

import httpx
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse

from app.agents.debate_graph import run_debate_pipeline
from app.agents.providers import (
    ExternalProviderBlockedError,
    OllamaProvider,
    ProviderError,
    ProviderModelMissingError,
    ProviderTimeoutError,
    ProviderUnavailableError,
    create_provider,
)
from app.config import RunMode, settings
from app.ingestion.parser import MalformedDocumentError, ScannedPDFError, parse_contract_file
from app.ingestion.segmenter import segment_contract, segment_fixed_chunks
from app.models import (
    CompareRequest,
    ContractRecord,
    ContractSummary,
    EvaluateRequest,
    GateConfig,
    ModeUpdateRequest,
    QueryRequest,
)
from app.retrieval.gate import evaluate_confidence_gate
from app.retrieval.store import (
    BaseContractVectorStore,
    ChromaDBStore,
    EmbedderUnavailableError,
    RerankerUnavailableError,
    check_offline_hf_models,
)
from app.security.network_guard import (
    NetworkGuardError,
    build_guarded_httpx_transport,
    network_guard,
)
from app.security.redaction import (
    SecretRedactionFilter,
    redact_obj,
    redact_text,
    validate_model_id_env_vars,
)

# Install secret redaction filter on ClauseGuard logger hierarchy
logger = logging.getLogger("clauseguard.api")
_cg_root_logger = logging.getLogger("clauseguard")
if not any(isinstance(f, SecretRedactionFilter) for f in _cg_root_logger.filters):
    _cg_root_logger.addFilter(SecretRedactionFilter())

SAFE_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{3,80}$")


def _sse_frame(event_type: str, payload: dict[str, Any]) -> str:
    body = json.dumps(
        {
            "type": event_type,
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "payload": redact_obj(payload),
        }
    )
    return f"event: {event_type}\ndata: {body}\n\n"


def _build_final_answer_dict(
    *,
    gate_passed: bool,
    verdicts: list[dict[str, Any]],
    verifier_checks: list[dict[str, Any]],
    clauses: list[Any],
) -> dict[str, Any]:
    if not gate_passed:
        return {
            "plain_language_answer": "I could not answer this safely from the contract because the retrieval confidence gate refused this query.",
            "verdict": "refused",
            "risk_level": "low",
            "supporting_quotes": [],
            "dissent": [],
            "verified_claim_count": 0,
            "withdrawn_claim_count": 0,
        }
    clause_map = {c.clause_id: c for c in clauses}
    verified_verdicts = [v for v in verdicts if v.get("status") != "refused"]
    refused_count = sum(1 for c in verifier_checks if not c.get("passed", False))
    dissent = [str(v.get("dissent_summary")).strip() for v in verdicts if str(v.get("dissent_summary", "")).strip()]
    has_disputed = any(v.get("status") == "disputed" for v in verdicts)
    verdict_status = "refused" if not verified_verdicts else ("disputed" if has_disputed else "grounded")
    risk_rank = {"low": 0, "medium": 1, "high": 2, "critical": 3}
    top_risk = "low"
    for v in verified_verdicts or verdicts:
        r = str(v.get("risk_level", "low"))
        if risk_rank.get(r, 0) > risk_rank.get(top_risk, 0):
            top_risk = r
    quotes = []
    for v in verified_verdicts:
        cid = v.get("clause_id", "")
        cl = clause_map.get(cid)
        quotes.append(
            {
                "claim_id": v.get("claim_id", ""),
                "clause_id": cid,
                "quote": v.get("quote", ""),
                "heading": cl.heading if cl else cid,
                "page_range": list(v.get("page_range") or (cl.page_range if cl else (1, 1))),
                "char_span": list(v.get("char_span")) if v.get("char_span") else None,
                "match_score": float(v.get("match_score", 0.0)),
                "fuzzy_pass": bool(v.get("fuzzy_pass", False)),
                "groundedness": v.get("groundedness"),
            }
        )
    if verified_verdicts:
        plain = " ".join(str(v.get("message") or v.get("finding") or "").strip() for v in verified_verdicts[:2]).strip()
    else:
        plain = "No claim passed verbatim quote verification, so all unverified claims were withdrawn."
    return {
        "plain_language_answer": plain,
        "verdict": verdict_status,
        "risk_level": top_risk,
        "supporting_quotes": quotes,
        "dissent": dissent,
        "verified_claim_count": len(verified_verdicts),
        "withdrawn_claim_count": refused_count,
    }


def _apply_offline_env_and_guard(run_mode: RunMode) -> None:
    if run_mode == "offline":
        os.environ["HF_HUB_OFFLINE"] = "1"
        os.environ["TRANSFORMERS_OFFLINE"] = "1"
        extra = [h.strip() for h in settings.offline_allowed_hosts.split(",") if h.strip()]
        network_guard.install(extra_hosts=extra, ollama_base_url=settings.ollama_base_url)
    else:
        network_guard.uninstall()


def create_app(
    *,
    vector_store: BaseContractVectorStore | None = None,
    ollama_client: object | None = None,
    nemotron_client: object | None = None,
    contracts_dir: Path | None = None,
    debates_dir: Path | None = None,
    verifier_log_path: Path | None = None,
    gate_log_path: Path | None = None,
    run_mode_override: RunMode | None = None,
    enforce_network_guard: bool = True,
) -> FastAPI:
    app = FastAPI(title="ClauseGuard Canonical API", version="2.0.0")
    origins = [o.strip() for o in settings.allowed_origins.split(",") if o.strip()]
    app.add_middleware(
        CORSMiddleware,
        allow_origins=origins or ["http://localhost:3000", "http://127.0.0.1:3000"],
        allow_credentials=False,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    state_holder: dict[str, Any] = {
        "run_mode": (run_mode_override or settings.run_mode or "offline").strip().lower(),
        "external_confirmed": False,
        "provider_id": "ollama",
        "model_validation": [],
    }
    if state_holder["run_mode"] not in ("offline", "external"):
        state_holder["run_mode"] = "offline"

    if enforce_network_guard:
        _apply_offline_env_and_guard(state_holder["run_mode"])

    # Startup check for secret-shaped strings in model-ID env vars
    secret_model_issues = validate_model_id_env_vars(settings.raw_model_env_map())
    for issue in secret_model_issues:
        logger.error("[STARTUP] %s", issue["error"])

    store = vector_store or ChromaDBStore(chroma_dir=str(settings.chroma_dir))

    def _resolve_active_llm(requested_provider: Optional[str] = None) -> tuple[Any, str, dict[str, str]]:
        mode: RunMode = state_holder["run_mode"]
        if nemotron_client is not None and mode == "external":
            llm_obj = nemotron_client
            pid = getattr(llm_obj, "provider_id", "openrouter")
            am = llm_obj.agent_models() if hasattr(llm_obj, "agent_models") else {
                "drafter": getattr(llm_obj, "model", ""),
                "adversarial": getattr(llm_obj, "model", ""),
                "mediator": getattr(llm_obj, "model", ""),
            }
            return llm_obj, pid, am
        if ollama_client is not None and (mode == "offline" or requested_provider in (None, "ollama")):
            llm_obj = ollama_client
            m = getattr(llm_obj, "model", settings.ollama_model)
            return llm_obj, "ollama", {"drafter": m, "adversarial": m, "mediator": m}

        llm_obj = create_provider(mode, requested_provider)
        pid = getattr(llm_obj, "provider_id", "ollama")
        am = llm_obj.agent_models() if hasattr(llm_obj, "agent_models") else {
            "drafter": getattr(llm_obj, "model", ""),
            "adversarial": getattr(llm_obj, "model", ""),
            "mediator": getattr(llm_obj, "model", ""),
        }
        return llm_obj, pid, am

    if state_holder["run_mode"] == "external":
        state_holder["provider_id"] = (settings.model_provider or "openrouter").strip().lower()
    else:
        state_holder["provider_id"] = "ollama"

    @app.on_event("startup")
    async def _startup_checks() -> None:
        if state_holder["run_mode"] == "external" and state_holder["provider_id"] == "openrouter":
            try:
                from app.agents.external_providers import OpenRouterProvider

                prov = OpenRouterProvider()
                state_holder["model_validation"] = await prov.validate_models()
            except Exception as exc:
                logger.warning("Startup OpenRouter catalog check skipped: %s", redact_text(str(exc)))
        elif secret_model_issues:
            state_holder["model_validation"] = secret_model_issues

    cdir = contracts_dir or settings.contracts_dir
    ddir = debates_dir or settings.debates_dir
    vlog = verifier_log_path or settings.verifier_log_path
    glog = gate_log_path or settings.gate_log_path
    cdir.mkdir(parents=True, exist_ok=True)
    ddir.mkdir(parents=True, exist_ok=True)

    contracts: dict[str, ContractRecord] = {}
    queue_items: list[dict[str, Any]] = []
    queue_lock = asyncio.Lock()

    def _append_jsonl(path: Path, entry: dict[str, Any]) -> None:
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            with path.open("a", encoding="utf-8") as fh:
                fh.write(json.dumps(redact_obj(entry)) + "\n")
        except Exception as exc:
            logger.warning("Failed to append JSONL log %s: %s", path.name, exc)

    def _read_jsonl(path: Path, limit: int = 100) -> list[dict[str, Any]]:
        if not path.exists():
            return []
        lines = [ln for ln in path.read_text(encoding="utf-8").splitlines() if ln.strip()]
        out: list[dict[str, Any]] = []
        for ln in reversed(lines[-limit:]):
            try:
                out.append(redact_obj(json.loads(ln)))
            except Exception:
                continue
        return out

    def _safe_path(base: Path, cid: str) -> Path:
        if not SAFE_ID_RE.match(cid):
            raise HTTPException(status_code=400, detail="Invalid ID.")
        resolved = (base / f"{cid}.json").resolve()
        if base.resolve() not in resolved.parents:
            raise HTTPException(status_code=400, detail="Invalid path.")
        return resolved

    def _save_debate(contract_id: str, record: dict[str, Any]) -> None:
        dfile = _safe_path(ddir, contract_id)
        existing: list[dict[str, Any]] = []
        if dfile.exists():
            try:
                loaded = json.loads(dfile.read_text(encoding="utf-8"))
                if isinstance(loaded, list):
                    existing = loaded
            except Exception:
                existing = []
        cleaned = redact_obj(record)
        updated = [cleaned, *[d for d in existing if d.get("id") != cleaned.get("id")]][:40]
        dfile.write_text(json.dumps(updated, indent=2), encoding="utf-8")

    def _to_summary(c: ContractRecord) -> ContractSummary:
        return ContractSummary(
            id=c.id,
            title=c.title,
            category=c.category,
            file_name=c.file_name,
            source_format=c.source_format,
            page_count=c.page_count,
            clause_count=c.clause_count,
            chunk_count=c.chunk_count,
            cross_ref_count=c.cross_ref_count,
            max_depth=c.max_depth,
            warning_count=len(c.warnings),
            created_at=c.created_at,
        )

    def _available_providers(mode: RunMode) -> list[dict[str, Any]]:
        ollama_entry = {
            "id": "ollama",
            "model": settings.ollama_model,
            "agent_models": {
                "drafter": settings.ollama_model,
                "adversarial": settings.ollama_model,
                "mediator": settings.ollama_model,
            },
            "external": False,
            "configured": bool(settings.ollama_base_url),
        }
        if mode == "offline":
            return [ollama_entry]
        safe_or = settings.safe_model_map()
        providers = [ollama_entry]
        if settings.openrouter_api_key:
            providers.append(
                {
                    "id": "openrouter",
                    "model": f"{safe_or['drafter']} / {safe_or['adversarial']} / {safe_or['mediator']}",
                    "agent_models": safe_or,
                    "external": True,
                    "configured": True,
                }
            )
        if settings.gemini_api_key:
            providers.append(
                {
                    "id": "gemini",
                    "model": settings.gemini_model,
                    "agent_models": {
                        "drafter": settings.gemini_model,
                        "adversarial": settings.gemini_model,
                        "mediator": settings.gemini_model,
                    },
                    "external": True,
                    "configured": True,
                }
            )
        return providers

    # Load persisted contracts on startup
    for path in cdir.glob("*.json"):
        try:
            rec = ContractRecord.model_validate_json(path.read_text(encoding="utf-8"))
            contracts[rec.id] = rec
            store.index_contract(rec.id, rec.clauses, rec.chunks)
        except Exception as exc:
            logger.warning("Failed to load or index persisted contract %s: %s", path.name, exc)

    async def _probe_ollama() -> dict[str, Any]:
        base_url = settings.ollama_base_url.rstrip("/")
        target_model = settings.ollama_model
        info: dict[str, Any] = {
            "ollama_base_url": base_url,
            "ollama_reachable": False,
            "ollama_models": [],
            "ollama_model_pulled": False,
            "model_pulled": False,
        }
        try:
            kwargs: dict[str, Any] = {"timeout": 2.5}
            if network_guard.active:
                kwargs["transport"] = build_guarded_httpx_transport()
            async with httpx.AsyncClient(**kwargs) as client:
                resp = await client.get(f"{base_url}/api/tags")
                resp.raise_for_status()
                pulled = [m.get("name", "") for m in resp.json().get("models", []) if m.get("name")]
            has_model = any(m == target_model or m.startswith(f"{target_model}:") for m in pulled)
            info["ollama_reachable"] = True
            info["ollama_models"] = pulled
            info["ollama_model_pulled"] = has_model
            info["model_pulled"] = has_model
        except Exception as exc:
            info["ollama_error"] = redact_text(str(exc))
        return info

    @app.get("/health")
    async def health() -> dict[str, Any]:
        mode: RunMode = state_holder["run_mode"]
        hf_status = check_offline_hf_models()
        ollama_info = await _probe_ollama()
        guard_snap = network_guard.snapshot()
        active_provider = "ollama" if mode == "offline" else state_holder["provider_id"]
        avail = _available_providers(mode)
        active_meta = next((p for p in avail if p["id"] == active_provider), avail[0])
        fully_offline_ready = bool(
            mode == "offline"
            and ollama_info["ollama_reachable"]
            and ollama_info["model_pulled"]
            and hf_status.get("embedder_cached")
            and hf_status.get("reranker_cached")
            and hf_status.get("nli_cached")
            and guard_snap["active"]
        )
        return redact_obj(
            {
                "status": "ok",
                "run_mode": mode,
                "provider": active_meta["id"],
                "model": active_meta["model"],
                "agent_models": active_meta["agent_models"],
                "external": bool(active_meta["external"]),
                "has_api_key": bool(
                    settings.openrouter_api_key if active_meta["id"] == "openrouter"
                    else settings.gemini_api_key if active_meta["id"] == "gemini"
                    else settings.ollama_base_url
                ),
                "model_validation": state_holder["model_validation"] or secret_model_issues,
                "secret_model_var_warnings": [i["env_var"] for i in secret_model_issues],
                "available_providers": avail,
                "contract_count": len(contracts),
                "embedding_model": settings.embedding_model_name,
                "reranker_model": settings.reranker_model_name,
                "nli_model": settings.nli_model_name,
                "hf_offline": os.environ.get("HF_HUB_OFFLINE", "0") == "1",
                "chroma_dir": str(settings.chroma_dir),
                "network_guard_active": bool(guard_snap["active"]),
                "network_guard_blocked_count": int(guard_snap["blocked_count"]),
                "fully_offline_ready": fully_offline_ready,
                "external_confirmed": bool(state_holder["external_confirmed"]),
                **hf_status,
                **ollama_info,
            }
        )

    @app.get("/mode")
    async def get_mode() -> dict[str, Any]:
        mode: RunMode = state_holder["run_mode"]
        return {
            "run_mode": mode,
            "provider": "ollama" if mode == "offline" else state_holder["provider_id"],
            "network_guard_active": network_guard.active,
            "external_confirmed": bool(state_holder["external_confirmed"]),
            "available_providers": _available_providers(mode),
        }

    @app.post("/mode")
    async def update_mode(req: ModeUpdateRequest) -> dict[str, Any]:
        if req.run_mode == "external" and not req.external_confirmed:
            raise HTTPException(
                status_code=400,
                detail="Explicit confirmation is required before enabling EXTERNAL API mode.",
            )
        state_holder["run_mode"] = req.run_mode
        state_holder["external_confirmed"] = bool(req.external_confirmed) if req.run_mode == "external" else False
        if req.run_mode == "offline":
            state_holder["provider_id"] = "ollama"
        else:
            chosen = req.provider or settings.model_provider or "openrouter"
            if chosen == "ollama" and settings.openrouter_api_key:
                chosen = "openrouter"
            elif chosen == "ollama" and settings.gemini_api_key:
                chosen = "gemini"
            state_holder["provider_id"] = chosen

        if enforce_network_guard:
            _apply_offline_env_and_guard(req.run_mode)

        logger.info("Switched RUN_MODE=%s provider=%s network_guard=%s", req.run_mode, state_holder["provider_id"], network_guard.active)
        return await health()

    @app.get("/contracts")
    async def list_contracts() -> dict[str, Any]:
        items = [_to_summary(c).model_dump() for c in contracts.values()]
        return {"contracts": items}

    @app.get("/contracts/{contract_id}")
    async def get_contract(contract_id: str) -> dict[str, Any]:
        _safe_path(cdir, contract_id)
        rec = contracts.get(contract_id)
        if not rec:
            raise HTTPException(status_code=404, detail="Contract not found.")
        return {"contract": rec.model_dump()}

    async def _ingest_document(file_name: str, data: bytes, title: str, category: str) -> ContractRecord:
        parsed = parse_contract_file(file_name, data)
        clauses, warnings, max_depth = segment_contract(parsed, settings.max_clause_tokens)
        chunks = segment_fixed_chunks(parsed, settings.chunk_tokens, settings.chunk_overlap_tokens)
        cid = f"ctr-{uuid.uuid4().hex[:12]}"
        rec = ContractRecord(
            id=cid,
            title=title.strip()[:120] or Path(file_name).name,
            category=category.strip()[:80] or "Commercial Agreement",
            file_name=Path(file_name).name,
            source_format=parsed.source_format,
            page_count=len(parsed.pages),
            clause_count=len(clauses),
            chunk_count=len(chunks),
            cross_ref_count=sum(len(c.cross_refs) for c in clauses),
            max_depth=max_depth,
            warnings=warnings,
            full_text=parsed.text,
            pages=parsed.pages,
            clauses=clauses,
            chunks=chunks,
        )
        contracts[cid] = rec
        store.index_contract(cid, clauses, chunks)
        _safe_path(cdir, cid).write_text(rec.model_dump_json(indent=2), encoding="utf-8")
        return rec

    @app.post("/upload", status_code=201)
    async def upload_contract(
        file: UploadFile = File(...),
        title: str = Form("Untitled Contract"),
        category: str = Form("Commercial Agreement"),
    ) -> dict[str, Any]:
        data = await file.read()
        try:
            rec = await _ingest_document(file.filename or "contract.txt", data, title, category)
        except ScannedPDFError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except MalformedDocumentError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except (EmbedderUnavailableError, RerankerUnavailableError) as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        return {"contract": rec.model_dump()}

    @app.post("/upload/stream")
    async def upload_contract_stream(
        file: UploadFile = File(...),
        title: str = Form("Untitled Contract"),
        category: str = Form("Commercial Agreement"),
    ) -> StreamingResponse:
        data = await file.read()
        fname = file.filename or "contract.txt"

        async def _stream() -> AsyncIterator[str]:
            t0 = time.perf_counter()
            yield _sse_frame("stage_status", {"stage": "parse", "state": "running", "message": f"Parsing {fname}..."})
            try:
                parsed = parse_contract_file(fname, data)
            except (ScannedPDFError, MalformedDocumentError) as exc:
                yield _sse_frame("stage_status", {"stage": "parse", "state": "error", "message": str(exc)})
                yield _sse_frame("error", {"code": "PARSE_ERROR", "message": str(exc)})
                return
            yield _sse_frame("stage_status", {"stage": "parse", "state": "completed", "message": f"Parsed {len(parsed.pages)} page(s), {parsed.word_count} words.", "latency_ms": int((time.perf_counter() - t0) * 1000)})

            t1 = time.perf_counter()
            yield _sse_frame("stage_status", {"stage": "segment", "state": "running", "message": "Segmenting hierarchical clauses..."})
            clauses, warnings, max_depth = segment_contract(parsed, settings.max_clause_tokens)
            chunks = segment_fixed_chunks(parsed, settings.chunk_tokens, settings.chunk_overlap_tokens)
            yield _sse_frame("stage_status", {"stage": "segment", "state": "completed", "message": f"{len(clauses)} clauses, {len(chunks)} chunks (max depth {max_depth}).", "latency_ms": int((time.perf_counter() - t1) * 1000)})

            t2 = time.perf_counter()
            yield _sse_frame("stage_status", {"stage": "index", "state": "running", "message": "Indexing into ChromaDB + BM25..."})
            cid = f"ctr-{uuid.uuid4().hex[:12]}"
            rec = ContractRecord(
                id=cid,
                title=title.strip()[:120] or Path(fname).name,
                category=category.strip()[:80] or "Commercial Agreement",
                file_name=Path(fname).name,
                source_format=parsed.source_format,
                page_count=len(parsed.pages),
                clause_count=len(clauses),
                chunk_count=len(chunks),
                cross_ref_count=sum(len(c.cross_refs) for c in clauses),
                max_depth=max_depth,
                warnings=warnings,
                full_text=parsed.text,
                pages=parsed.pages,
                clauses=clauses,
                chunks=chunks,
            )
            try:
                store.index_contract(cid, clauses, chunks)
            except Exception as exc:
                yield _sse_frame("stage_status", {"stage": "index", "state": "error", "message": str(exc)})
                yield _sse_frame("error", {"code": "INDEX_ERROR", "message": str(exc)})
                return
            contracts[cid] = rec
            _safe_path(cdir, cid).write_text(rec.model_dump_json(indent=2), encoding="utf-8")
            yield _sse_frame("stage_status", {"stage": "index", "state": "completed", "message": f"Indexed {len(clauses)} clauses into local ChromaDB.", "latency_ms": int((time.perf_counter() - t2) * 1000)})
            yield _sse_frame("final_answer", {"contract": rec.model_dump()})

        return StreamingResponse(
            _stream(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache, no-transform", "Connection": "keep-alive", "X-Accel-Buffering": "no"},
        )

    @app.delete("/contracts/{contract_id}")
    async def delete_contract(contract_id: str) -> dict[str, Any]:
        target = _safe_path(cdir, contract_id)
        if contract_id not in contracts:
            raise HTTPException(status_code=404, detail="Contract not found.")
        contracts.pop(contract_id, None)
        store.delete_contract(contract_id)
        if target.exists():
            target.unlink()
        return {"deleted": True, "id": contract_id}

    @app.get("/queue")
    async def get_queue() -> dict[str, Any]:
        return {"queue": queue_items[-25:]}

    @app.get("/verifier-logs")
    async def get_verifier_logs() -> dict[str, Any]:
        return {"logs": _read_jsonl(vlog, 100)}

    @app.get("/gate-logs")
    async def get_gate_logs() -> dict[str, Any]:
        return {"logs": _read_jsonl(glog, 100)}

    @app.get("/contracts/{contract_id}/debates")
    async def get_contract_debates(contract_id: str) -> dict[str, Any]:
        dfile = _safe_path(ddir, contract_id)
        if not dfile.exists():
            return {"debates": []}
        try:
            return {"debates": redact_obj(json.loads(dfile.read_text(encoding="utf-8")))}
        except Exception:
            return {"debates": []}

    @app.delete("/contracts/{contract_id}/debates/{debate_id}")
    async def delete_contract_debate(contract_id: str, debate_id: str) -> dict[str, Any]:
        dfile = _safe_path(ddir, contract_id)
        if not SAFE_ID_RE.match(debate_id):
            raise HTTPException(status_code=400, detail="Invalid debate ID.")
        if not dfile.exists():
            raise HTTPException(status_code=404, detail="Debate not found.")
        items = json.loads(dfile.read_text(encoding="utf-8"))
        next_items = [d for d in items if d.get("id") != debate_id]
        if len(next_items) == len(items):
            raise HTTPException(status_code=404, detail="Debate not found.")
        dfile.write_text(json.dumps(next_items, indent=2), encoding="utf-8")
        return {"deleted": True, "id": debate_id}

    @app.post("/compare")
    async def compare_modes(req: CompareRequest) -> dict[str, Any]:
        _safe_path(cdir, req.contract_id)
        rec = contracts.get(req.contract_id)
        if not rec:
            raise HTTPException(status_code=404, detail="Contract not found.")
        cfg = req.gate_config or GateConfig(
            w1=settings.gate_w1,
            w2=settings.gate_w2,
            w3=settings.gate_w3,
            tau=settings.gate_tau,
            delta=settings.gate_delta,
            use_reranker=settings.use_reranker,
        )
        clause_ret = store.search(req.contract_id, req.query, mode="clause", top_k=5, use_reranker=cfg.use_reranker)
        chunk_ret = store.search(req.contract_id, req.query, mode="chunk", top_k=5, use_reranker=cfg.use_reranker)
        return {
            "query": req.query,
            "contract_title": rec.title,
            "clause_mode": {"retrieval": clause_ret.model_dump(), "gate": evaluate_confidence_gate(clause_ret, cfg).model_dump()},
            "chunk_mode": {"retrieval": chunk_ret.model_dump(), "gate": evaluate_confidence_gate(chunk_ret, cfg).model_dump()},
        }

    @app.get("/eval/results")
    async def get_eval_results() -> dict[str, Any]:
        results_dir = settings.eval_results_dir
        summary_file = results_dir / "summary.json"
        if summary_file.exists():
            return json.loads(summary_file.read_text(encoding="utf-8"))
        # Fallback to repo eval/results/summary.json if generated via `make eval`
        repo_summary = Path("eval/results/summary.json")
        if repo_summary.exists():
            return json.loads(repo_summary.read_text(encoding="utf-8"))
        raise HTTPException(status_code=404, detail="No evaluation results found yet. Run `make eval` first.")

    @app.post("/evaluate")
    async def run_evaluate(req: EvaluateRequest) -> dict[str, Any]:
        summary_file = settings.eval_results_dir / "summary.json"
        if summary_file.exists() and not req.re_tune:
            return {"report": json.loads(summary_file.read_text(encoding="utf-8"))}
        repo_summary = Path("eval/results/summary.json")
        if repo_summary.exists() and not req.re_tune:
            return {"report": json.loads(repo_summary.read_text(encoding="utf-8"))}
        raise HTTPException(
            status_code=404,
            detail="Run `make eval` (or `python3 -m backend.eval.run_all`) to generate reproducible CUAD evaluation tables before loading them in the Evaluate view.",
        )

    @app.post("/query/{contract_id}/stream")
    async def stream_query(contract_id: str, req: QueryRequest) -> StreamingResponse:
        _safe_path(cdir, contract_id)
        rec = contracts.get(contract_id)
        if not rec:
            raise HTTPException(status_code=404, detail="Contract not found.")

        mode: RunMode = state_holder["run_mode"]
        if req.provider and req.provider != "ollama" and mode == "offline":
            raise HTTPException(
                status_code=403,
                detail=f"Provider '{req.provider}' is blocked while RUN_MODE=offline.",
            )
        if mode == "external" and req.provider in ("openrouter", "gemini") and not (req.external_confirmed or state_holder["external_confirmed"]):
            raise HTTPException(
                status_code=400,
                detail="Confirm the external data notice before running a query with an external API provider.",
            )

        cfg = req.gate_config or GateConfig(
            w1=settings.gate_w1,
            w2=settings.gate_w2,
            w3=settings.gate_w3,
            tau=settings.gate_tau,
            delta=settings.gate_delta,
            use_reranker=settings.use_reranker,
        )

        async def event_stream() -> AsyncIterator[str]:
            t_start = time.perf_counter()
            debate_id = f"dbt-{uuid.uuid4().hex[:10]}"
            job_id = f"job-{uuid.uuid4().hex[:8]}"
            q_entry = {
                "job_id": job_id,
                "contract_id": contract_id,
                "query": req.query,
                "status": "pending",
                "position": 0,
                "created_at": datetime.now(timezone.utc).isoformat(),
            }
            queue_items.append(q_entry)
            yield _sse_frame("queue_status", q_entry)

            async with queue_lock:
                q_entry["status"] = "processing"
                yield _sse_frame("stage_status", {"stage": "retrieve", "state": "running", "message": "Running hybrid retrieval and cross-encoder reranking..."})
                try:
                    retrieval = store.search(contract_id, req.query, mode="clause", top_k=req.top_k, use_reranker=cfg.use_reranker)
                except (EmbedderUnavailableError, RerankerUnavailableError) as exc:
                    q_entry["status"] = "error"
                    yield _sse_frame("stage_status", {"stage": "retrieve", "state": "error", "message": str(exc)})
                    yield _sse_frame("error", {"code": "RETRIEVAL_MODEL_UNAVAILABLE", "message": str(exc)})
                    return
                except Exception as exc:
                    q_entry["status"] = "error"
                    yield _sse_frame("stage_status", {"stage": "retrieve", "state": "error", "message": str(exc)})
                    yield _sse_frame("error", {"code": "RETRIEVAL_ERROR", "message": str(exc)})
                    return

                yield _sse_frame("retrieval_result", retrieval.model_dump())
                yield _sse_frame(
                    "stage_status",
                    {
                        "stage": "retrieve",
                        "state": "completed",
                        "message": f"Retrieved {len(retrieval.hits)} clause(s), agreement a={retrieval.agreement:.2f}",
                        "latency_ms": int(retrieval.latency_ms),
                    },
                )

                yield _sse_frame("stage_status", {"stage": "gate", "state": "running", "message": "Evaluating confidence gate..."})
                gate = evaluate_confidence_gate(retrieval, cfg)
                _append_jsonl(
                    glog,
                    {
                        "timestamp": datetime.now(timezone.utc).isoformat(),
                        "job_id": job_id,
                        "contract_id": contract_id,
                        "contract_title": rec.title,
                        "query": req.query,
                        "s1": gate.s1,
                        "s2": gate.s2,
                        "a": gate.agreement,
                        "k": gate.confidence_score,
                        "tau": cfg.tau,
                        "delta": cfg.delta,
                        "margin": gate.margin,
                        "passed": gate.passed,
                        "reason_code": gate.reason_code,
                        "reason": gate.reason,
                        "top_candidate_ids": [h.id for h in retrieval.hits[:3]],
                    },
                )
                yield _sse_frame("gate_decision", gate.model_dump())
                yield _sse_frame(
                    "stage_status",
                    {
                        "stage": "gate",
                        "state": "completed" if gate.passed else "refused",
                        "message": (
                            f"k={gate.confidence_score:.3f} (τ={cfg.tau:.2f}) · "
                            f"s1={gate.s1:.3f} s2={gate.s2:.3f} Δ={gate.margin:.3f} (δ={cfg.delta:.2f}) "
                            f"a={gate.agreement:.2f} — {gate.reason}"
                        ),
                    },
                )

                if not gate.passed:
                    q_entry["status"] = "refused"
                    fa_summary = _build_final_answer_dict(gate_passed=False, verdicts=[], verifier_checks=[], clauses=rec.clauses)
                    refused_record = {
                        "id": debate_id,
                        "contract_id": contract_id,
                        "contract_title": rec.title,
                        "query": req.query,
                        "created_at": datetime.now(timezone.utc).isoformat(),
                        "elapsed_ms": int((time.perf_counter() - t_start) * 1000),
                        "status": "refused",
                        "run_mode": mode,
                        "provider": "ollama" if mode == "offline" else (req.provider or state_holder["provider_id"]),
                        "model": settings.ollama_model if mode == "offline" else "",
                        "gate": gate.model_dump(),
                        "retrieval": retrieval.model_dump(),
                        "timeline": [],
                        "final_answer": fa_summary,
                        "verifier_checks": [],
                        "round_summaries": [],
                    }
                    _save_debate(contract_id, refused_record)
                    yield _sse_frame("debate_saved", {"debate_id": debate_id})
                    yield _sse_frame("stage_status", {"stage": "agents", "state": "pending", "message": "Skipped — Gate refused query."})
                    yield _sse_frame("stage_status", {"stage": "verify", "state": "pending", "message": "Skipped — Gate refused query."})
                    yield _sse_frame(
                        "final_answer",
                        {
                            "status": "refused",
                            "debate_id": debate_id,
                            "run_mode": mode,
                            "gate": gate.model_dump(),
                            "retrieval": retrieval.model_dump(),
                            "verdicts": [],
                            "round_summaries": [],
                            "verifier_checks": [],
                            "final_answer": fa_summary,
                            "total_latency_ms": int((time.perf_counter() - t_start) * 1000),
                        },
                    )
                    return

                # Resolve LLM provider respecting RUN_MODE isolation
                try:
                    llm, active_pid, agent_models = _resolve_active_llm(req.provider)
                except ExternalProviderBlockedError as exc:
                    q_entry["status"] = "error"
                    yield _sse_frame("stage_status", {"stage": "agents", "state": "error", "message": str(exc)})
                    yield _sse_frame("error", {"code": "EXTERNAL_PROVIDER_BLOCKED", "message": str(exc)})
                    return

                yield _sse_frame(
                    "stage_status",
                    {
                        "stage": "agents",
                        "state": "running",
                        "message": f"Running 3-agent debate on {mode}/{active_pid} ({agent_models.get('drafter', '')})...",
                    },
                )

                event_queue: asyncio.Queue[Optional[tuple[str, dict[str, Any]]]] = asyncio.Queue()
                timeline_turns: list[dict[str, Any]] = []

                def emit_live(etype: str, payload: dict[str, Any]) -> None:
                    if etype == "agent_turn":
                        timeline_turns.append(payload)
                    event_queue.put_nowait((etype, payload))

                pipeline_task = asyncio.create_task(
                    run_debate_pipeline(
                        contract_id=contract_id,
                        query=req.query,
                        clauses=rec.clauses,
                        hits=retrieval.hits,
                        client=llm,
                        emitter=emit_live,
                        verifier_log_path=vlog,
                        verifier_threshold=settings.verifier_threshold,
                        agent_models=agent_models,
                    )
                )

                def _on_done(_t: asyncio.Task) -> None:
                    event_queue.put_nowait(None)

                pipeline_task.add_done_callback(_on_done)

                while True:
                    item = await event_queue.get()
                    if item is None:
                        break
                    etype, payload = item
                    yield _sse_frame(etype, payload)

                try:
                    state = await pipeline_task
                except NetworkGuardError as exc:
                    q_entry["status"] = "error"
                    yield _sse_frame("stage_status", {"stage": "agents", "state": "error", "message": str(exc)})
                    yield _sse_frame("error", {"code": "NETWORK_GUARD_BLOCKED", "message": str(exc)})
                    return
                except ProviderUnavailableError as exc:
                    q_entry["status"] = "error"
                    yield _sse_frame("stage_status", {"stage": "agents", "state": "error", "message": str(exc)})
                    yield _sse_frame("error", {"code": "PROVIDER_UNAVAILABLE", "message": str(exc)})
                    return
                except ProviderModelMissingError as exc:
                    q_entry["status"] = "error"
                    yield _sse_frame("stage_status", {"stage": "agents", "state": "error", "message": str(exc)})
                    yield _sse_frame("error", {"code": "MODEL_MISSING", "message": str(exc)})
                    return
                except ProviderTimeoutError as exc:
                    q_entry["status"] = "error"
                    yield _sse_frame("stage_status", {"stage": "agents", "state": "error", "message": str(exc)})
                    yield _sse_frame("error", {"code": "PROVIDER_TIMEOUT", "message": str(exc)})
                    return
                except ProviderError as exc:
                    q_entry["status"] = "error"
                    yield _sse_frame("stage_status", {"stage": "agents", "state": "error", "message": redact_text(str(exc))})
                    yield _sse_frame("error", {"code": "PROVIDER_ERROR", "message": redact_text(str(exc))})
                    return
                except Exception as exc:
                    q_entry["status"] = "error"
                    yield _sse_frame("stage_status", {"stage": "agents", "state": "error", "message": redact_text(str(exc))})
                    yield _sse_frame("error", {"code": "PIPELINE_ERROR", "message": redact_text(str(exc))})
                    return

                all_checks = [ch.model_dump() for ch in state.get("all_verifier_checks", [])]
                verdicts = [v.model_dump() for v in state.get("verdicts", [])]
                round_summaries = [s.model_dump() for s in state.get("round_summaries", [])]
                usage_summary = state.get("usage_summary") or {}
                passed_checks = sum(1 for ch in all_checks if ch.get("passed"))
                fuzzy_checks = sum(1 for ch in all_checks if ch.get("fuzzy_pass"))
                elapsed_ms = int((time.perf_counter() - t_start) * 1000)
                fa_summary = _build_final_answer_dict(
                    gate_passed=True,
                    verdicts=verdicts,
                    verifier_checks=all_checks,
                    clauses=rec.clauses,
                )
                saved = {
                    "id": debate_id,
                    "contract_id": contract_id,
                    "contract_title": rec.title,
                    "query": req.query,
                    "created_at": datetime.now(timezone.utc).isoformat(),
                    "elapsed_ms": elapsed_ms,
                    "status": "complete",
                    "run_mode": mode,
                    "provider": active_pid,
                    "model": " / ".join(dict.fromkeys(agent_models.values())),
                    "agent_models": agent_models,
                    "usage_summary": usage_summary,
                    "gate": gate.model_dump(),
                    "retrieval": retrieval.model_dump(),
                    "timeline": timeline_turns,
                    "final_answer": fa_summary,
                    "verifier_checks": all_checks,
                    "round_summaries": round_summaries,
                }
                _save_debate(contract_id, saved)
                q_entry["status"] = "complete"
                yield _sse_frame("debate_saved", {"debate_id": debate_id})
                yield _sse_frame("stage_status", {"stage": "agents", "state": "completed", "message": f"Debate complete on {mode}/{active_pid}."})
                yield _sse_frame(
                    "stage_status",
                    {
                        "stage": "verify",
                        "state": "completed" if passed_checks > 0 or not all_checks else "refused",
                        "message": f"{passed_checks}/{len(all_checks)} quote checks passed" + (f" ({fuzzy_checks} fuzzy_pass)." if fuzzy_checks else "."),
                    },
                )
                yield _sse_frame(
                    "final_answer",
                    {
                        "status": "complete",
                        "debate_id": debate_id,
                        "run_mode": mode,
                        "provider": active_pid,
                        "agent_models": agent_models,
                        "usage_summary": usage_summary,
                        "gate": gate.model_dump(),
                        "retrieval": retrieval.model_dump(),
                        "drafter_claims": [c.model_dump() for c in state.get("drafter_claims", [])],
                        "objections": [o.model_dump() for o in state.get("objections", [])],
                        "rebuttals": [r.model_dump() for r in state.get("rebuttals", [])],
                        "verdicts": verdicts,
                        "round_summaries": round_summaries,
                        "verifier_checks": all_checks,
                        "final_answer": fa_summary,
                        "total_latency_ms": elapsed_ms,
                    },
                )

        return StreamingResponse(
            event_stream(),
            media_type="text/event-stream",
            headers={
                "Cache-Control": "no-cache, no-transform",
                "Connection": "keep-alive",
                "X-Accel-Buffering": "no",
            },
        )

    return app


app = create_app()
