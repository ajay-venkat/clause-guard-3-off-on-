from __future__ import annotations

from app.agents.providers import (
    build_message_first_schema,
    is_small_model,
    parse_json_safely,
    strip_reasoning_tags,
)
from app.config import settings
from app.models import Claim


def test_small_model_detection():
    assert is_small_model("qwen2.5:3b") is True
    assert is_small_model("llama3.2:1b") is True
    assert is_small_model("phi3:3.8b") is True
    assert is_small_model("qwen2.5:7b-instruct") is False
    assert is_small_model("llama3.1:8b") is False


def test_message_field_is_first_in_schema():
    schema = build_message_first_schema(Claim)
    keys = list(schema["properties"].keys())
    assert keys[0] == "message"


def test_per_agent_temperatures():
    assert settings.temperature_for_role("drafter") == 0.2
    assert settings.temperature_for_role("adversarial") == 0.5
    assert settings.temperature_for_role("mediator") == 0.1


def test_strip_reasoning_and_parse_json():
    raw = "<think>internal thought</think>\n```json\n{\"claims\": []}\n```"
    assert "<think>" not in strip_reasoning_tags(raw)
    assert parse_json_safely(raw) == {"claims": []}
