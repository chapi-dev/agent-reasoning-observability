"""One agent run with three reasoning models, exported with OpenTelemetry.

    pip install -r requirements.txt
    GENAI_CAPTURE_REASONING=true python demo.py                    # console output
    OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318 \
      GENAI_CAPTURE_REASONING=true python demo.py                  # to an OTel Collector

The model responses are recorded payloads shaped like each provider's API, so the demo needs no
keys. In a real agent, pass the SDK response objects to the same ``from_*`` functions.
"""
from __future__ import annotations

import os

from opentelemetry import trace
from opentelemetry.logs import set_logger_provider
from opentelemetry.sdk.logs import LoggerProvider
from opentelemetry.sdk.logs.export import BatchLogRecordProcessor, ConsoleLogRecordExporter
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor, ConsoleSpanExporter
from opentelemetry.trace import SpanKind, Status, StatusCode

from reasoning_otel import emit_reasoning_event, from_anthropic, from_gemini, from_openai_responses, record_model_call

AGENT = "support-agent"

# Recorded responses (trimmed) from each provider, as returned by their APIs.
OPENAI_PLAN = {
    "model": "o4-mini", "status": "completed",
    "output": [{"type": "reasoning", "summary": [{"type": "summary_text", "text":
        "Billing question about a duplicated charge. Input guardrail passed. I need the last invoices, "
        "so plan: 1) call get_invoices on billing-mcp; 2) compare amounts. Do not guess amounts."}]}],
    "usage": {"input_tokens": 1830, "output_tokens": 920, "output_tokens_details": {"reasoning_tokens": 704}},
}
CLAUDE_CHECK = {
    "model": "claude-sonnet-4", "stop_reason": "end_turn",
    "content": [{"type": "thinking", "thinking":
        "Two invoices share the same amount and date: it is a duplicate. Refund policy allows an automatic "
        "refund under 50 EUR, so no human escalation is needed."}, {"type": "text", "text": "..."}],
    "usage": {"input_tokens": 2410, "output_tokens": 610},
}
GEMINI_ANSWER = {
    "candidates": [{"finish_reason": "STOP", "content": {"parts": [
        {"thought": True, "text": "Answer in under 120 words, cite the invoice id, never show the card number."},
        {"text": "..."}]}}],
    "usage_metadata": {"prompt_token_count": 3020, "candidates_token_count": 190, "thoughts_token_count": 388},
}


def setup():
    resource = Resource.create({"service.name": "support-agent-service", "cloud.provider": "azure"})
    tracer_provider = TracerProvider(resource=resource)
    logger_provider = LoggerProvider(resource=resource)
    if os.getenv("OTEL_EXPORTER_OTLP_ENDPOINT"):
        from opentelemetry.exporter.otlp.proto.http.log_exporter import OTLPLogExporter
        from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
        tracer_provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter()))
        logger_provider.add_log_record_processor(BatchLogRecordProcessor(OTLPLogExporter()))
    else:
        tracer_provider.add_span_processor(BatchSpanProcessor(ConsoleSpanExporter()))
        logger_provider.add_log_record_processor(BatchLogRecordProcessor(ConsoleLogRecordExporter()))
    trace.set_tracer_provider(tracer_provider)
    set_logger_provider(logger_provider)
    return tracer_provider, logger_provider


def chat(tracer, logger, call, level):
    with tracer.start_as_current_span(f"chat {call.model}", kind=SpanKind.CLIENT,
                                      attributes={"gen_ai.operation.name": "chat", "gen_ai.request.model": call.model,
                                                  "gen_ai.agent.name": AGENT}) as span:
        record_model_call(span, call, reasoning_level=level)
        emit_reasoning_event(logger, span, call, agent=AGENT)


def guardrail(tracer, stage):
    with tracer.start_as_current_span(f"guardrail.{stage}", attributes={
            "agentobs.guardrail.stage": stage, "agentobs.guardrail.action": "allow", "agentobs.guardrail.rule": "none"}):
        pass


def run():
    tracer_provider, logger_provider = setup()
    tracer = trace.get_tracer("reasoning-demo")
    logger = logger_provider.get_logger("reasoning-demo")
    with tracer.start_as_current_span(f"POST /v1/agents/{AGENT}/responses", kind=SpanKind.SERVER,
                                      attributes={"agentobs.channel": "web", "agentobs.use_case": "billing"}) as root:
        guardrail(tracer, "input")
        with tracer.start_as_current_span(f"invoke_agent {AGENT}", attributes={
                "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": AGENT}):
            chat(tracer, logger, from_openai_responses(OPENAI_PLAN), "medium")
            with tracer.start_as_current_span("execute_tool get_invoices", attributes={
                    "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "get_invoices",
                    "gen_ai.agent.name": AGENT, "agentobs.mcp.server": "billing-mcp"}):
                pass
            chat(tracer, logger, from_anthropic(CLAUDE_CHECK, provider="aws.bedrock"), "medium")
            chat(tracer, logger, from_gemini(GEMINI_ANSWER, model="gemini-2.5-pro"), "low")
        guardrail(tracer, "output")
        root.set_attribute("agentobs.outcome.task", "completed")
        root.set_status(Status(StatusCode.OK))
    tracer_provider.shutdown()
    logger_provider.shutdown()


if __name__ == "__main__":
    run()
