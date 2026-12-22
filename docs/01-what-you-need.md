# 1 · What you need to see reasoning (policies and settings)

Reasoning only becomes visible when **six layers** agree. If one is missing you get either nothing, or content where it should not be. Each layer lists the exact setting, where it lives in this repo, and how to check it.

```mermaid
flowchart LR
  M["1 · Model request<br/>ask for a summary"] --> A["2 · Agent code<br/>OTel GenAI semconv"]
  A -->|OTLP| C["3 · Collector<br/>privacy processors"]
  C -->|Entra + streaming| E["4 · Eventhouse<br/>update + security policies"]
  E --> G["5 · Gold tables<br/>snapshots → Lakehouse"]
  G --> V["6 · Fabric app / Data Agent<br/>reveal + instructions"]
```

## 1 · The model request: ask for a reasoning summary

Reasoning models do not return their reasoning unless you ask for it, and the token count comes back differently with each provider.

| Provider | Request setting | Where the summary comes back | Reasoning tokens |
|---|---|---|---|
| Azure OpenAI / OpenAI, **Responses API** (o-series, GPT-5) | `reasoning={"effort": "medium", "summary": "auto"}` | `output[]` items of `type: "reasoning"` → `summary[].text` | `usage.output_tokens_details.reasoning_tokens` |
| Anthropic Claude 4 (direct, Bedrock or Foundry) | `thinking={"type": "enabled", "budget_tokens": N}` | `content[]` blocks of `type: "thinking"` (a summary of the thinking) | Not reported separately: included in `output_tokens` |
| Google Gemini 2.5 (Vertex AI / Gemini API) | `thinking_config=ThinkingConfig(include_thoughts=True)` | `parts[]` with `thought: true` | `usage_metadata.thoughts_token_count` (**not** included in `candidates_token_count`) |

> **Only capture the summary.** Microsoft's Azure OpenAI documentation states that extracting raw reasoning through any method other than the reasoning summary parameter is not supported and may violate the Acceptable Use Policy. Treat summaries as model output, not as a faithful transcript of the model's internal process.

## 2 · The agent: OpenTelemetry GenAI semantic conventions

Use the [OpenTelemetry GenAI semantic conventions](https://github.com/open-telemetry/semantic-conventions-genai) (status: *development*). Three signals:

| Signal | Attribute or event | Default |
|---|---|---|
| **Reasoning tokens** | `gen_ai.usage.reasoning.output_tokens` on the `chat` span. It is **part of** `gen_ai.usage.output_tokens` and is billed at the output price. Also `gen_ai.request.reasoning.level` (`low`, `medium`, `high`). | Always on (no content) |
| **Reasoning summary** | Event **`gen_ai.client.inference.operation.details`** with `gen_ai.output.messages` = `[{"role":"assistant","parts":[{"type":"reasoning","content":"…"}]}]` (`ReasoningPart`). Emitted inside the `chat` span, so it carries the same TraceId and SpanId. | **Opt-in**: `GENAI_CAPTURE_REASONING=true` in this repo |
| **Decisions** | The span tree: `invoke_agent`, `chat`, `execute_tool` (+ MCP server), guardrail spans, delegations, and the outcome on the root span | Always on |

Two rules make the rest work:

- **Never put content on spans.** Spans go to everyone (dashboards, APM). Content travels only in the event, which can be routed apart.
- **Set the log body to the event name** (`gen_ai.client.inference.operation.details`). The collector and Eventhouse route by it.

Code: [`samples/python/reasoning_otel.py`](../samples/python/reasoning_otel.py), with mappers for the three providers. Details in [2 · Capture](02-capture.md).

## 3 · The OpenTelemetry Collector: privacy processors

File: [`collector/otelcol-reasoning.yaml`](../collector/otelcol-reasoning.yaml) (tested with `otelcol-contrib` 0.167.0).

| Processor | Pipeline | Effect |
|---|---|---|
| `attributes/protect` | traces | Deletes `gen_ai.input.messages`, `gen_ai.output.messages`, `gen_ai.system_instructions`, tool arguments, results and definitions from **every span**. |
| `attributes/protect_logs` with `exclude: {match_type: strict, log_bodies: ["gen_ai.client.inference.operation.details"]}` | logs | Same deletes on **every log except the reasoning event**. |
| `attributes/identity` | traces + logs | Hashes `enduser.id` and `user.name` and drops `user.email` everywhere, **including the reasoning event**. |
| `azure_data_explorer` exporter, `ingestion_type: managed`, `managed_identity_id` | all | Streaming ingestion into Eventhouse with Entra ID (no keys). Managed (streaming) ingestion is the only option behind a Fabric workspace private link. |

Verified end to end in this repo:
- the reasoning event keeps its summary;
- a normal log with `gen_ai.output.messages` loses it;
- a span with content loses it;
- `enduser.id` is hashed on both;
- `user.email` disappears.

## 4 · Eventhouse (KQL database): ingestion and security policies

Files: [`kql/01-landing.kql`](../kql/01-landing.kql) and [`kql/02-reasoning.kql`](../kql/02-reasoning.kql).

| Policy | Table | Why |
|---|---|---|
| `streamingingestion enable` | `OTELTraces`, `OTELLogs`, `OTELMetrics` | Seconds of latency. Required with a private link. |
| `retention softdelete = 7d` | `OTELLogs` | The raw event holds the summary in clear: keep the landing window short. |
| **`update`**: `OTELTraces` → `ExpandAgentSpans()` | `AgentSpans` | One typed row per span, with `ReasoningTokens`, `ReasoningLevel`, `Agent`, `Model`, `Tool` and `McpServer`. |
| **`update`**: `OTELLogs` → `ExpandAgentLogs()` (`where Body != "gen_ai.client.inference.operation.details"`) | `AgentLogs` | Application logs for everyone, **never** the reasoning event. |
| **`update`**: `OTELLogs` → `ExpandReasoningContent()` | `GenAIContentRestricted` | `mv-expand` of `gen_ai.output.messages` → only `parts` of `type == "reasoning"`, one row per part, keyed by TraceId and SpanId. |
| `retention softdelete = 30d` | `GenAIContentRestricted` | Content does not live long. |
| **`restricted_view_access true`** + `UnrestrictedViewer` role | `GenAIContentRestricted` | Only principals with **UnrestrictedViewer** can read it, **even Database Admins** (in Fabric that includes workspace Admins, Members and Contributors). Verified in a Fabric Eventhouse: a workspace admin gets `Forbidden` once the policy is on. Grant the role to a "reasoning readers" group and to the gold job identity. It is added on top of a database role. It cannot be combined with row-level security on the same table. |
| `Ingestor` role | database | For the collector's managed identity only. |

Use `.alter table … policy update` (full replace), **not** `.alter-merge`. `alter-merge` appends a new entry on every re-run, and each duplicate ingests every row once more (we learned this the hard way).

## 5 · Gold tables: snapshots for readers that are not KQL

File: [`kql/03-gold.kql`](../kql/03-gold.kql) and job [`gold/refresh_gold.py`](../gold/refresh_gold.py).

| Item | What |
|---|---|
| Functions | `ReasoningByAgent()`, `ReasoningRuns()` and `ReasoningSteps()`: cost (reasoning tokens × output price from `ModelPrices`), runs, and steps classified as **inbound / backend / outbound / on-error**. |
| `.set-or-append Gold_*` every 10 min | Append-only snapshots stamped with `RefreshedAt`. Readers take `max(RefreshedAt)`. 2-day retention. |
| Publish to the Lakehouse | Latest snapshot → native Delta table (`gold_reasoning*`) → SQL analytics endpoint → `refreshMetadata`, so the endpoint serves the new snapshot. |
| Identity | Database Admin + **UnrestrictedViewer** (it reads `GenAIContentRestricted`) + Contributor on the Lakehouse workspace. |
| Privacy | `Gold_ReasoningSteps.Content` carries summaries. In production write it to a Lakehouse protected by **OneLake security**, or drop the column for broad audiences. |

## 6 · Where people see it

| Surface | What is needed |
|---|---|
| **Fabric app** (Reasoning view) | A read-only SQL connector over the Lakehouse. Summaries are **hidden until "Reveal reasoning"**, per run, with a "GenAIContentRestricted · opt-in · 30 d" note. Revealed text is only sent to IQ while revealed. |
| **Data Agent** | Add the three `Gold_Reasoning*` tables **with their columns**. Add instructions: latest snapshot only; reasoning tokens are output tokens; use `WastedReasoningCostUsd`, not the general wasted cost; quote at most one short summary; never bulk-dump them. Add few-shot queries. See [5 · Data Agent](05-data-agent.md). |
| **Power BI / Fabric IQ** | The semantic model exposes cost and runs, **not** the summaries. |

## Optional: what Azure API Management adds (and what it cannot)

APIM is **not required**. If your model calls already go through APIM, it adds a second, gateway-side view:

| APIM feature | Gives you | Does not give you |
|---|---|---|
| [`llm-emit-token-metric`](https://learn.microsoft.com/azure/api-management/llm-emit-token-metric-policy) policy (inbound) | Token metrics to Application Insights with up to 5 custom dimensions. In preview it includes **reasoning/thinking** token categories. Works with OpenAI Chat/Responses, Anthropic Messages (v2 tiers) and Vertex AI. | Which agent decision caused the tokens |
| [LLM logging](https://learn.microsoft.com/azure/api-management/api-management-howto-llm-logs) (diagnostic setting *Logs related to generative AI gateway* + *Log LLM messages*) | `ApiManagementGatewayLlmLog` in Log Analytics: token usage and optionally prompts and completions (32 KB chunks) | Reasoning separated from the answer; tool calls that run inside the agent |
| `llm-token-limit` | Token quotas per consumer | — |

A minimal snippet is in [`apim/llm-token-metric.xml`](../apim/llm-token-metric.xml). The agent-side OpenTelemetry signals above stay the source of truth for reasoning: the gateway only sees HTTP, while the agent knows why it called the model.
