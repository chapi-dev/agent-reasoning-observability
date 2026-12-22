# 6 · Route every model call through an AI gateway (Azure API Management)

In an enterprise, agents should **not call models directly**. They call an AI gateway: Azure API Management in front of Azure OpenAI / Foundry (and other providers). The gateway is the one place where every model call, from every agent, framework and cloud, is authenticated, limited, balanced and **observed**. That makes it the natural second source of reasoning telemetry, next to the agent's OpenTelemetry.

```mermaid
flowchart LR
  A1["Agent A<br/>(any framework)"] -->|"api-key per agent<br/>traceparent · x-agent-name"| G
  A2["Agent B"] --> G
  A3["Agent C (other cloud)"] --> G
  subgraph G["Azure API Management · AI gateway"]
    direction TB
    IN["inbound: managed identity · llm-token-limit · llm-emit-token-metric · backend pool"]
    OUT["outbound: include-fragment reasoning-telemetry"]
  end
  G -->|managed identity| M["Azure OpenAI / Foundry<br/>reasoning models"]
  OUT -->|"send-one-way-request · managed identity"| EH1["Event Hubs apim-llm<br/>tokens incl. reasoning"]
  OUT -->|"opt-in"| EH2["Event Hubs apim-reasoning<br/>summaries"]
  EH1 --> R["Entra-only reader"] --> GL["GatewayLlmCalls"]
  EH2 --> R --> GC["GenAIContentRestricted<br/>(restricted)"]
  G -.->|"token metrics"| AI["Application Insights"]
```

## What the gateway adds, and what only the agent knows

| | AI gateway (APIM) | Agent (OpenTelemetry) |
|---|---|---|
| Sees **every** model call, including agents nobody instrumented | ✅ | ❌ |
| Reasoning tokens per call, per agent, per subscription | ✅ (`usage.*.reasoning_tokens`, native metric) | ✅ |
| Reasoning summary | ✅ if the caller requested `reasoning.summary` (Responses API) | ✅ |
| Keyless access, token limits, load balancing, content safety | ✅ | ❌ |
| **Why** the model was called: guardrails, tools, MCP servers, delegations | ❌ (it only sees HTTP) | ✅ |
| Outcome of the conversation | ❌ | ✅ |

Use both. The agent sends its W3C **`traceparent`** (TraceId) and its `chat` span id (`x-agent-span-id`) with each call, so the gateway record joins the exact `chat` span. Verified: same TraceId, `ParentSpanId` = agent span, and the gateway summary hangs off it.

## 1. The gateway policy: one extra line

Start from a usual AI gateway policy ([`apim/ai-gateway-policy.xml`](../apim/ai-gateway-policy.xml)) and add **one line** to `outbound`:

```xml
<outbound>
  <base />
  <include-fragment fragment-id="reasoning-telemetry" />
</outbound>
```

| Policy | Section | What it does for reasoning |
|---|---|---|
| `authentication-managed-identity` | inbound | The gateway calls the model with its own identity: no model keys in agents. |
| `llm-token-limit` (counter per subscription) | inbound | Caps tokens per agent; **reasoning tokens count as output**. |
| `llm-emit-token-metric` | inbound | Token metrics to Application Insights. In a trace of a real call it emitted **`Completion Reasoning Tokens`** and `azure.ai_gateway.client.token.usage` with `gen_ai.token.type = output_tokens_details.reasoning_tokens`. |
| `set-backend-service` (pool) | inbound | Balancing and failover. Deploy the reasoning model in **every** pool member. |
| **`include-fragment reasoning-telemetry`** | outbound | The two events below. |

### The fragment

[`apim/reasoning-telemetry.fragment.xml`](../apim/reasoning-telemetry.fragment.xml) (explained line by line in [7 · The APIM policy explained](07-apim-policy-explained.md)) runs on every successful, non-streaming JSON response.

1. It parses the body once (`preserveContent: true`, so the client still gets it).
2. It posts a **usage event** to hub `apim-llm`:

   ```json
   {"time":"…","gateway":"…azure-api.net","region":"…","requestId":"…","traceparent":"00-<trace>-<span>-01",
    "agentSpanId":"<16 hex>","agent":"care-orchestrator","subscription":"agent care-orchestrator","api":"ai-gateway","operation":"/openai/v1/responses",
    "model":"gpt-5.4-mini-2026-03-17","deployment":"reasoning-mini","reasoningEffort":"medium","status":200,"durationMs":3248,
    "inputTokens":26,"outputTokens":584,"reasoningTokens":170,"cachedTokens":0}
   ```

   - `model` comes from the `x-ms-served-model` response header (priceable).
   - `deployment` comes from the body.
   - Reasoning tokens come from `output_tokens_details` (Responses) or `completion_tokens_details` (Chat Completions).
3. Only if the named value **`capture-reasoning` = `true`**, and the response carries reasoning summaries, it posts a **reasoning event** to hub `apim-reasoning`: the same keys plus `parts: [{"type":"reasoning","content":"…"}]`, in the OpenTelemetry `ReasoningPart` shape.

Streaming responses are not parsed. For them, `llm-emit-token-metric` still counts tokens.

### Delivery: `send-one-way-request` with managed identity, not `log-to-eventhub`

The fragment posts to the Event Hubs REST API (`https://<namespace>.servicebus.windows.net/<hub>/messages`) with `send-one-way-request` (fire-and-forget, no latency for the caller) and `authentication-managed-identity resource="https://eventhubs.azure.net"`. The gateway identity needs **Azure Event Hubs Data Sender** on the two hubs.

Why not the `log-to-eventhub` logger? Tested on a namespace without public access: the policy reported *"successfully processed"*, yet **no message arrived**. API Management is a trusted Microsoft service for Event Hubs *send-request*, not for the logger channel. Use `log-to-eventhub` only if the namespace accepts the gateway's network path.

### Network: keep Event Hubs closed

| Setting | Value | Why |
|---|---|---|
| Public network access | **Enabled, selected networks** (not *Disabled*) | The trusted-services exception only applies in "selected networks" mode. With *Disabled*, the gateway's requests are rejected at namespace level (`UserErrors`). |
| Default action | **Deny** | — |
| IP rules | **only the gateway's public IP(s)** | Event Hubs refuses *Deny* with zero rules. With an internal (VNet-injected) gateway, use a private endpoint instead. |
| Trusted Microsoft services | **On** | — |
| Private endpoint | **Kept** | The Fabric-side reader keeps using it. |
| Auth | Entra ID only (Data Sender for the gateway, Data Receiver for the reader) | No SAS keys anywhere. |

## 2. How agents call the gateway

| Item | Value |
|---|---|
| Base URL | `https://<gateway>.azure-api.net/<api path>` (here `/openai/v1/responses` and `/openai/deployments/<deployment>/chat/completions`) |
| Auth | One **APIM subscription per agent** (`api-key` header). The token limit and the metrics are per agent. |
| `x-agent-name` | The agent name. It goes into the metric dimension and the logs. |
| `traceparent` | Inject it from the current OpenTelemetry context **inside the `chat` span**. The gateway record gets the agent's **TraceId**. |
| `x-agent-span-id` | The `chat` span id. API Management's own W3C correlation **rewrites the traceparent parent id before any policy runs**, so the span id travels in its own header. The gateway record's `ParentSpanId` is then the agent's `chat` span. |
| Body | Responses API with `"reasoning": {"effort": "medium", "summary": "auto"}` to get summaries |

Example: [`samples/python/gateway_call.py`](../samples/python/gateway_call.py).

## 3. Land it in Fabric

1. **Ingest the two hubs.**
   - Fabric Eventstream with an Event Hubs source works if its authentication options and your network allow it.
   - If local (SAS) auth is disabled by policy, or the namespace is private, use the **Entra-only reader** [`collector/eventhub-reader.yaml`](../collector/eventhub-reader.yaml): an OpenTelemetry Collector with the `azure_event_hub` receiver and the `azure_data_explorer` exporter, both with a managed identity.
2. **Run [`kql/04-gateway.kql`](../kql/04-gateway.kql).**
   - Landing tables, `GatewayLlmCalls` (update policy), and the second source for `GenAIContentRestricted`. Gateway summaries are keyed to the agent's chat span, with `Service = "apim:<gateway>"`.
   - The gold functions `GatewayReasoning()` and `GatewayCalls()` and their snapshots (`Gold_GatewayReasoning`, `Gold_GatewayCalls`).
3. Add `Gold_Gateway*` to the refresh job (it picks up every `.set-or-append` in the file you point it to), the Fabric app connector and the Data Agent.

### Check

```kusto
// every call through the gateway, with reasoning tokens
GatewayLlmCalls | where Timestamp > ago(1h)
| summarize calls = count(), reasoning_tokens = sum(ReasoningTokens) by Agent, Model, ReasoningEffort

// gateway-captured summaries (restricted table), joined to the call
GenAIContentRestricted | where Timestamp > ago(1h) and Service startswith "apim:"
| join kind=inner (GatewayLlmCalls | where Timestamp > ago(1h)) on $left.TraceId == $right.TraceId, $left.SpanId == $right.ParentSpanId
| project Timestamp, Agent, Model, ReasoningTokens, Content

// the same model call seen by the agent and by the gateway
AgentSpans | where StartTime > ago(1h) and Operation == "chat"
| join kind=inner (GatewayLlmCalls | where Timestamp > ago(1h)) on $left.TraceId == $right.TraceId, $left.SpanId == $right.ParentSpanId
| project StartTime, Agent, Model, AgentReasoningTokens = ReasoningTokens, GatewayReasoningTokens = ReasoningTokens1, Gateway, DurationMs, DurationMs1
```

## 4. Troubleshoot with an APIM trace

Get debug credentials (`POST …/gateways/managed/listDebugCredentials`, purpose `tracing`), call the API with the `Apim-Debug-Authorization` header, then read the trace (`POST …/gateways/managed/listTrace` with the `Apim-Trace-Id` response header). For a working setup the trace shows:
- *Entering policy fragment 'reasoning-telemetry'*;
- the parsed usage and summary;
- *Obtaining managed identity token … for https://eventhubs.azure.net … succeeded*;
- *One way request was successfully send to …/apim-llm/messages* (and `/apim-reasoning`).

If messages still do not arrive, look at the namespace's `UserErrors` metric: that is the network rule.
