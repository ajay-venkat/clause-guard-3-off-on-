"""Backward-compatible exports for OllamaStructuredClient."""

from app.agents.providers import (
    OllamaProvider as OllamaStructuredClient,
    ProviderError as OllamaAgentError,
    ProviderModelMissingError as OllamaModelMissingError,
    ProviderTimeoutError as OllamaTimeoutError,
    ProviderUnavailableError as OllamaUnavailableError,
)

__all__ = [
    "OllamaStructuredClient",
    "OllamaAgentError",
    "OllamaModelMissingError",
    "OllamaTimeoutError",
    "OllamaUnavailableError",
]
