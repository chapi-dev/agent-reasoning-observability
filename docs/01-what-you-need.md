# 1 · What you need to see reasoning (policies and settings)

Reasoning only becomes visible when **seven layers** agree. If one is missing you get either nothing, or content where it should not be. Each layer lists the exact setting, where it lives in this repo, and how to check it.

```mermaid
flowchart LR
  A["3 · Agent code<br/>OTel GenAI semconv"] -->|"1 · model request<br/>reasoning summary on"| GW["2 · AI gateway (APIM)<br/>one-line policy fragment"]
  GW --> MODEL["Reasoning model"]
  GW -->|Event Hubs · managed identity| E
  A -->|OTLP| C["4 · Collector<br/>privacy processors"]
  C -->|Entra + streaming| E["5 · Eventhouse<br/>update + security policies"]
  E --> G["6 · Gold tables<br/>snapshots → Lakehouse"]
  G --> V["7 · Fabric app / Data Agent<br/>reveal + instructions"]
```

## 1 · The model request: ask for a reasoning summary

Reasoning models do not return their reasoning unless you ask for it, and the token count comes back differently with each provider.

| Provider | Request setting | Where the summary comes back | Reasoning tokens |
|---|---|---|---|
| Azure OpenAI / OpenAI, **Responses API** (o-series, GPT-5) | `reasoning={"effort": "medium", "summary": "auto"}` | `output[]` items of `type: "reasoning"` → `summary[].text` | `usage.output_tokens_details.reasoning_tokens` |
| Anthropic Claude 4 (direct, Bedrock or Foundry) | `thinking={"type": "enabled", "budget_tokens": N}` | `content[]` blocks of `type: "thinking"` (a summary of the thinking) | Not reported separately: included in `output_tokens` |
| Google Gemini 2.5 (Vertex AI / Gemini API) | `thinking_config=ThinkingConfig(include_thoughts=True)` | `parts[]` with `thought: true` | `usage_metadata.thoughts_token_count` (**not** included in `candidates_token_count`) |

> **Only capture the summary.** Microsoft's Azure OpenAI documentation states that extracting raw reasoning through any method other than the reasoning summary parameter is not supported and may violate the Acceptable Use Policy. Treat summaries as model output, not as a faithful transcript of the model's internal process.

## 2 · The AI gateway: every model call goes through Azure API Management

Agents call the gateway, never the model. Full guide: [6 · AI gateway](06-ai-gateway-apim.md).

| Setting | Where | Effect on reasoning |
|---|---|---|
| `authentication-managed-identity` → model | API policy, inbound | No model keys in agents |
| `llm-token-limit` per subscription (one subscription per agent) | inbound | Caps reasoning, which counts as output tokens |
| `llm-emit-token-metric` | inbound | Application Insights metric *Completion Reasoning Tokens* per agent |
| **`<include-fragment fragment-id="reasoning-telemetry" />`** | outbound | Posts every call's usage (input, output, **reasoning**, cached tokens, effort, model, agent, trace ids) to hub `apim-llm`. With `capture-reasoning = true` it also posts the reasoning summary to hub `apim-reasoning`. |
| Named values `eventhub-namespace`, `capture-reasoning` | API Management | Destination and the opt-in switch |
| **Azure Event Hubs Data Sender** for the gateway's managed identity | the two hubs | Keyless delivery with `send-one-way-request` |
| Event Hubs firewall: **selected networks, Deny, the gateway IP only, trusted services on, private endpoint kept** | namespace | The trusted-service exception does not apply with public access *Disabled*, and the `log-to-eventhub` logger is not covered by it |
| Agent headers `api-key`, `x-agent-name`, `traceparent`, `x-agent-span-id` | agent | Per-agent limits and metrics. The trace join to the agent's `chat` span: APIM rewrites the traceparent parent id, so the span id travels apart. |

## 3 · The agent: OpenTelemetry GenAI semantic conventions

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

## 4 · The OpenTelemetry Collector: privacy processors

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

## 5 · Eventhouse (KQL database): ingestion and security policies

Files: [`kql/01-landing.kql`](../kql/01-landing.kql), [`kql/02-reasoning.kql`](../kql/02-reasoning.kql) and, for the gateway, [`kql/04-gateway.kql`](../kql/04-gateway.kql) (`GatewayLlmCalls` and a second update-policy source for `GenAIContentRestricted`).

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

## 6 · Gold tables: snapshots for readers that are not KQL

File: [`kql/03-gold.kql`](../kql/03-gold.kql) and job [`gold/refresh_gold.py`](../gold/refresh_gold.py).

| Item | What |
|---|---|
| Functions | `ReasoningByAgent()`, `ReasoningRuns()` and `ReasoningSteps()`: cost (reasoning tokens × output price from `ModelPrices`), runs, and steps classified as **inbound / backend / outbound / on-error**. |
| `.set-or-append Gold_*` every 10 min | Append-only snapshots stamped with `RefreshedAt`. Readers take `max(RefreshedAt)`. 2-day retention. |
| Publish to the Lakehouse | Latest snapshot → native Delta table (`gold_reasoning*`) → SQL analytics endpoint → `refreshMetadata`, so the endpoint serves the new snapshot. |
| Identity | Database Admin + **UnrestrictedViewer** (it reads `GenAIContentRestricted`) + Contributor on the Lakehouse workspace. |
| Privacy | `Gold_ReasoningSteps.Content` carries summaries. In production write it to a Lakehouse protected by **OneLake security**, or drop the column for broad audiences. |

## 7 · Where people see it

| Surface | What is needed |
|---|---|
| **Fabric app** (Reasoning view) | A read-only SQL connector over the Lakehouse. Summaries are **hidden until "Reveal reasoning"**, per run, with a "GenAIContentRestricted · opt-in · 30 d" note. Revealed text is only sent to IQ while revealed. |
| **Data Agent** | Add the three `Gold_Reasoning*` tables **with their columns**. Add instructions: latest snapshot only; reasoning tokens are output tokens; use `WastedReasoningCostUsd`, not the general wasted cost; quote at most one short summary; never bulk-dump them. Add few-shot queries. See [5 · Data Agent](05-data-agent.md). |
| **Power BI / Fabric IQ** | The semantic model exposes cost and runs, **not** the summaries. |

## Gateway and agent: why both

The gateway sees **every** model call, including calls from agents nobody instrumented, and enforces limits on them. The agent knows **why** it called the model: the guardrail, the tool and MCP server, the delegation, the outcome. In the Fabric app the agent run is laid out like an API Management policy; the gateway's own view sits next to it. Both join on the W3C trace id. Details and the troubleshooting trace are in [6 · AI gateway](06-ai-gateway-apim.md).
