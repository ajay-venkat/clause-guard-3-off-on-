# ClauseGuard — Offline Local & External API Guide

ClauseGuard runs **Offline Local** by default: your contract text never leaves your machine. Optional **External API** mode (OpenRouter or Gemini) is strictly gated behind an explicit toggle and confirmation modal and uses the exact same parsing, segmentation, retrieval, Gate, 3-agent / 4-round debate, and verification code path.

## 5-Minute Offline Quickstart (Docker Compose + Ollama)

1. **Detect hardware, pull the right Ollama model, and cache HuggingFace weights (embedder + reranker + NLI):**
   ```bash
   chmod +x scripts/setup_offline.sh
   ./scripts/setup_offline.sh
   ```
   To force a specific model instead of auto-detection:
   ```bash
   OLLAMA_MODEL=qwen2.5:3b ./scripts/setup_offline.sh
   ```
2. **Start the full offline stack:**
   ```bash
   docker compose up -d
   ```
   - UI (static host + `/api/*` streaming proxy): `http://localhost:3000`
   - Canonical FastAPI backend: `http://localhost:8000`
   - Ollama container (reachable internally at `http://ollama:11434`)
3. **Verify offline readiness:**
   ```bash
   curl http://localhost:8000/health
   ```
   Confirm all readiness flags before reviewing sensitive contracts:
   - `run_mode`: `"offline"`
   - `ollama_reachable`: `true`
   - `model_pulled`: `true`
   - `embedder_cached`: `true`
   - `reranker_cached`: `true`
   - `nli_cached`: `true`
   - `network_guard_active`: `true`
   - `network_guard_blocked_count`: `0`
   - `fully_offline_ready`: `true`

## Hardware Requirements per Model

`scripts/setup_offline.sh` picks a default based on available RAM/VRAM:

| Model | Role | Approx. RAM / VRAM | Notes |
| --- | --- | --- | --- |
| `qwen2.5:7b-instruct` | Default offline model | ~8 GB VRAM or 16 GB RAM | Best structured JSON & citation quality; `OLLAMA_NUM_CTX=8192` |
| `llama3.1:8b` | Fallback #1 | ~8 GB VRAM or 16 GB RAM | Strong alternative if preferred over Qwen |
| `qwen2.5:3b` | Fallback #2 (low-RAM) | ~4 GB VRAM or 8 GB RAM | Automatically uses compact prompt + `num_ctx=4096` |

## Switching Run Modes (`RUN_MODE=offline|external`)

- **From the UI:** Click the persistent header badge (**`OFFLINE LOCAL`** green / **`EXTERNAL API`** amber). Switching to External API opens a first-time-per-session confirmation modal warning that contract text will be sent to a third party. Switching back to Offline Local takes one click.
- **From `.env` / environment variables:**
  - `RUN_MODE=offline` (default): Forces `ollama`, sets `HF_HUB_OFFLINE=1` and `TRANSFORMERS_OFFLINE=1`, activates the socket + `httpx` network guard, and prevents external provider modules from being imported.
  - `RUN_MODE=external`: Enables OpenRouter or Gemini (requires your API key in `.env`). Startup checks reject API-key-shaped strings in `DRAFTER_MODEL`, `ADVERSARY_MODEL`, or `MEDIATOR_MODEL`, and keys are redacted across logs, `/health`, and saved JSON.

## Local Development Without Docker

```bash
# Terminal 1 — Ollama
ollama serve
ollama pull qwen2.5:7b-instruct

# Terminal 2 — Canonical FastAPI backend
cd backend
python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
uvicorn app.main:app --host 127.0.0.1 --port 8000

# Terminal 3 — Vite/Express host + /api proxy
npm install
npm run dev
```

## Running Tests & Evaluation Suite

```bash
# Python backend test suite (includes offline zero-non-localhost check)
make test

# Frontend UI unit tests
make test-ui

# Download CUAD dataset and run reproducible evaluation (fixed seed 42)
make eval-download
make eval          # runs retrieval + Gate (dev/test guarded) + ablations
make eval-offline  # offline-only ablation table
make eval-external # external-only ablation table (strictly separate)
```

Evaluation outputs (CSVs, plots, `summary.json`, and `RESULTS.md`) are written under `eval/results/`.

## Troubleshooting

- **Header shows `FastAPI backend is unreachable on /api`:** Start Docker Compose (`docker compose up -d`) or local `uvicorn app.main:app --port 8000`. Note that cloud preview environments cannot reach your local port `8000` or Ollama instance.
- **`ollama_reachable: false`:** Run `ollama serve` (or inspect `docker compose logs ollama`).
- **`model_pulled: false`:** Run `ollama pull <model>` matching `OLLAMA_MODEL`.
- **`embedder_cached` / `reranker_cached` / `nli_cached: false`:** Re-run `./scripts/setup_offline.sh` once while online to populate the Docker `hf_cache` volume.
- **`network_guard_blocked_count > 0`:** An outbound request was blocked in offline mode; check backend logs for the redacted host attempt.
- **API key rejection at startup:** Ensure `DRAFTER_MODEL`, `ADVERSARY_MODEL`, and `MEDIATOR_MODEL` hold model slugs (e.g., `nvidia/nemotron-3.5-lightning`, `google/gemma-4-31b-it`, `openai/gpt-oss-120b`), never API keys.
