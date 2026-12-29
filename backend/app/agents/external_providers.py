"""External LLM providers (OpenRouter, Gemini) — loaded ONLY when RUN_MODE=external.

This module is never imported while ClauseGuard is operating in RUN_MODE=offline.
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from typing import Any, Awaitable, Callable, Optional, Type, TypeVar

import httpx
from pydantic import BaseModel, ValidationError

from app.agents.providers import (
    LLMProvider,
    ProviderError,
    ProviderModelMissingError,
    ProviderTimeoutError,
    ProviderUnavailableError,
    build_message_first_schema,
    parse_json_safely,
    strip_reasoning_tags,
)
from app.config import settings
from app.security.redaction import (
    is_secret_like_model_id,
    redact_text,
    safe_display_model_id,
)

T = TypeVar("T", bound=BaseModel)


def _assert_external_allowed() -> None:
    if (settings.run_mode or "offline").strip().lower() == "offline":
        from app.agents.providers import ExternalProviderBlockedError

        raise ExternalProviderBlockedError(
            "External LLM providers are blocked while RUN_MODE=offline."
        )


class OpenRouterProvider(LLMProvider):
    """External OpenRouter provider with per-agent models, catalog validation, retries, and cost tracking."""

    provider_id = "openrouter"
    external = True

    def __init__(
        self,
        api_key: Optional[str] = None,
        api_url: Optional[str] = None,
        model_map: Optional[dict[str, str]] = None,
        timeout: Optional[float] = None,
    ):
        self.api_key = (api_key if api_key is not None else settings.openrouter_api_key).strip()
        self.api_url = (api_url or settings.openrouter_api_url).strip()
        self._agent_models = model_map or settings.safe_model_map()
        self.model = self._agent_models["drafter"]
        self.timeout = timeout or settings.openrouter_timeout_seconds
        self.pricing_by_model: dict[str, tuple[float, float]] = {}
        self.last_usage = None
        self.last_latency_ms = 0
        self._logger = logging.getLogger("clauseguard.openrouter")

    def agent_models(self) -> dict[str, str]:
        return dict(self._agent_models)

    async def validate_models(self, raw_model_map: Optional[dict[str, str]] = None) -> list[dict[str, Any]]:
        check_map = raw_model_map or {
            "DRAFTER_MODEL": settings.drafter_model,
            "ADVERSARY_MODEL": settings.adversary_model,
            "MEDIATOR_MODEL": settings.mediator_model,
        }
        role_map = {"DRAFTER_MODEL": "drafter", "ADVERSARY_MODEL": "adversarial", "MEDIATOR_MODEL": "mediator"}
        results: list[dict[str, Any]] = []
        try:
            async with httpx.AsyncClient(timeout=10.0) as client:
                resp = await client.get(settings.openrouter_models_url)
                resp.raise_for_status()
                catalog = resp.json().get("data", [])
            by_id: dict[str, tuple[float, float]] = {}
            for entry in catalog:
                mid = entry.get("id")
                if not mid:
                    continue
                pricing = entry.get("pricing") or {}
                by_id[mid] = (float(pricing.get("prompt") or 0), float(pricing.get("completion") or 0))
            self.pricing_by_model = by_id
            for env_var, raw_mid in check_map.items():
                role = role_map.get(env_var, "drafter")
                if is_secret_like_model_id(raw_mid):
                    err = (
                        f"{env_var} appears to contain an API key instead of an OpenRouter model ID "
                        "(value redacted). Keep API keys only in OPENROUTER_API_KEY."
                    )
                    self._logger.error(err)
                    results.append({"role": role, "env_var": env_var, "model": safe_display_model_id(raw_mid), "exists": False, "error": err})
                    continue
                mid = raw_mid.strip()
                if mid in by_id:
                    p_tok, c_tok = by_id[mid]
                    self._logger.info("Validated %s=%s in OpenRouter catalog", env_var, mid)
                    results.append({
                        "role": role,
                        "env_var": env_var,
                        "model": mid,
                        "exists": True,
                        "pricing": {"prompt_per_token": p_tok, "completion_per_token": c_tok},
                    })
                else:
                    msg = f"{env_var}='{mid}' not found in OpenRouter catalog."
                    self._logger.error(msg)
                    results.append({"role": role, "env_var": env_var, "model": mid, "exists": False, "error": msg})
        except Exception as exc:
            msg = f"Unable to validate OpenRouter models at startup: {redact_text(str(exc))}"
            self._logger.warning(msg)
            for env_var, raw_mid in check_map.items():
                results.append({
                    "role": role_map.get(env_var, "drafter"),
                    "env_var": env_var,
                    "model": safe_display_model_id(raw_mid),
                    "exists": False,
                    "error": msg,
                })
        return results

    def _compute_usage(self, model: str, raw: Optional[dict[str, Any]]) -> Optional[dict[str, Any]]:
        if not raw:
            return None
        prompt_t = int(raw.get("prompt_tokens") or 0)
        comp_t = int(raw.get("completion_tokens") or 0)
        total_t = int(raw.get("total_tokens") or (prompt_t + comp_t))
        if isinstance(raw.get("cost"), (int, float)):
            return {
                "prompt_tokens": prompt_t,
                "completion_tokens": comp_t,
                "total_tokens": total_t,
                "cost_usd": float(raw["cost"]),
                "cost_source": "provider",
            }
        pricing = self.pricing_by_model.get(model)
        if pricing:
            cost = prompt_t * pricing[0] + comp_t * pricing[1]
            return {
                "prompt_tokens": prompt_t,
                "completion_tokens": comp_t,
                "total_tokens": total_t,
                "cost_usd": round(cost, 8),
                "cost_source": "catalog",
            }
        return {
            "prompt_tokens": prompt_t,
            "completion_tokens": comp_t,
            "total_tokens": total_t,
            "cost_usd": 0.0,
            "cost_source": "unknown",
        }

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
        _assert_external_allowed()
        if not self.api_key:
            raise ProviderUnavailableError(
                "OPENROUTER_API_KEY is not configured. Set it in .env when RUN_MODE=external."
            )
        target_model = (model_override or self.model).strip()
        temp = 0.1 if temperature is None else float(temperature)
        schema_json = json.dumps(build_message_first_schema(response_model))
        headers = {
            "Content-Type": "application/json",
            "Authorization": f"Bearer {self.api_key}",
            "X-Title": "ClauseGuard Contract Review",
        }
        backoffs = (1.2, 3.0)
        last_error: Optional[Exception] = None
        t0 = time.perf_counter()

        for attempt in range(len(backoffs) + 1):
            prompt = user_prompt
            if attempt > 0 and last_error is not None and isinstance(last_error, (json.JSONDecodeError, ValidationError)):
                prompt = f"{user_prompt}\n\nPREVIOUS OUTPUT FAILED VALIDATION: {last_error}\nReturn ONLY valid JSON matching the schema."
            use_stream = on_token is not None
            payload: dict[str, Any] = {
                "model": target_model,
                "temperature": temp,
                "stream": use_stream,
                "stream_options": {"include_usage": True},
                "response_format": {"type": "json_object"},
                "messages": [
                    {
                        "role": "system",
                        "content": (
                            f"{system_prompt}\n\n"
                            "Put `message` FIRST in every JSON object. "
                            f"Respond ONLY with a valid JSON object matching schema:\n{schema_json}"
                        ),
                    },
                    {"role": "user", "content": prompt},
                ],
            }
            if "nemotron" in target_model.lower():
                payload["reasoning"] = {"effort": "none"}

            try:
                async with httpx.AsyncClient(timeout=self.timeout) as client:
                    raw_usage: Optional[dict[str, Any]] = None
                    if not use_stream:
                        resp = await client.post(self.api_url, headers=headers, json=payload)
                        if resp.status_code == 404:
                            raise ProviderModelMissingError(f"OpenRouter returned HTTP 404 for model '{target_model}'.")
                        if resp.status_code in (429, 502, 503, 504) and attempt < len(backoffs):
                            await asyncio.sleep(backoffs[attempt])
                            continue
                        resp.raise_for_status()
                        data = resp.json()
                        raw_usage = data.get("usage")
                        raw_text = strip_reasoning_tags(data["choices"][0]["message"]["content"] or "").strip()
                    else:
                        full_raw = ""
                        last_visible = ""
                        async with client.stream("POST", self.api_url, headers=headers, json=payload) as resp:
                            if resp.status_code == 404:
                                raise ProviderModelMissingError(f"OpenRouter returned HTTP 404 for model '{target_model}'.")
                            if resp.status_code in (429, 502, 503, 504) and attempt < len(backoffs):
                                await asyncio.sleep(backoffs[attempt])
                                continue
                            resp.raise_for_status()
                            async for line in resp.aiter_lines():
                                trimmed = line.strip()
                                if not trimmed.startswith("data:"):
                                    continue
                                data_str = trimmed[5:].strip()
                                if data_str == "[DONE]":
                                    continue
                                frame = json.loads(data_str)
                                if frame.get("error"):
                                    raise ProviderError(f"OpenRouter error ({target_model}): {redact_text(str(frame['error']))}")
                                if frame.get("usage"):
                                    raw_usage = frame["usage"]
                                choices = frame.get("choices") or []
                                piece = (choices[0].get("delta") or {}).get("content") or "" if choices else ""
                                if piece:
                                    full_raw += piece
                                    visible = strip_reasoning_tags(full_raw)
                                    if len(visible) > len(last_visible):
                                        delta = visible[len(last_visible) :]
                                        last_visible = visible
                                        res = on_token(delta)  # type: ignore[misc]
                                        if hasattr(res, "__await__"):
                                            await res
                        raw_text = strip_reasoning_tags(full_raw).strip()

                self.last_latency_ms = int((time.perf_counter() - t0) * 1000)
                self.last_usage = self._compute_usage(target_model, raw_usage)
                parsed = parse_json_safely(raw_text)
                return response_model.model_validate(parsed)
            except (ProviderModelMissingError, ProviderUnavailableError):
                raise
            except httpx.ConnectError as exc:
                raise ProviderUnavailableError(f"Unable to reach OpenRouter at {self.api_url}.") from exc
            except httpx.TimeoutException as exc:
                last_error = exc
                if attempt < len(backoffs):
                    await asyncio.sleep(backoffs[attempt])
                    continue
                raise ProviderTimeoutError(f"OpenRouter timed out after retries for model '{target_model}'.") from exc
            except (httpx.HTTPError, KeyError, json.JSONDecodeError, ValidationError) as exc:
                last_error = exc
                if attempt >= len(backoffs):
                    break
                self._logger.warning("OpenRouter attempt %d failed on %s: %s", attempt + 1, target_model, redact_text(str(exc)))

        raise ProviderError(f"OpenRouter failed on '{target_model}' for {response_model.__name__}: {redact_text(str(last_error))}")


class GeminiProvider(LLMProvider):
    """External Gemini REST provider with structured JSON output and usage tracking."""

    provider_id = "gemini"
    external = True

    def __init__(
        self,
        api_key: Optional[str] = None,
        model: Optional[str] = None,
        timeout: Optional[float] = None,
    ):
        self.api_key = (api_key if api_key is not None else settings.gemini_api_key).strip()
        self.model = (model or settings.gemini_model).strip()
        self.timeout = timeout or settings.gemini_timeout_seconds
        self.last_usage = None
        self.last_latency_ms = 0
        self._logger = logging.getLogger("clauseguard.gemini")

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
        _assert_external_allowed()
        if not self.api_key:
            raise ProviderUnavailableError("GEMINI_API_KEY is not configured. Set it in .env when RUN_MODE=external.")
        target_model = (model_override or self.model).strip()
        temp = 0.1 if temperature is None else float(temperature)
        schema_json = json.dumps(build_message_first_schema(response_model))
        url = f"{settings.gemini_api_url.rstrip('/')}/{target_model}:generateContent"
        headers = {"Content-Type": "application/json", "x-goog-api-key": self.api_key}
        last_error: Optional[Exception] = None
        t0 = time.perf_counter()

        for attempt in (1, 2):
            prompt = user_prompt
            if attempt == 2 and last_error is not None:
                prompt = f"{user_prompt}\n\nPREVIOUS OUTPUT FAILED VALIDATION: {last_error}\nReturn ONLY valid JSON matching the schema."
            body = {
                "system_instruction": {
                    "parts": [
                        {
                            "text": (
                                f"{system_prompt}\n\n"
                                "Put `message` FIRST in every JSON object. "
                                f"Respond ONLY with valid JSON matching schema:\n{schema_json}"
                            )
                        }
                    ]
                },
                "contents": [{"role": "user", "parts": [{"text": prompt}]}],
                "generationConfig": {
                    "temperature": temp,
                    "responseMimeType": "application/json",
                },
            }
            try:
                async with httpx.AsyncClient(timeout=self.timeout) as client:
                    resp = await client.post(url, headers=headers, json=body)
                    if resp.status_code == 404:
                        raise ProviderModelMissingError(f"Gemini model '{target_model}' returned HTTP 404.")
                    if resp.status_code == 429 and attempt == 1:
                        await asyncio.sleep(1.5)
                        continue
                    resp.raise_for_status()
                    data = resp.json()

                candidates = data.get("candidates") or []
                parts = ((candidates[0].get("content") or {}).get("parts") or []) if candidates else []
                raw_text = "".join(p.get("text", "") for p in parts)
                if on_token is not None and raw_text:
                    res = on_token(raw_text)
                    if hasattr(res, "__await__"):
                        await res
                meta = data.get("usageMetadata") or {}
                pt = int(meta.get("promptTokenCount") or 0)
                ct = int(meta.get("candidatesTokenCount") or 0)
                self.last_latency_ms = int((time.perf_counter() - t0) * 1000)
                self.last_usage = {
                    "prompt_tokens": pt,
                    "completion_tokens": ct,
                    "total_tokens": pt + ct,
                    "cost_usd": 0.0,
                    "cost_source": "unknown",
                }
                parsed = parse_json_safely(raw_text)
                return response_model.model_validate(parsed)
            except (ProviderModelMissingError, ProviderUnavailableError):
                raise
            except httpx.TimeoutException as exc:
                raise ProviderTimeoutError(f"Gemini timed out after {self.timeout:.0f}s for '{target_model}'.") from exc
            except (httpx.HTTPError, KeyError, json.JSONDecodeError, ValidationError) as exc:
                last_error = exc
                self._logger.warning("Gemini attempt %d failed: %s", attempt, redact_text(str(exc)))

        raise ProviderError(f"Gemini failed after retry for {response_model.__name__}: {redact_text(str(last_error))}")
