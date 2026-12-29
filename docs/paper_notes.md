# ClauseGuard Paper & Reproducibility Notes

## Pipeline Configuration
- **Canonical Backend:** Python 3.11 + FastAPI + LangGraph (`backend/app/main.py`)
- **Segmentation:**
  - Hierarchical clause-level splitter (`max_clause_tokens = 450`, sentence-boundary split on overflow)
  - Baseline fixed-token chunker (`chunk_tokens = 480`, `chunk_overlap_tokens = 64`, hard ceiling `512` tokens)
- **Retrieval:**
  - Dense: ChromaDB (one isolated collection per contract) with `BAAI/bge-small-en-v1.5`
  - Sparse: `BM25Okapi`
  - Fusion: Reciprocal Rank Fusion (`rrf_k = 60`), `top_k = 5`
  - Reranker: `cross-encoder/ms-marco-MiniLM-L-6-v2` (sigmoid-normalized `s1`, `s2`; mandatory for Gate)
- **Confidence Gate:**
  - Formula: `k = w1 * s1 + w2 * (s1 - s2) + w3 * a` where `a` is top-k dense/BM25 Jaccard agreement
  - Default parameters (overridden by dev-only grid search in `backend/eval/gate_eval.py`): `w1=0.60, w2=0.25, w3=0.15, tau=0.42, delta=0.05`
  - False-refusal constraint during tuning: `<= 0.15`
  - Refused queries never invoke any LLM agent.
- **Three-Agent Debate (4 Rounds, Conditional Rebuttal):**
  - Round 1: Drafter (`temp = 0.2`)
  - Round 2: Adversarial Counsel (`temp = 0.5`)
  - Round 3: Drafter Rebuttal (`temp = 0.2`, runs only when contested claims exist)
  - Round 4: Mediator Judge (`temp = 0.1`)
- **Non-LLM Quote Verifier + Separate NLI Groundedness:**
  - Exact normalized match (case, whitespace, curly/straight quotes, dashes, line-break hyphenation)
  - Fuzzy fallback via `rapidfuzz.fuzz.partial_ratio_alignment >= 0.90`, flagged `fuzzy_pass=True`
  - Critical-token guard rejects fuzzy passes altering negations, modals (`shall`/`may`/`must`/`shall not`), numbers, currencies, dates, or durations
  - Separate local NLI entailment check: `cross-encoder/nli-deberta-v3-base` (`entailed` / `neutral` / `contradicted` / `unavailable`), reported independently and never silently overriding quote verification.

## Model Versions
- **Offline Local default:** `qwen2.5:7b-instruct` (fallbacks: `llama3.1:8b`, `qwen2.5:3b` for `<= 12 GB` RAM; `<= 4B` models automatically use compact prompt + `num_ctx=4096`)
- **External API (opt-in only, separate tables):**
  - Drafter: `nvidia/nemotron-3.5-lightning`
  - Adversarial Counsel: `google/gemma-4-31b-it`
  - Mediator: `openai/gpt-oss-120b`
  - Alternative external provider: Gemini (`gemini-2.5-flash`)

## Evaluation Protocol
- Fixed seed: `42`
- Contract-stratified 50/50 dev/test split (`backend/eval/split_guard.py`)
- Hard read-only guard (`TestSplitAccessError`) prevents tuning from touching the held-out test split
- Bootstrap 95% confidence intervals (`n_resamples = 1000`)
- Offline-local and external-API ablation results are always written to **separate tables** and never averaged or mixed.

## Known Limitations
1. **Single primary dataset:** Evaluation scripts target CUAD v1 (commercial contracts); generalization to employment, residential leases, or non-US statutory filings is not measured here.
2. **Small local models:** Compact offline models (`3B`–`8B`) produce more JSON-retry and quote-paraphrase failures than frontier external models; the verifier catches these safely at the cost of higher refusal/withdrawal rates.
3. **Scanned PDFs unsupported:** Text-layer-free / image-only PDFs are explicitly rejected with HTTP 422 (OCR is out of scope for offline local mode).
4. **English only:** Regex clause headings, critical-token lexicons, BGE-small, MS-MARCO MiniLM, and DeBERTa-v3 NLI are English-only.
5. **No legal advice:** ClauseGuard assists human review and surfaces disagreements; it does not replace licensed counsel.
