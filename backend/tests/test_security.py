from __future__ import annotations

import socket
import sys

import pytest

from app.agents.providers import ExternalProviderBlockedError, OllamaProvider, create_provider
from app.security.network_guard import NetworkGuardError, NetworkGuardState
from app.security.redaction import (
    is_secret_like_model_id,
    redact_obj,
    redact_text,
    safe_display_model_id,
    validate_model_id_env_vars,
)


def test_secret_redaction_and_model_id_checks():
    fake_or = "sk-or-v1-" + "a1b2c3d4" * 8
    assert is_secret_like_model_id(fake_or) is True
    assert is_secret_like_model_id("nvidia/nemotron-3.5-lightning") is False
    assert is_secret_like_model_id("qwen2.5:7b-instruct") is False
    assert "redacted" in safe_display_model_id(fake_or).lower()

    issues = validate_model_id_env_vars({"DRAFTER_MODEL": fake_or, "MEDIATOR_MODEL": "openai/gpt-oss-120b"})
    assert len(issues) == 1
    assert issues[0]["env_var"] == "DRAFTER_MODEL"
    assert fake_or not in issues[0]["error"]

    scrubbed_text = redact_text(f"Authorization error with {fake_or} in header")
    assert fake_or not in scrubbed_text
    assert "[REDACTED]" in scrubbed_text

    scrubbed = redact_obj({"openrouter_api_key": fake_or, "nested": {"note": f"key={fake_or}"}})
    assert scrubbed["openrouter_api_key"] == "[REDACTED]"
    assert fake_or not in scrubbed["nested"]["note"]


def test_offline_mode_blocks_external_providers_without_importing():
    sys.modules.pop("app.agents.external_providers", None)
    prov = create_provider("offline", "ollama")
    assert isinstance(prov, OllamaProvider)
    assert "app.agents.external_providers" not in sys.modules

    with pytest.raises(ExternalProviderBlockedError):
        create_provider("offline", "openrouter")
    with pytest.raises(ExternalProviderBlockedError):
        create_provider("offline", "gemini")
    assert "app.agents.external_providers" not in sys.modules


def test_network_guard_blocks_external_hosts_and_allows_localhost():
    guard = NetworkGuardState()
    guard.install(ollama_base_url="http://ollama:11434")
    try:
        assert guard.is_host_allowed("localhost") is True
        assert guard.is_host_allowed("127.0.0.1") is True
        assert guard.is_host_allowed("::1") is True
        assert guard.is_host_allowed("ollama") is True
        assert guard.is_host_allowed("openrouter.ai") is False

        with pytest.raises(NetworkGuardError):
            s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            try:
                s.connect(("8.8.8.8", 443))
            finally:
                s.close()

        snap = guard.snapshot()
        assert snap["active"] is True
        assert snap["blocked_count"] == 1
        assert guard.get_non_localhost_attempts() == ["8.8.8.8"]
    finally:
        guard.uninstall()
