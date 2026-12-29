#!/usr/bin/env bash
set -euo pipefail

# One-time online setup script to pre-download all models required for fully offline operation.
# After this completes, Docker Compose runs with RUN_MODE=offline, HF_HUB_OFFLINE=1,
# TRANSFORMERS_OFFLINE=1, and the Python network guard blocking any non-local traffic.

detect_default_model() {
  # Detect system RAM (GB) and NVIDIA VRAM (GB) when available
  local ram_gb=8
  local vram_gb=0

  if command -v nvidia-smi >/dev/null 2>&1; then
    local vram_mb
    vram_mb="$(nvidia-smi --query-gpu=memory.total --format=csv,noheader,nounits 2>/dev/null | head -n1 | tr -d ' ')"
    if [[ "${vram_mb}" =~ ^[0-9]+$ ]]; then
      vram_gb=$(( vram_mb / 1024 ))
    fi
  fi

  if [[ -r /proc/meminfo ]]; then
    local mem_kb
    mem_kb="$(awk '/MemTotal:/ {print $2}' /proc/meminfo)"
    if [[ "${mem_kb}" =~ ^[0-9]+$ ]]; then
      ram_gb=$(( mem_kb / 1024 / 1024 ))
    fi
  elif command -v sysctl >/dev/null 2>&1; then
    local mem_bytes
    mem_bytes="$(sysctl -n hw.memsize 2>/dev/null || echo 0)"
    if [[ "${mem_bytes}" =~ ^[0-9]+$ ]] && [[ "${mem_bytes}" -gt 0 ]]; then
      ram_gb=$(( mem_bytes / 1024 / 1024 / 1024 ))
    fi
  fi

  echo "Detected hardware: RAM=${ram_gb}GB, GPU VRAM=${vram_gb}GB" >&2
  if [[ "${vram_gb}" -ge 8 ]] || [[ "${ram_gb}" -ge 16 ]]; then
    echo "qwen2.5:7b-instruct"
  elif [[ "${vram_gb}" -ge 6 ]] || [[ "${ram_gb}" -ge 12 ]]; then
    echo "llama3.1:8b"
  else
    echo "qwen2.5:3b"
  fi
}

AUTO_MODEL="$(detect_default_model)"
MODEL="${OLLAMA_MODEL:-${AUTO_MODEL}}"
FALLBACK_MODELS="${OLLAMA_FALLBACK_MODELS:-llama3.1:8b,qwen2.5:3b}"
EMBEDDING_MODEL="${EMBEDDING_MODEL_NAME:-BAAI/bge-small-en-v1.5}"
RERANKER_MODEL="${RERANKER_MODEL_NAME:-cross-encoder/ms-marco-MiniLM-L-6-v2}"
NLI_MODEL="${NLI_MODEL_NAME:-cross-encoder/nli-deberta-v3-base}"

echo "Selected offline Ollama model: ${MODEL} (auto recommendation: ${AUTO_MODEL}; fallbacks: ${FALLBACK_MODELS})"

if ! command -v docker >/dev/null 2>&1; then
  echo "Error: docker is not installed or not in PATH." >&2
  exit 1
fi

if ! docker compose version >/dev/null 2>&1; then
  echo "Error: 'docker compose' plugin is required." >&2
  exit 1
fi

echo "1/5 Building offline backend container..."
docker compose build backend

echo "2/5 Starting Ollama and waiting for readiness..."
docker compose up -d ollama
for i in $(seq 1 30); do
  if docker compose exec -T ollama ollama list >/dev/null 2>&1; then
    break
  fi
  if [[ "${i}" -eq 30 ]]; then
    echo "Error: Ollama did not become ready in time." >&2
    exit 1
  fi
  sleep 2
done

echo "3/5 Pulling Ollama model (${MODEL})..."
docker compose exec -T ollama ollama pull "${MODEL}"

if [[ "${PULL_FALLBACK_MODELS:-0}" == "1" ]]; then
  IFS=',' read -ra FALLBACKS <<< "${FALLBACK_MODELS}"
  for fb in "${FALLBACKS[@]}"; do
    fb="$(echo "${fb}" | xargs)"
    if [[ -n "${fb}" && "${fb}" != "${MODEL}" ]]; then
      echo "Pulling fallback Ollama model (${fb})..."
      docker compose exec -T ollama ollama pull "${fb}"
    fi
  done
fi

echo "4/5 Caching embedder (${EMBEDDING_MODEL}), reranker (${RERANKER_MODEL}), and NLI model (${NLI_MODEL}) into Docker hf_cache volume..."
docker compose run --rm --no-deps \
  -e HF_HUB_OFFLINE=0 \
  -e TRANSFORMERS_OFFLINE=0 \
  backend python3 - <<PY
from sentence_transformers import SentenceTransformer, CrossEncoder
print("Downloading embedding model: ${EMBEDDING_MODEL}")
SentenceTransformer("${EMBEDDING_MODEL}")
print("Downloading cross-encoder reranker: ${RERANKER_MODEL}")
CrossEncoder("${RERANKER_MODEL}")
print("Downloading NLI groundedness model: ${NLI_MODEL}")
CrossEncoder("${NLI_MODEL}")
print("All offline HuggingFace models cached in Docker volume hf_cache.")
PY

echo "5/5 Starting backend offline and verifying /health..."
OLLAMA_MODEL="${MODEL}" RUN_MODE="offline" docker compose up -d backend
for i in $(seq 1 30); do
  if curl -sf http://127.0.0.1:8000/health >/tmp/cg_health.json 2>/dev/null; then
    break
  fi
  sleep 2
done

if [[ -s /tmp/cg_health.json ]]; then
  python3 -c '
import json
d = json.loads(open("/tmp/cg_health.json").read())
print("Health status:", d.get("status"))
print("run_mode:", d.get("run_mode"))
print("ollama_reachable:", d.get("ollama_reachable"), "model_pulled:", d.get("model_pulled"))
print("embedder_cached:", d.get("embedder_cached"), "reranker_cached:", d.get("reranker_cached"), "nli_cached:", d.get("nli_cached"))
print("network_guard_active:", d.get("network_guard_active"))
print("fully_offline_ready:", d.get("fully_offline_ready"))
'
  rm -f /tmp/cg_health.json
else
  echo "Warning: /health did not respond yet; inspect logs with: docker compose logs backend" >&2
fi

echo ""
echo "Offline setup complete."
echo "Recommended .env line: OLLAMA_MODEL=${MODEL}"
echo "Start offline stack:   docker compose up -d"
echo "Run pytest suite:      make test"
echo "Run evaluation suite:  make eval"
