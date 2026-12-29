"""Backward-compatible exports for NemotronStructuredClient (external mode only)."""

from app.agents.external_providers import OpenRouterProvider as NemotronStructuredClient
from app.agents.providers import (
    ProviderError as NemotronAgentError,
    ProviderModelMissingError as NemotronModelMissingError,
    ProviderTimeoutError as NemotronTimeoutError,
    ProviderUnavailableError as NemotronUnavailableError,
)

__all__ = [
    "NemotronStructuredClient",
    "NemotronAgentError",
    "NemotronModelMissingError",
    "NemotronTimeoutError",
    "NemotronUnavailableError",
]
