"""Checks the capture against the semantic conventions with in-memory exporters."""
import json

import pytest
from opentelemetry.sdk.logs import LoggerProvider
from opentelemetry.sdk.logs.export import InMemoryLogRecordExporter, SimpleLogRecordProcessor
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter


import demo
from reasoning_otel import REASONING_EVENT, emit_reasoning_event, from_anthropic, from_gemini, from_openai_responses, record_model_call


@pytest.fixture
def otel():
    spans, logs = InMemorySpanExporter(), InMemoryLogRecordExporter()
    tp = TracerProvider()
    tp.add_span_processor(SimpleSpanProcessor(spans))
    lp = LoggerProvider()
    lp.add_log_record_processor(SimpleLogRecordProcessor(logs))
    return tp.get_tracer("t"), lp.get_logger("t"), spans, logs


def _records(logs):
    return [getattr(r, "log_record", r) for r in logs.get_finished_logs()]


def test_provider_mappings():
    o = from_openai_responses(demo.OPENAI_PLAN)
    assert (o.input_tokens, o.output_tokens, o.reasoning_tokens) == (1830, 920, 704)
    assert o.reasoning_summaries[0].startswith("Billing question")
    c = from_anthropic(demo.CLAUDE_CHECK)
    assert c.reasoning_tokens is None and c.output_tokens == 610 and len(c.reasoning_summaries) == 1
    g = from_gemini(demo.GEMINI_ANSWER, model="gemini-2.5-pro")
    assert (g.output_tokens, g.reasoning_tokens) == (190 + 388, 388)


def test_tokens_on_span_and_content_only_in_opt_in_event(otel, monkeypatch):
    tracer, logger, spans, logs = otel
    call = from_openai_responses(demo.OPENAI_PLAN)
    with tracer.start_as_current_span("chat o4-mini") as span:
        record_model_call(span, call, reasoning_level="medium")
        assert emit_reasoning_event(logger, span, call) is False  # off by default
    attrs = spans.get_finished_spans()[0].attributes
    assert attrs["gen_ai.usage.reasoning.output_tokens"] == 704
    assert attrs["gen_ai.request.reasoning.level"] == "medium"
    assert not any("messages" in k for k in attrs)
    assert _records(logs) == []

    monkeypatch.setenv("GENAI_CAPTURE_REASONING", "true")
    with tracer.start_as_current_span("chat o4-mini") as span:
        assert emit_reasoning_event(logger, span, call, agent="support-agent")
        span_id = span.get_span_context().span_id
    record = _records(logs)[0]
    assert record.body == REASONING_EVENT
    assert record.span_id == span_id
    parts = json.loads(record.attributes["gen_ai.output.messages"])[0]["parts"]
    assert parts == [{"type": "reasoning", "content": call.reasoning_summaries[0]}]
