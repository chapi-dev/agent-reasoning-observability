"""Capture reasoning from GenAI calls as OpenTelemetry GenAI semantic conventions.

Three signals per model call (https://github.com/open-telemetry/semantic-conventions-genai):

* Reasoning TOKENS  -> span attribute ``gen_ai.usage.reasoning.output_tokens`` on the ``chat`` span
  (they are already part of ``gen_ai.usage.output_tokens`` and billed at the output price).
* Reasoning CONTENT -> opt-in event ``gen_ai.client.inference.operation.details`` whose
  ``gen_ai.output.messages`` holds parts of ``type: "reasoning"``. Only the summary the provider
  returns (OpenAI ``reasoning.summary``, Anthropic ``thinking`` blocks, Gemini ``include_thoughts``).
* DECISIONS         -> the span tree itself (``invoke_agent``, ``chat``, ``execute_tool``, guardrails).

Content capture is OFF unless ``GENAI_CAPTURE_REASONING=true``.
"""
from __future__ import annotations

import json
import os
from dataclasses import dataclass, field
from typing import Any

from opentelemetry import trace
from opentelemetry.logs import SeverityNumber

REASONING_EVENT = "gen_ai.client.inference.operation.details"


def capture_enabled() -> bool:
    return os.getenv("GENAI_CAPTURE_REASONING", "false").lower() in ("1", "true", "yes")


@dataclass
class ModelCall:
    """What we keep from one model response, provider-neutral."""
    provider: str
    model: str
    input_tokens: int | None = None
    output_tokens: int | None = None          # includes reasoning tokens
    reasoning_tokens: int | None = None       # None when the provider does not report it
    reasoning_summaries: list[str] = field(default_factory=list)
    finish_reason: str | None = None


def _get(obj: Any, name: str, default: Any = None) -> Any:
    """Works with SDK objects and with plain dicts (JSON responses)."""
    if obj is None:
        return default
    if isinstance(obj, dict):
        return obj.get(name, default)
    return getattr(obj, name, default)


def from_openai_responses(resp: Any, provider: str = "azure.ai.openai") -> ModelCall:
    """OpenAI / Azure OpenAI Responses API, called with ``reasoning={"effort": ..., "summary": "auto"}``."""
    usage = _get(resp, "usage")
    details = _get(usage, "output_tokens_details")
    summaries = [
        _get(part, "text")
        for item in _get(resp, "output", []) or []
        if _get(item, "type") == "reasoning"
        for part in _get(item, "summary", []) or []
        if _get(part, "text")
    ]
    return ModelCall(
        provider=provider,
        model=_get(resp, "model"),
        input_tokens=_get(usage, "input_tokens"),
        output_tokens=_get(usage, "output_tokens"),
        reasoning_tokens=_get(details, "reasoning_tokens"),
        reasoning_summaries=summaries,
        finish_reason=_get(resp, "status"),
    )


def from_anthropic(msg: Any, provider: str = "anthropic") -> ModelCall:
    """Anthropic Messages API with ``thinking={"type": "enabled", "budget_tokens": N}``.

    Claude 4 models return a summary of their thinking in ``thinking`` blocks. Thinking tokens are
    billed inside ``output_tokens`` but are not reported separately, so reasoning_tokens stays None.
    """
    usage = _get(msg, "usage")
    summaries = [_get(b, "thinking") for b in _get(msg, "content", []) or [] if _get(b, "type") == "thinking" and _get(b, "thinking")]
    return ModelCall(
        provider=provider,
        model=_get(msg, "model"),
        input_tokens=_get(usage, "input_tokens"),
        output_tokens=_get(usage, "output_tokens"),
        reasoning_tokens=None,
        reasoning_summaries=summaries,
        finish_reason=_get(msg, "stop_reason"),
    )


def from_gemini(resp: Any, model: str, provider: str = "gcp.vertex_ai") -> ModelCall:
    """Gemini (google-genai) with ``thinking_config=ThinkingConfig(include_thoughts=True)``.

    ``candidates_token_count`` excludes thoughts, so output = candidates + thoughts (semconv: output
    tokens include reasoning tokens).
    """
    usage = _get(resp, "usage_metadata")
    thoughts = _get(usage, "thoughts_token_count") or 0
    candidates = _get(usage, "candidates_token_count") or 0
    summaries: list[str] = []
    finish = None
    for cand in _get(resp, "candidates", []) or []:
        finish = finish or str(_get(cand, "finish_reason") or "") or None
        for part in _get(_get(cand, "content"), "parts", []) or []:
            if _get(part, "thought") and _get(part, "text"):
                summaries.append(_get(part, "text"))
    return ModelCall(
        provider=provider,
        model=model,
        input_tokens=_get(usage, "prompt_token_count"),
        output_tokens=candidates + thoughts,
        reasoning_tokens=thoughts or None,
        reasoning_summaries=summaries,
        finish_reason=finish,
    )


def record_model_call(span: trace.Span, call: ModelCall, reasoning_level: str | None = None) -> None:
    """Sets the GenAI usage attributes on the current ``chat`` span. Never content."""
    attrs = {
        "gen_ai.provider.name": call.provider,
        "gen_ai.response.model": call.model,
        "gen_ai.usage.input_tokens": call.input_tokens,
        "gen_ai.usage.output_tokens": call.output_tokens,
        "gen_ai.usage.reasoning.output_tokens": call.reasoning_tokens,
        "gen_ai.request.reasoning.level": reasoning_level,
    }
    for key, value in attrs.items():
        if value is not None:
            span.set_attribute(key, value)


def emit_reasoning_event(logger, span: trace.Span, call: ModelCall, agent: str | None = None) -> bool:
    """Emits the opt-in reasoning event, correlated to the chat span. Returns True if emitted.

    The log body is the event name so a collector can route it by body (see collector/).
    """
    if not capture_enabled() or not call.reasoning_summaries:
        return False
    messages = [{
        "role": "assistant",
        "parts": [{"type": "reasoning", "content": text} for text in call.reasoning_summaries],
        "finish_reason": call.finish_reason or "stop",
    }]
    attributes = {
        "gen_ai.operation.name": "chat",
        "gen_ai.provider.name": call.provider,
        "gen_ai.response.model": call.model,
        "gen_ai.output.messages": json.dumps(messages),
    }
    if agent:
        attributes["gen_ai.agent.name"] = agent
    if call.reasoning_tokens is not None:
        attributes["gen_ai.usage.reasoning.output_tokens"] = call.reasoning_tokens
    logger.emit(
        context=trace.set_span_in_context(span),
        severity_number=SeverityNumber.INFO,
        severity_text="INFO",
        body=REASONING_EVENT,
        attributes=attributes,
        event_name=REASONING_EVENT,
    )
    return True
