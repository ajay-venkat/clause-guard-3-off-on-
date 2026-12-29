"""Secret redaction and startup model-ID validation helpers.

Ensures API keys and secret-shaped strings are never logged, exposed on /health,
persisted inside saved debate records, or accidentally placed in model-ID env vars.
"""

from __future__ import annotations

import logging
import re
from typing import Any

# Patterns matching common provider API keys and bearer tokens
_SECRET_PREFIX_RE = re.compile(
    r"^(?:sk-[a-zA-Z0-9_-]{8,}|or-[a-zA-Z0-9_-]{8,}|AIza[0-9A-Za-z_-]{16,}|"
    r"pk_(?:live|test)_[0-9A-Za-z]+|rk_(?:live|test)_[0-9A-Za-z]+|"
    r"ghp_[0-9A-Za-z]{16,}|github_pat_[0-9A-Za-z_]{16,}|xox[baprs]-[0-9A-Za-z-]+)",
    re.IGNORECASE,
)

_INLINE_SECRET_RE = re.compile(
    r"(?:sk-or-v1-[0-9a-zA-Z_-]{16,}|sk-[0-9a-zA-Z_-]{20,}|"
    r"AIza[0-9A-Za-z_-]{20,}|ghp_[0-9A-Za-z]{20,}|"
    r"github_pat_[0-9A-Za-z_]{20,}|xox[baprs]-[0-9A-Za-z-]{16,}|"
    r"Bearer\s+[0-9A-Za-z._-]{20,})",
    re.IGNORECASE,
)

REDACTED_PLACEHOLDER = "[REDACTED]"
REDACTED_MODEL_PLACEHOLDER = "[redacted — expected model ID, not API key]"


def is_secret_like_model_id(value: str) -> bool:
    """Return True if a configured model ID looks like an API key or credential."""
    trimmed = (value or "").strip()
    if not trimmed:
        return False
    if _SECRET_PREFIX_RE.match(trimmed):
        return True
    if _INLINE_SECRET_RE.search(trimmed):
        return True
    if len(trimmed) > 96:
        return True
    return False


def safe_display_model_id(value: str) -> str:
    """Return a safe-to-display model ID, redacting secret-shaped values."""
    if is_secret_like_model_id(value):
        return REDACTED_MODEL_PLACEHOLDER
    return (value or "").strip()


def resolve_configured_model_id(env_name: str, raw_value: str, fallback_slug: str, logger: logging.Logger | None = None) -> str:
    """Validate a model-ID env value and reject secret-shaped strings cleanly.

    Never echoes the offending secret value. Returns the fallback slug only after
    logging a clear warning so startup diagnostics can report the misconfiguration.
    """
    trimmed = (raw_value or "").strip()
    if not trimmed:
        return fallback_slug
    if is_secret_like_model_id(trimmed):
        if logger is not None:
            logger.error(
                "%s appears to contain an API key instead of a model ID (value redacted). "
                "Set %s=%s and keep API keys only in OPENROUTER_API_KEY/GEMINI_API_KEY.",
                env_name,
                env_name,
                fallback_slug,
            )
        return fallback_slug
    return trimmed


def validate_model_id_env_vars(env_map: dict[str, str]) -> list[dict[str, Any]]:
    """Inspect model-ID env vars and flag any that appear to contain API keys."""
    issues: list[dict[str, Any]] = []
    for env_var, raw in env_map.items():
        if is_secret_like_model_id(raw):
            issues.append(
                {
                    "env_var": env_var,
                    "model": REDACTED_MODEL_PLACEHOLDER,
                    "exists": False,
                    "error": (
                        f"{env_var} appears to contain an API key instead of a model ID "
                        "(value redacted). Keep secrets only in API key env vars."
                    ),
                }
            )
    return issues


def redact_text(text: str) -> str:
    """Scrub secret-shaped tokens from arbitrary log or error strings."""
    if not text:
        return text
    return _INLINE_SECRET_RE.sub(REDACTED_PLACEHOLDER, text)


def redact_obj(value: Any) -> Any:
    """Recursively scrub secret-shaped strings inside JSON-serializable payloads."""
    if isinstance(value, str):
        return redact_text(value)
    if isinstance(value, list):
        return [redact_obj(v) for v in value]
    if isinstance(value, tuple):
        return [redact_obj(v) for v in value]
    if isinstance(value, dict):
        cleaned: dict[str, Any] = {}
        for k, v in value.items():
            kl = str(k).lower()
            if kl in {"api_key", "apikey", "authorization", "openrouter_api_key", "gemini_api_key", "secret", "password"}:
                cleaned[k] = REDACTED_PLACEHOLDER if v else ""
            else:
                cleaned[k] = redact_obj(v)
        return cleaned
    return value


class SecretRedactionFilter(logging.Filter):
    """Logging filter that redacts secret-shaped tokens from every emitted record."""

    def filter(self, record: logging.LogRecord) -> bool:
        if isinstance(record.msg, str):
            record.msg = redact_text(record.msg)
        if record.args:
            if isinstance(record.args, tuple):
                record.args = tuple(redact_text(a) if isinstance(a, str) else a for a in record.args)
            elif isinstance(record.args, dict):
                record.args = {k: (redact_text(v) if isinstance(v, str) else v) for k, v in record.args.items()}
        return True
