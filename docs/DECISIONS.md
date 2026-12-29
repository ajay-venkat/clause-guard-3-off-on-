# Architecture & Hardening Decisions — ClauseGuard

This document records the concrete engineering decisions made while hardening ClauseGuard into a single canonical backend with selectable **Offline Local (default)** and **External API (optional)** modes.

## 1. Single Canonical Backend (Python FastAPI)
- **Decision:** Python FastAPI (`backend/app/main.py`) is the single source of truth for parsing, clause segmentation, hybrid indexing (ChromaDB + BM25 + MiniLM cross-encoder reranker), the Confidence Gate, the 3-agent / 4-round LangGraph debate pipeline, the strengthened verifier + local NLI groundedness checker, persistence, and evaluation.
- **Thin Node host/proxy (`server.ts`):** Retained solely to serve the built Vite static bundle on port `3000` (keeping the container/preview entrypoint working) and reverse-proxy `/api/*` — including streaming SSE responses — to `FASTAPI_URL` (`http://127.0.0.1:8000`). When FastAPI is unreachable, the proxy returns an honest HTTP `503` JSON message instead of falling back to duplicate logic or mock data.
- **Duplicated TS core removed:** `verifier.ts`, `retriever.ts`, `confidenceGate.ts`, `segmenter.ts`, `evaluation.ts`, `debate.ts`, `sampleContracts.ts`, and `core.test.ts` were removed after moving `DEFAULT_GATE_CONFIG` into `src/core/types.ts`. Only UI/presentation helpers (`types.ts`, `debateRoom.ts`, `debateAnswer.ts`, `pipelineScene.ts`) and their unit tests remain in `src/core/`.

## 2. Typed `snake_case <-> camelCase` API Adapter
- **Decision:** Added `src/api/adapters.ts` rather than rewriting every Pydantic model in FastAPI with `alias_generator`.
- **Rationale:** Python internals, saved JSON records, evaluation CSVs, and `pytest` suites stay idiomatic `snake_case`, while React components and existing TypeScript types keep idiomatic `camelCase` with zero churn to the UI layer or SSE event consumers.

## 3. Strict Offline / External Isolation (`RUN_MODE`)
- **Default:** `RUN_MODE=offline` in `backend/app/config.py`, `docker-compose.yml`, and `.env.example`.
- **Lazy provider isolation:** `OpenRouterProvider` and `GeminiProvider` live in `backend/app/agents/external_providers.py` and are **never imported or instantiated** in `offline` mode. `create_provider()` enforces `_assert_external_allowed()` and only lazily imports `external_providers` when `RUN_MODE=external`.
- **Network guard:** In `offline` mode, `backend/app/security/network_guard.py` monkeypatches `socket.socket.connect` and `socket.create_connection` and wraps `httpx` transports with an allowlist restricted to `localhost`, `127.0.0.1`, `::1`, `ollama`, `chroma`, `clauseguard-ollama`, `testserver`, and the host parsed from `OLLAMA_BASE_URL`. Any blocked outbound attempt raises `NetworkGuardError`, increments the blocked counter exposed on `/health`, and logs the attempt.
- **UI confirmation & badge:** The header displays a persistent `OFFLINE LOCAL` (green) or `EXTERNAL API` (amber) badge. Switching from Offline Local to External API requires an explicit first-time-per-session confirmation modal warning that contract text leaves the machine. Switching back to Offline Local is one click.
- **Provenance & redaction:** Every saved debate records `run_mode`, `provider`, `agent_models`, and `usage_summary`. API keys are redacted across logs, `/health`, and saved JSON via `backend/app/security/redaction.py`, and startup validation rejects secret-shaped strings placed in `DRAFTER_MODEL`, `ADVERSARY_MODEL`, or `MEDIATOR_MODEL`.

## 4. Offline Ollama Model Quality
- **Default model:** `qwen2.5:7b-instruct` with fallbacks `llama3.1:8b` and `qwen2.5:3b` (for low-RAM machines). `scripts/setup_offline.sh` detects host RAM/VRAM and picks an appropriate model automatically when `OLLAMA_MODEL` is not explicitly overridden.
- **Native structured JSON:** `OllamaProvider` uses Ollama's native JSON-schema `format` parameter with `message` ordered **first** in each agent schema (`Claim`, `Objection`, `Rebuttal`, `MediatorVerdict`) so human-readable reasoning streams cleanly before citations.
- **Per-agent temperatures:** Drafter `0.2`, Adversarial Counsel `0.5`, Mediator `0.1`.
- **Small-model adaptation:** Models detected as `<= 4B` parameters (including decimal tags such as `phi3:3.8b`) automatically use `num_ctx=4096` and a compact prompt variant with one inline example; larger models default to `OLLAMA_NUM_CTX` (`8192`).
- **Pre-cached HuggingFace weights:** Docker `hf_cache` caches the embedder (`bge-small`), cross-encoder reranker (`MiniLM`), and local NLI model (`cross-encoder/nli-deberta-v3-base`), and `HF_HUB_OFFLINE=1` / `TRANSFORMERS_OFFLINE=1` are set in offline mode.

## 5. Strengthened Quote Verifier + Non-Overriding NLI Groundedness
- **Quote verification:** `backend/app/verification/verifier.py` normalizes case, whitespace, curly/straight quotes, dashes, and line-break hyphenation. Exact normalized match is primary; fuzzy match `>= 0.90` is fallback (via `rapidfuzz` with pure-stdlib `difflib` fallback when `rapidfuzz` is unavailable) and is flagged `fuzzy_pass=True`.
- **Critical-token consistency:** Rejects fuzzy matches that alter negations (`not`, `never`, `shall not`, etc.), modals (`shall`/`may`/`must`/`should`), numbers, currencies, dates, or durations.
- **Independent NLI check:** `backend/app/verification/nli.py` scores entailment/neutral/contradiction locally with `cross-encoder/nli-deberta-v3-base` (`local_files_only=True`). It is reported independently alongside the quote verifier badge in the UI and saved records and **never silently overrides** a quote verifier pass/fail result.

## 6. Reproducible Evaluation Suite (`backend/eval/` + `Makefile`)
- **Fixed seed:** `42` across bootstrap 95% confidence intervals and dev/test splitting.
- **Hard test-split guard:** `TestSplitAccessError` in `backend/eval/split_guard.py` prevents tuning or mutating parameters using the held-out 50% contract-stratified test split and records a SHA-256 fingerprint of the frozen Gate config.
- **Separate tables:** `backend/eval/ablation_eval.py` always emits **strictly separate** Markdown/CSV tables for offline vs. external runs so local and API results are never conflated.

## 7. Honest Verification Boundary
- Inside the cloud build container, only Python 3.11 stdlib, Node.js/`tsx`/`vite`, and Playwright CLI are installed (`docker`, `ollama`, `pip3`, `pytest`, `fastapi`, `chromadb`, `sentence-transformers`, `rapidfuzz`, `matplotlib` are absent). Pure-stdlib Python checks, `py_compile`, UI unit tests, `tsc --noEmit`, `vite build`, and live browser checks run here; full `pytest`, `docker compose up -d`, live Ollama inference, and CUAD `make eval` must be executed on a local machine.
