"""An agent calling a reasoning model THROUGH the AI gateway (Azure API Management).

The traceparent is injected inside the agent's chat span, so the gateway's record of this call
(GatewayLlmCalls) has the same TraceId and its parent span id is this chat span.

    pip install -r requirements.txt openai
    export GATEWAY_URL=https://<gateway>.azure-api.net/openai/v1   # Responses API through APIM
    export GATEWAY_KEY=<APIM subscription key of this agent>
    export DEPLOYMENT=<reasoning model deployment>  AGENT_NAME=support-agent
    GENAI_CAPTURE_REASONING=true python gateway_call.py
"""
from __future__ import annotations

import os

from openai import OpenAI
from opentelemetry import propagate, trace
from opentelemetry.logs import set_logger_provider
from opentelemetry.sdk.logs import LoggerProvider
from opentelemetry.sdk.logs.export import ConsoleLogRecordExporter, SimpleLogRecordProcessor
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import ConsoleSpanExporter, SimpleSpanProcessor
from opentelemetry.trace import SpanKind

from reasoning_otel import emit_reasoning_event, from_openai_responses, record_model_call

AGENT = os.getenv("AGENT_NAME", "support-agent")
DEPLOYMENT = os.environ["DEPLOYMENT"]

tracer_provider = TracerProvider()
tracer_provider.add_span_processor(SimpleSpanProcessor(ConsoleSpanExporter()))
trace.set_tracer_provider(tracer_provider)
logger_provider = LoggerProvider()
logger_provider.add_log_record_processor(SimpleLogRecordProcessor(ConsoleLogRecordExporter()))
set_logger_provider(logger_provider)
tracer, logger = trace.get_tracer("gateway-call"), logger_provider.get_logger("gateway-call")

# The gateway authenticates the agent with its APIM subscription key; the model key never leaves the gateway.
client = OpenAI(base_url=os.environ["GATEWAY_URL"], api_key="unused",
                default_headers={"api-key": os.environ["GATEWAY_KEY"], "x-agent-name": AGENT})

with tracer.start_as_current_span(f"chat {DEPLOYMENT}", kind=SpanKind.CLIENT, attributes={
        "gen_ai.operation.name": "chat", "gen_ai.request.model": DEPLOYMENT, "gen_ai.agent.name": AGENT,
        "server.address": client.base_url.host}) as span:
    headers: dict[str, str] = {}
    propagate.inject(headers)                      # traceparent of THIS chat span (TraceId join)
    # API Management's W3C correlation rewrites the traceparent parent id, so send the span id too.
    headers["x-agent-span-id"] = format(span.get_span_context().span_id, "016x")
    response = client.responses.create(
        model=DEPLOYMENT,
        input="A customer was charged twice for their fibre plan. Which systems do you check first?",
        reasoning={"effort": "low", "summary": "auto"},
        max_output_tokens=1500,
        extra_headers=headers,
    )
    call = from_openai_responses(response)
    record_model_call(span, call, reasoning_level="low")
    emit_reasoning_event(logger, span, call, agent=AGENT)
    print(f"\ntrace {span.get_span_context().trace_id:032x} span {span.get_span_context().span_id:016x} "
          f"reasoning_tokens={call.reasoning_tokens} summaries={len(call.reasoning_summaries)}")

tracer_provider.shutdown()
logger_provider.shutdown()
