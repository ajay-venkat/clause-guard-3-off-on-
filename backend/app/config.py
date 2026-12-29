from __future__ import annotations

import logging
from pathlib import Path
from typing import Literal

from pydantic_settings import BaseSettings, SettingsConfigDict

from app.security.redaction import is_secret_like_model_id, resolve_configured_model_id

logger = logging.getLogger("clauseguard.config")

RunMode = Literal["offline", "external"]


class Settings(BaseSettings):
    """Canonical runtime settings loaded from environment variables."""

    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    # Top-level run mode: "offline" (default, air-gapped Ollama) or "external" (OpenRouter/Gemini)
    run_mode: RunMode = "offline"

    # Provider switch: "ollama" (default offline), "openrouter", or "gemini"
    # In RUN_MODE=offline, provider is always forced to "ollama".
    model_provider: str = "ollama"

    # Local offline Ollama defaults (active when RUN_MODE=offline or MODEL_PROVIDER=ollama)
    ollama_base_url: str = "http://localhost:11434"
    ollama_model: str = "qwen2.5:7b-instruct"
    ollama_fallback_models: str = "llama3.1:8b,qwen2.5:3b"
    ollama_timeout_seconds: float = 120.0
    ollama_num_ctx: int = 8192

    # Per-agent generation temperatures (applied across providers)
    drafter_temperature: float = 0.2
    adversary_temperature: float = 0.5
    mediator_temperature: float = 0.1

    # OpenRouter multi-model settings (active ONLY when RUN_MODE=external & MODEL_PROVIDER=openrouter)
    openrouter_api_key: str = ""
    openrouter_api_url: str = "https://openrouter.ai/api/v1/chat/completions"
    openrouter_models_url: str = "https://openrouter.ai/api/v1/models"
    drafter_model: str = "nvidia/nemotron-3.5-lightning"
    adversary_model: str = "google/gemma-4-31b-it"
    mediator_model: str = "openai/gpt-oss-120b"
    openrouter_timeout_seconds: float = 90.0

    # Gemini external settings (active ONLY when RUN_MODE=external & MODEL_PROVIDER=gemini)
    gemini_api_key: str = ""
    gemini_model: str = "gemini-2.5-flash"
    gemini_api_url: str = "https://generativelanguage.googleapis.com/v1beta/models"
    gemini_timeout_seconds: float = 90.0

    # Offline retrieval, reranker & NLI groundedness models (cached locally in hf_cache)
    embedding_model_name: str = "BAAI/bge-small-en-v1.5"
    reranker_model_name: str = "cross-encoder/ms-marco-MiniLM-L-6-v2"
    nli_model_name: str = "cross-encoder/nli-deberta-v3-base"
    use_reranker: bool = True  # Mandatory: confidence gate reads cross-encoder sigmoid s1/s2
    use_nli_groundedness: bool = True
    rrf_k: int = 60
    default_top_k: int = 5
    max_clause_tokens: int = 450
    max_embedding_window_tokens: int = 512
    chunk_tokens: int = 480
    chunk_overlap_tokens: int = 64

    # Confidence gate defaults: k = w1*s1 + w2*(s1-s2) + w3*a
    gate_w1: float = 0.60
    gate_w2: float = 0.25
    gate_w3: float = 0.15
    gate_tau: float = 0.42
    gate_delta: float = 0.05
    false_refusal_limit: float = 0.15

    # Non-LLM quote verifier threshold
    verifier_threshold: float = 0.90

    # Network guard allowlist extensions (comma-separated hostnames)
    offline_allowed_hosts: str = "localhost,127.0.0.1,::1,ollama,chroma,clauseguard-ollama"

    # Storage paths
    data_dir: Path = Path("/data")
    contracts_dir: Path = Path("/data/contracts")
    debates_dir: Path = Path("/data/debates")
    chroma_dir: Path = Path("/data/chroma")
    eval_results_dir: Path = Path("/data/eval_results")
    verifier_log_path: Path = Path("/data/verifier_failures.jsonl")
    gate_log_path: Path = Path("/data/gate_decisions.jsonl")
    allowed_origins: str = "http://localhost:3000,http://127.0.0.1:3000"

    def safe_model_map(self) -> dict[str, str]:
        """Return validated, secret-free OpenRouter agent model slugs."""
        return {
            "drafter": resolve_configured_model_id("DRAFTER_MODEL", self.drafter_model, "nvidia/nemotron-3.5-lightning", logger),
            "adversarial": resolve_configured_model_id("ADVERSARY_MODEL", self.adversary_model, "google/gemma-4-31b-it", logger),
            "mediator": resolve_configured_model_id("MEDIATOR_MODEL", self.mediator_model, "openai/gpt-oss-120b", logger),
        }

    def raw_model_env_map(self) -> dict[str, str]:
        """Return raw configured model env vars for startup secret-shape checks."""
        return {
            "DRAFTER_MODEL": self.drafter_model,
            "ADVERSARY_MODEL": self.adversary_model,
            "MEDIATOR_MODEL": self.mediator_model,
            "OLLAMA_MODEL": self.ollama_model,
        }

    def has_secret_in_model_vars(self) -> list[str]:
        return [k for k, v in self.raw_model_env_map().items() if is_secret_like_model_id(v)]

    def temperature_for_role(self, role: str) -> float:
        r = (role or "").lower()
        if r in {"drafter", "drafter_rebuttal"}:
            return self.drafter_temperature
        if r == "adversarial":
            return self.adversary_temperature
        if r == "mediator":
            return self.mediator_temperature
        return 0.1


settings = Settings()
