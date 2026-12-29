from __future__ import annotations

import abc
import logging
import math
import os
import re
import time
from pathlib import Path
from typing import Literal, Optional

from rank_bm25 import BM25Okapi

from app.config import settings
from app.models import ChunkNode, ClauseNode, RetrievalBundle, RetrievalHit

logger = logging.getLogger("clauseguard.retrieval")
TOKEN_RE = re.compile(r"[a-z0-9]+")


def _hf_model_cached_locally(model_name: str) -> bool:
    """Return True if a HuggingFace model snapshot exists in local cache (zero network calls)."""
    if not model_name:
        return False
    direct = Path(model_name)
    if direct.exists() and any(direct.iterdir()):
        return True
    hub_dir = Path(os.environ.get("HF_HUB_CACHE") or (Path(os.environ.get("HF_HOME") or Path.home() / ".cache" / "huggingface") / "hub"))
    repo_dir = hub_dir / f"models--{model_name.replace('/', '--')}" / "snapshots"
    if not repo_dir.exists():
        return False
    return any(p.is_dir() and any(p.iterdir()) for p in repo_dir.iterdir())


def check_offline_hf_models() -> dict[str, bool]:
    """Check whether dense embedding, cross-encoder reranker, and NLI weights exist in local cache."""
    return {
        "embedder_cached": _hf_model_cached_locally(settings.embedding_model_name),
        "reranker_cached": _hf_model_cached_locally(settings.reranker_model_name),
        "nli_cached": _hf_model_cached_locally(settings.nli_model_name),
    }


def _tokenize(text: str) -> list[str]:
    return [t for t in TOKEN_RE.findall(text.lower()) if len(t) > 1]


def _jaccard(a: list[str], b: list[str]) -> float:
    sa, sb = set(a), set(b)
    if not sa and not sb:
        return 0.0
    union = sa | sb
    return len(sa & sb) / len(union) if union else 0.0


def _collection_name(contract_id: str, mode: Literal["clause", "chunk"]) -> str:
    safe = re.sub(r"[^a-zA-Z0-9_-]", "_", contract_id)[:40]
    return f"contract_{safe}_{mode}"


class BaseContractVectorStore(abc.ABC):
    """Abstract contract-isolated vector + BM25 store."""

    @abc.abstractmethod
    def index_contract(self, contract_id: str, clauses: list[ClauseNode], chunks: list[ChunkNode]) -> None:
        raise NotImplementedError

    @abc.abstractmethod
    def delete_contract(self, contract_id: str) -> None:
        raise NotImplementedError

    @abc.abstractmethod
    def search(
        self,
        contract_id: str,
        query: str,
        mode: Literal["clause", "chunk"] = "clause",
        top_k: int = 5,
        use_reranker: bool = False,
    ) -> RetrievalBundle:
        raise NotImplementedError


class EmbedderUnavailableError(RuntimeError):
    """Raised when offline sentence-transformers embedding weights are missing."""


class RerankerUnavailableError(RuntimeError):
    """Raised when offline cross-encoder reranker weights are missing or failed to load."""


class _LocalLexicalEmbedder:
    """Deterministic local fallback embedder strictly for opt-in unit tests."""

    def encode(self, texts: list[str], normalize_embeddings: bool = True) -> list[list[float]]:
        dims = 128
        vectors: list[list[float]] = []
        for text in texts:
            vec = [0.0] * dims
            for tok in _tokenize(text):
                idx = hash(tok) % dims
                vec[idx] += 1.0
            norm = math.sqrt(sum(v * v for v in vec)) or 1.0
            vectors.append([v / norm for v in vec] if normalize_embeddings else vec)
        return vectors


class ChromaDBStore(BaseContractVectorStore):
    """Offline ChromaDB (one collection per contract) + BM25 hybrid retriever with RRF (k=60)."""

    def __init__(
        self,
        chroma_dir: Optional[str] = None,
        use_in_memory: bool = False,
        embedder: object = None,
        allow_fallback_for_tests: bool = False,
    ):
        import chromadb

        if use_in_memory:
            self._client = chromadb.EphemeralClient()
        else:
            self._client = chromadb.PersistentClient(path=chroma_dir or str(settings.chroma_dir))

        self._embedder = embedder
        self._allow_fallback_for_tests = allow_fallback_for_tests
        self._reranker = None
        self._bm25: dict[tuple[str, str], tuple[BM25Okapi, list[dict]]] = {}

    def _get_embedder(self):
        if self._embedder is not None:
            return self._embedder
        try:
            from sentence_transformers import SentenceTransformer

            self._embedder = SentenceTransformer(
                settings.embedding_model_name,
                local_files_only=True,
            )
        except Exception as exc:
            if not self._allow_fallback_for_tests:
                raise EmbedderUnavailableError(
                    f"Embedding model '{settings.embedding_model_name}' is not available offline. "
                    f"Download weights during setup before starting the server. ({exc})"
                ) from exc
            self._embedder = _LocalLexicalEmbedder()
        return self._embedder

    def _get_reranker(self):
        if self._reranker is not None:
            return self._reranker
        try:
            from sentence_transformers import CrossEncoder

            self._reranker = CrossEncoder(
                settings.reranker_model_name,
                local_files_only=True,
            )
        except Exception as exc:
            if not self._allow_fallback_for_tests:
                raise RerankerUnavailableError(
                    f"Cross-encoder reranker '{settings.reranker_model_name}' is not available offline. "
                    f"Download weights during setup before running queries. ({exc})"
                ) from exc
            self._reranker = False
        return self._reranker

    def index_contract(self, contract_id: str, clauses: list[ClauseNode], chunks: list[ChunkNode]) -> None:
        self.delete_contract(contract_id)
        embedder = self._get_embedder()

        for mode, items in (
            (
                "clause",
                [
                    {
                        "id": c.clause_id,
                        "text": c.text,
                        "heading": c.heading,
                        "section_path": c.section_path,
                        "page_start": c.page_range[0],
                        "page_end": c.page_range[1],
                        "char_start": c.char_span[0],
                        "char_end": c.char_span[1],
                    }
                    for c in clauses
                ],
            ),
            (
                "chunk",
                [
                    {
                        "id": ch.chunk_id,
                        "text": ch.text,
                        "heading": ch.heading,
                        "section_path": ch.heading,
                        "page_start": ch.page_range[0],
                        "page_end": ch.page_range[1],
                        "char_start": ch.char_span[0],
                        "char_end": ch.char_span[1],
                    }
                    for ch in chunks
                ],
            ),
        ):
            if not items:
                continue
            cname = _collection_name(contract_id, mode)
            col = self._client.get_or_create_collection(name=cname, metadata={"hnsw:space": "cosine"})
            texts = [f"{it['heading']}\n{it['text']}" for it in items]
            embeddings = embedder.encode(texts, normalize_embeddings=True)
            if hasattr(embeddings, "tolist"):
                embeddings = embeddings.tolist()
            col.add(
                ids=[it["id"] for it in items],
                documents=[it["text"] for it in items],
                embeddings=embeddings,
                metadatas=[
                    {
                        "heading": it["heading"],
                        "section_path": it["section_path"],
                        "page_start": it["page_start"],
                        "page_end": it["page_end"],
                        "char_start": it["char_start"],
                        "char_end": it["char_end"],
                    }
                    for it in items
                ],
            )
            corpus = [_tokenize(t) for t in texts]
            self._bm25[(contract_id, mode)] = (BM25Okapi(corpus), items)

    def delete_contract(self, contract_id: str) -> None:
        for mode in ("clause", "chunk"):
            self._bm25.pop((contract_id, mode), None)
            cname = _collection_name(contract_id, mode)
            try:
                self._client.delete_collection(name=cname)
            except Exception:
                pass

    def search(
        self,
        contract_id: str,
        query: str,
        mode: Literal["clause", "chunk"] = "clause",
        top_k: int = 5,
        use_reranker: bool = False,
    ) -> RetrievalBundle:
        t0 = time.perf_counter()
        bm25_entry = self._bm25.get((contract_id, mode))
        if bm25_entry is None:
            return RetrievalBundle(
                mode=mode,
                hits=[],
                agreement=0.0,
                used_reranker=False,
                latency_ms=round((time.perf_counter() - t0) * 1000, 2),
            )

        bm25_model, items = bm25_entry
        item_by_id = {it["id"]: it for it in items}
        q_tokens = _tokenize(query)

        # BM25 ranking
        bm25_raw = bm25_model.get_scores(q_tokens) if q_tokens else [0.0] * len(items)
        bm25_order = sorted(range(len(items)), key=lambda i: bm25_raw[i], reverse=True)
        bm25_rank: dict[str, int] = {}
        bm25_score: dict[str, float] = {}
        top_bm25_ids: list[str] = []
        max_bm25 = max((float(x) for x in bm25_raw), default=0.0) or 1.0
        for rank_idx, item_idx in enumerate(bm25_order[: max(top_k * 2, 10)], start=1):
            sc = float(bm25_raw[item_idx])
            if sc <= 0.0:
                continue
            iid = items[item_idx]["id"]
            bm25_rank[iid] = rank_idx
            bm25_score[iid] = sc / max_bm25
            if len(top_bm25_ids) < top_k:
                top_bm25_ids.append(iid)

        # Dense ChromaDB ranking
        dense_rank: dict[str, int] = {}
        dense_score: dict[str, float] = {}
        top_dense_ids: list[str] = []
        try:
            col = self._client.get_collection(name=_collection_name(contract_id, mode))
            embedder = self._get_embedder()
            q_emb = embedder.encode([query], normalize_embeddings=True)
            if hasattr(q_emb, "tolist"):
                q_emb = q_emb.tolist()
            n_results = min(len(items), max(top_k * 2, 10))
            dense_res = col.query(query_embeddings=q_emb, n_results=n_results, include=["distances"])
            ids_row = dense_res.get("ids", [[]])[0]
            dist_row = dense_res.get("distances", [[]])[0]
            for rank_idx, (iid, dist) in enumerate(zip(ids_row, dist_row), start=1):
                sim = max(0.0, min(1.0, 1.0 - float(dist)))
                dense_rank[iid] = rank_idx
                dense_score[iid] = sim
                if len(top_dense_ids) < top_k:
                    top_dense_ids.append(iid)
        except EmbedderUnavailableError:
            raise
        except Exception as exc:
            logger.warning("Dense ChromaDB query failed for %s (%s): %s", contract_id, mode, exc)
            if not self._allow_fallback_for_tests:
                raise RuntimeError(f"Dense ChromaDB retrieval failed: {exc}") from exc

        # RRF fusion (k=60)
        k_rrf = settings.rrf_k
        candidate_ids = set(bm25_rank.keys()) | set(dense_rank.keys())
        scored: list[RetrievalHit] = []
        for iid in candidate_ids:
            it = item_by_id.get(iid)
            if not it:
                continue
            dr = dense_rank.get(iid)
            br = bm25_rank.get(iid)
            rrf = (1.0 / (k_rrf + dr) if dr else 0.0) + (1.0 / (k_rrf + br) if br else 0.0)
            ds = dense_score.get(iid, 0.0)
            bs = bm25_score.get(iid, 0.0)
            # Composite score combines normalized RRF with lexical/dense strength for calibrated gating
            max_rrf = 2.0 / (k_rrf + 1)
            norm_rrf = rrf / max_rrf if max_rrf else 0.0
            final = 0.55 * norm_rrf + 0.25 * ds + 0.20 * bs
            scored.append(
                RetrievalHit(
                    id=iid,
                    heading=it["heading"],
                    section_path=it["section_path"],
                    text=it["text"],
                    page_range=(it["page_start"], it["page_end"]),
                    char_span=(it["char_start"], it["char_end"]),
                    dense_score=round(ds, 4),
                    bm25_score=round(bs, 4),
                    rrf_score=round(rrf, 5),
                    final_score=round(final, 4),
                    dense_rank=dr,
                    bm25_rank=br,
                )
            )

        scored.sort(key=lambda h: h.final_score, reverse=True)
        hits = scored[:top_k]

        used_reranker = False
        if hits:
            reranker = self._get_reranker()
            if reranker:
                pairs = [(query, h.text[:1200]) for h in hits]
                raw_scores = reranker.predict(pairs)
                for h, rs in zip(hits, raw_scores):
                    sig = 1.0 / (1.0 + math.exp(-float(rs)))
                    h.rerank_score = round(sig, 4)
                    h.final_score = round(sig, 4)
            elif not self._allow_fallback_for_tests:
                raise RerankerUnavailableError(
                    f"Cross-encoder reranker '{settings.reranker_model_name}' is unavailable."
                )
            else:
                # Calibrated logit-sigmoid fallback ONLY when allow_fallback_for_tests=True
                q_toks = _tokenize(query)
                for h in hits:
                    t_lower = h.text.lower()
                    cov = sum(1 for t in q_toks if t in t_lower) / max(1, len(q_toks))
                    raw = 0.55 * h.final_score + 0.45 * cov
                    logit = (raw - 0.34) * 9.0
                    sig = 1.0 / (1.0 + math.exp(-logit))
                    h.rerank_score = round(sig, 4)
                    h.final_score = round(sig, 4)
            hits.sort(key=lambda h: h.final_score, reverse=True)
            used_reranker = True

        agreement = _jaccard(top_dense_ids, top_bm25_ids)
        return RetrievalBundle(
            mode=mode,
            hits=hits,
            agreement=round(agreement, 4),
            used_reranker=used_reranker,
            latency_ms=round((time.perf_counter() - t0) * 1000, 2),
            top_dense_ids=top_dense_ids,
            top_bm25_ids=top_bm25_ids,
        )
