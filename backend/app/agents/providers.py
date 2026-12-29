"""Canonical LLMProvider abstraction for ClauseGuard (offline-first).

In RUN_MODE=offline, external providers (external_providers.py) are never imported
and cannot be selected or instantiated.
"""

from __future__ import annotations

import abc
import json
import logging
import re
import time
from typing import Any, Awaitable, Callable, Optional, Type, TypeVar

import httpx
from pydantic import BaseModel, ValidationError

from app.config import settings
from app.security.network_guard import build_guarded_httpx_transport, network_guard
from app.security.redaction import redact_text

T = TypeVar("T", bound=BaseModel)

_THINK_RE = re.compile(r"<think>.*?</think>", re.DOTALL | re.IGNORECASE)
_SMALL_MODEL_RE = re.compile(r"[:\-_](?:0\.\d+|[1-3](?:\.\d+)?|4(?:\.0+)?)b(?:\b|[-_])", re.IGNORECASE)


def strip_reasoning_tags(text: str) -> str:
    cleaned = _THINK_RE.sub("", text)
    open_idx = cleaned.lower().find("<think>")
    if open_idx >= 0:
        return cleaned[:open_idx].lstrip()
    return cleaned


def is_small_model(model_name: str) -> bool:
    """Return True for compact models <= 4B parameters so prompts switch to the short variant."""
    return bool(_SMALL_MODEL_RE.search(model_name or ""))


def parse_json_safely(raw: str) -> Any:
    cleaned = strip_reasoning_tags(raw or "").strip()
    if cleaned.startswith("```"):
        cleaned = re.sub(r"^```(?:json)?\s*", "", cleaned, flags=re.IGNORECASE)
        cleaned = re.sub(r"\s*```$", "", cleaned).strip()
    try:
        return json.loads(cleaned)
    except json.JSONDecodeError:
        start = cleaned.find("{")
        end = cleaned.rfind("}")
        if start >= 0 and end > start:
            return json.loads(cleaned[start : end + 1])
        raise


def build_message_first_schema(response_model: Type[BaseModel]) -> dict[str, Any]:
    """Return a JSON schema preserving field order with `message` first inside item properties."""
    schema = response_model.model_json_schema()

    def _reorder(node: Any) -> Any:
        if isinstance(node, dict):
            props = node.get("properties")
            if isinstance(props, dict) and "message" in props:
                ordered: dict[str, Any] = {"message": _reorder(props["message"])}
                for k, v in props.items():
                    if k != "message":
                        ordered[k] = _reorder(v)
                node = {**node, "properties": ordered}
            else:
                node = {k: _reorder(v) for k, v in node.items()}
            return node
        if isinstance(node, list):
            return [_reorder(v) for v in node]
        return node

    return _reorder(schema)


class ProviderError(RuntimeError):
    """Base error raised by any LLMProvider."""


class ProviderUnavailableError(ProviderError):
    """Raised when the provider daemon/API key is missing or unreachable."""


class ProviderModelMissingError(ProviderError):
    """Raised when the configured model is missing locally or returns HTTP 404."""


class ProviderTimeoutError(ProviderError):
    """Raised when generation exceeds the configured timeout."""


class ExternalProviderBlockedError(ProviderError):
    """Raised when external providers are requested while RUN_MODE=offline."""


class LLMProvider(abc.ABC):
    """Abstract structured-JSON LLM provider with optional token streaming."""

    provider_id: str = "ollama"
    external: bool = False
    model: str = ""
    last_usage: Optional[dict[str, Any]] = None
    last_latency_ms: int = 0

    def is_small_model(self, model_name: Optional[str] = None) -> bool:
        return is_small_model(model_name or self.model)

    @abc.abstractmethod
    async def generate_structured(
        self,
        *,
        system_prompt: str,
        user_prompt: str,
        response_model: Type[T],
        model_override: Optional[str] = None,
        temperature: Optional[float] = None,
        on_token: Optional[Callable[[str], Awaitable[None] | None]] = None,
    ) -> T:
        raise NotImplementedError

    def agent_models(self) -> dict[str, str]:
        return {"drafter": self.model, "adversarial": self.model, "mediator": self.model}


class OllamaProvider(LLMProvider):
    """Offline local Ollama provider with native JSON-schema structured output and num_ctx control."""

    provider_id = "ollama"
    external = False

    def __init__(
        self,
        base_url: Optional[str] = None,
        model: Optional[str] = None,
        timeout: Optional[float] = None,
        num_ctx: Optional[int] = None,
    ):
        self.base_url = (base_url or settings.ollama_base_url).rstrip("/")
        self.model = (model or settings.ollama_model).strip()
        self.timeout = timeout or settings.ollama_timeout_seconds
        self.num_ctx = num_ctx or (4096 if is_small_model(self.model) else settings.ollama_num_ctx)
        self.last_usage = None
        self.last_latency_ms = 0
        self._logger = logging.getLogger("clauseguard.ollama")

    def _client(self, timeout: Optional[float] = None) -> httpx.AsyncClient:
        kwargs: dict[str, Any] = {"timeout": timeout or self.timeout}
        if network_guard.active:
            kwargs["transport"] = build_guarded_httpx_transport()
        return httpx.AsyncClient(**kwargs)

    async def generate_structured(
        self,
        *,
        system_prompt: str,
        user_prompt: str,
        response_model: Type[T],
        model_override: Optional[str] = None,
        temperature: Optional[float] = None,
        on_token: Optional[Callable[[str], Awaitable[None] | None]] = None,
    ) -> T:
        target_model = (model_override or self.model).strip()
        temp = 0.1 if temperature is None else float(temperature)
        schema_obj = build_message_first_schema(response_model)
        schema_json = json.dumps(schema_obj)
        last_error: Optional[Exception] = None
        t0 = time.perf_counter()

        for attempt in (1, 2):
            prompt = user_prompt
            if attempt == 2 and last_error is not None:
                prompt = (
                    f"{user_prompt}\n\n"
                    f"PREVIOUS OUTPUT FAILED JSON/SCHEMA VALIDATION: {last_error}\n"
                    "Return ONLY valid JSON matching the exact schema with `message` first."
                )

            use_stream = on_token is not None
            payload: dict[str, Any] = {
                "model": target_model,
                "stream": use_stream,
                "format": schema_obj,
                "options": {
                    "temperature": temp,
                    "num_ctx": 4096 if is_small_model(target_model) else self.num_ctx,
                },
                "messages": [
                    {
                        "role": "system",
                        "content": (
                            f"{system_prompt}\n\n"
                            "Put `message` FIRST in every JSON object. "
                            f"Respond ONLY with valid JSON matching schema:\n{schema_json}"
                        ),
                    },
                    {"role": "user", "content": prompt},
                ],
            }

            try:
                async with self._client() as client:
                    prompt_tokens = 0
                    completion_tokens = 0
                    if not use_stream:
                        resp = await client.post(f"{self.base_url}/api/chat", json=payload)
                        if resp.status_code == 404:
                            raise ProviderModelMissingError(
                                f"Ollama model '{target_model}' is missing. Run: ollama pull {target_model}"
                            )
                        resp.raise_for_status()
                        data = resp.json()
                        raw_text = (data.get("message") or {}).get("content") or ""
                        prompt_tokens = int(data.get("prompt_eval_count") or 0)
                        completion_tokens = int(data.get("eval_count") or 0)
                    else:
                        chunks: list[str] = []
                        async with client.stream("POST", f"{self.base_url}/api/chat", json=payload) as resp:
                            if resp.status_code == 404:
                                raise ProviderModelMissingError(
                                    f"Ollama model '{target_model}' is missing. Run: ollama pull {target_model}"
                                )
                            resp.raise_for_status()
                            async for line in resp.aiter_lines():
                                if not line.strip():
                                    continue
                                frame = json.loads(line)
                                if frame.get("error"):
                                    raise ProviderError(f"Ollama error: {redact_text(str(frame['error']))}")
                                piece = (frame.get("message") or {}).get("content") or ""
                                if piece:
                                    chunks.append(piece)
                                    res = on_token(piece)  # type: ignore[misc]
                                    if hasattr(res, "__await__"):
                                        await res
                                if frame.get("done"):
                                    prompt_tokens = int(frame.get("prompt_eval_count") or 0)
                                    completion_tokens = int(frame.get("eval_count") or 0)
                        raw_text = "".join(chunks)

                self.last_latency_ms = int((time.perf_counter() - t0) * 1000)
                self.last_usage = {
                    "prompt_tokens": prompt_tokens,
                    "completion_tokens": completion_tokens,
                    "total_tokens": prompt_tokens + completion_tokens,
                    "cost_usd": 0.0,
                    "cost_source": "local",
                }
                parsed = parse_json_safely(raw_text)
                return response_model.model_validate(parsed)
            except (ProviderModelMissingError, ProviderUnavailableError, ProviderTimeoutError):
                raise
            except httpx.ConnectError as exc:
                raise ProviderUnavailableError(
                    f"Ollama is not running or unreachable at {self.base_url}. Start it with: ollama serve"
                ) from exc
            except httpx.TimeoutException as exc:
                raise ProviderTimeoutError(
                    f"Ollama request timed out after {self.timeout:.0f}s for model '{target_model}'."
                ) from exc
            except (httpx.HTTPError, KeyError, json.JSONDecodeError, ValidationError) as exc:
                last_error = exc
                self._logger.warning(
                    "Ollama attempt %d failed (%s): %s", attempt, response_model.__name__, redact_text(str(exc))
                )

        raise ProviderError(f"Ollama failed after retry for {response_model.__name__}: {redact_text(str(last_error))}")


def create_provider(run_mode: str, provider_id: Optional[str] = None) -> LLMProvider:
    """Instantiate the active LLMProvider while keeping external providers unimported offline."""
    mode = (run_mode or "offline").strip().lower()
    requested = (provider_id or ("ollama" if mode == "offline" else settings.model_provider)).strip().lower()

    if mode == "offline":
        if requested not in ("", "ollama"):
            raise ExternalProviderBlockedError(
                f"Provider '{requested}' is blocked while RUN_MODE=offline. "
                "Switch to EXTERNAL API mode to use OpenRouter or Gemini."
            )
        return OllamaProvider()

    if requested == "openrouter":
        from app.agents.external_providers import OpenRouterProvider

        return OpenRouterProvider()
    if requested == "gemini":
        from app.agents.external_providers import GeminiProvider

        return GeminiProvider()
    return OllamaProvider()
