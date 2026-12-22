# 2 · Capture reasoning in your agent

The sample in [`samples/python`](../samples/python) turns each provider's response into the OpenTelemetry GenAI semantic conventions. It needs no API keys: `demo.py` replays recorded response payloads shaped like each provider's API.

```bash
cd samples/python
pip install -r requirements.txt          # opentelemetry-sdk >= 1.46 (stable logs API)
pytest -q                                # 2 tests: mappings + opt-in event
GENAI_CAPTURE_REASONING=true python demo.py                                   # print to console
OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318 GENAI_CAPTURE_REASONING=true python demo.py   # send to a collector
```

## In your own agent

Wrap each model call in a `chat` span, then pass the SDK response to the matching mapper:

```python
from reasoning_otel import from_openai_responses, record_model_call, emit_reasoning_event

with tracer.start_as_current_span(f"chat {deployment}", kind=SpanKind.CLIENT,
                                  attributes={"gen_ai.operation.name": "chat", "gen_ai.request.model": deployment,
                                              "gen_ai.agent.name": "support-agent"}) as span:
    resp = client.responses.create(model=deployment, input=messages,
                                   reasoning={"effort": "medium", "summary": "auto"})
    call = from_openai_responses(resp)           # tokens + summaries, provider-neutral
    record_model_call(span, call, reasoning_level="medium")   # span: tokens only
    emit_reasoning_event(logger, span, call, agent="support-agent")  # event: summary (opt-in)
```

| Provider | Mapper | Notes |
|---|---|---|
| Azure OpenAI / OpenAI Responses API | `from_openai_responses(resp)` | Needs `reasoning.summary`. Reasoning tokens come from `output_tokens_details`. |
| Anthropic Claude 4 (Messages API, Bedrock, Foundry) | `from_anthropic(msg, provider="aws.bedrock")` | Thinking tokens are inside `output_tokens` and not reported apart, so `ReasoningTokens` stays empty. Estimate them if you need them. |
| Gemini 2.5 (google-genai) | `from_gemini(resp, model="gemini-2.5-pro")` | Output = `candidates_token_count + thoughts_token_count`. |

## Decisions: name the spans so they read like a policy

The gold layer classifies spans into inbound, backend, outbound and on-error. It relies on:

| Span | Attributes |
|---|---|
| Root server span (HTTP entry) | `agentobs.channel`, `agentobs.use_case`, `agentobs.outcome.task` (`completed`, `failed`, `escalated`) |
| `guardrail.input`, `guardrail.output` | `agentobs.guardrail.stage` (`input` or `output`), `.action`, `.rule` |
| `invoke_agent <name>` | `gen_ai.operation.name=invoke_agent`, `gen_ai.agent.name` (kind `client` = delegation to another agent) |
| `chat <model>` | the attributes above |
| `execute_tool <tool>` | `gen_ai.operation.name=execute_tool`, `gen_ai.tool.name`, `agentobs.mcp.server` (or `mcp.method.name` + `server.address`) |

`agentobs.*` are custom attributes. Rename them to your own namespace if you like, and update `ExpandAgentSpans()` accordingly.

## Turn it on per environment

`GENAI_CAPTURE_REASONING` is read at each call. Keep it `false` by default and enable it only where you have approval and the restricted table in place. Token counts and decisions flow either way.
