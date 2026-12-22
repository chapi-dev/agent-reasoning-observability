# Agent reasoning observability on Microsoft Fabric

See **what your AI agents thought, what they decided and what that reasoning cost**, for any model and any cloud, with an **AI gateway (Azure API Management)**, OpenTelemetry and Microsoft Fabric. Reasoning content stays opt-in and restricted.

![Fabric app: Reasoning view](media/01-app-reasoning-overview.png)

## Every model call goes through the AI gateway

Agents never call models directly: they call **Azure API Management** as an AI gateway. It handles keyless access, token limits per agent, load balancing and token metrics. With **one line in its policy** (`<include-fragment fragment-id="reasoning-telemetry" />`) it logs every call's **reasoning tokens** and, opt-in, the **reasoning summary** to Fabric, including calls from agents nobody instrumented. The agent's OpenTelemetry adds what only the agent knows: **why** it called the model. The W3C trace id joins both.

| Signal | From the gateway (APIM) | From the agent (OpenTelemetry) |
|---|---|---|
| **Reasoning tokens and cost** | `usage.output_tokens_details.reasoning_tokens` of every call, per agent subscription, plus the native `llm-emit-token-metric` *Completion Reasoning Tokens* | `gen_ai.usage.reasoning.output_tokens` on every `chat` span |
| **Reasoning summaries** | `reasoning.summary` items of the Responses API, posted to a separate hub, restricted table | Opt-in event `gen_ai.client.inference.operation.details` (`ReasoningPart`), restricted table |
| **Decisions** | — (it only sees HTTP) | The span tree, laid out like an **API Management policy**: inbound, backend, outbound, on-error |

## Architecture

```mermaid
flowchart LR
  subgraph Agent["Agent (any cloud)"]
    OT["OpenTelemetry SDK<br/>GenAI semconv"]
  end
  Agent -->|"api-key per agent · traceparent<br/>x-agent-name · x-agent-span-id"| APIM["Azure API Management<br/>AI gateway<br/>+ include-fragment reasoning-telemetry"]
  APIM -->|managed identity| MODEL["Azure OpenAI / Foundry<br/>reasoning models"]
  APIM -->|"send-one-way-request · managed identity"| EH["Event Hubs<br/>apim-llm · apim-reasoning<br/>firewall: gateway IP only"]
  EH -->|Entra-only reader| RAW
  OT -->|OTLP localhost| COL["OTel Collector<br/>delete content except reasoning event<br/>hash identities"]
  COL -->|"Entra ID · streaming"| RAW["Eventhouse"]
  RAW -->|update policies| SP["AgentSpans · GatewayLlmCalls<br/>reasoning tokens"]
  RAW -->|update policies| GC["GenAIContentRestricted<br/>agent + gateway summaries<br/>restricted view access · 30 d"]
  SP --> GOLD["Gold_Reasoning* · Gold_Gateway*<br/>snapshots every 10 min"]
  GC --> GOLD
  GOLD --> DA["Fabric Data Agent"]
  GOLD -->|Delta| LH["Lakehouse + SQL endpoint"] --> APP["Fabric app<br/>Reasoning view"]
```

## Start here

1. **[What you need to see reasoning: policies and settings](docs/01-what-you-need.md)**. The seven layers (model request, AI gateway, agent, collector, Eventhouse policies, gold, readers), each with its exact settings.
2. **[Route every model call through the AI gateway (APIM)](docs/06-ai-gateway-apim.md)**: the policy fragment, how agents call it, private delivery to Fabric, the join with agent traces. The policy itself, line by line: **[7 · The APIM policy explained](docs/07-apim-policy-explained.md)**.
3. [Capture reasoning in your agent](docs/02-capture.md): Python sample for Azure OpenAI / OpenAI, Claude and Gemini.
4. [Land it in a Fabric Eventhouse](docs/03-eventhouse.md): KQL scripts, security, collector.
5. [Show it in a Fabric app](docs/04-fabric-app.md): gold tables, Lakehouse, an APIM-style policy editor per run.
6. [Ask a Fabric Data Agent](docs/05-data-agent.md): instructions, few-shots, questions with charts.

| Policy view (reasoning revealed) | Same run as policy XML |
|---|---|
| ![revealed](media/03-app-policy-revealed.png) | ![code](media/04-app-policy-code.png) |

## Repository

| Path | What |
|---|---|
| [`apim/`](apim) | **AI gateway**: policy fragment `reasoning-telemetry` (tokens + opt-in summaries to Event Hubs with managed identity) and an example API policy with the one-line include |
| [`samples/python`](samples/python) | `reasoning_otel.py` (provider mappers, span attributes, opt-in event), `demo.py` (one agent run, three reasoning models, no keys), `gateway_call.py` (an agent calling a reasoning model through APIM with trace headers), tests |
| [`collector/`](collector) | `otelcol-reasoning.yaml` (agent-side collector with the privacy processors) and `eventhub-reader.yaml` (Entra-only reader of the gateway hubs) |
| [`kql/`](kql) | `01-landing` (raw tables), `02-reasoning` (typed tables, update policies, restricted table, prices), `03-gold` (functions and snapshots), `04-gateway` (gateway calls, gateway summaries, gateway gold) |
| [`gold/refresh_gold.py`](gold/refresh_gold.py) | Scheduled job: snapshots → Delta in a Lakehouse → SQL endpoint sync |
| [`fabric/app`](fabric/app) | Reference React view and logic for the Reasoning view (Fabric app, Rayfin template) |
| [`fabric/data-agent`](fabric/data-agent) | Data Agent instructions and few-shot queries |

## Privacy principles

- **Opt-in.** Summaries are captured only with `GENAI_CAPTURE_REASONING=true` (agent) or the named value `capture-reasoning = true` (gateway). Tokens and decisions never carry content.
- **Summaries only.** Use the provider's reasoning-summary feature. Do not try to extract raw chain of thought.
- **Separated at the source.** Content never travels on spans. The collector strips it from every log except the one event, and hashes identities everywhere.
- **Keyless and closed network.** The gateway calls models and Event Hubs with its managed identity. The Event Hubs firewall denies everything except the gateway's IP; the private endpoint and trusted services stay on, and the Fabric-side reader uses Entra ID.
- **Restricted at rest.** `GenAIContentRestricted` has restricted view access: even workspace admins need `UnrestrictedViewer`. It keeps 30 days of retention, and the raw logs keep 7.
- **Hidden in the UI.** The app shows summaries only after *Reveal reasoning*, per run. The Data Agent quotes at most one.
- **Production.** Publish the steps table (`Content`) to a Lakehouse protected by OneLake security, or drop the column for broad audiences.

## Verified

- Python sample: tests pass on OpenTelemetry SDK 1.46.
- The demo runs end to end through `otelcol-contrib` 0.167.0 with this collector config. Content is removed from spans and normal logs and kept on the reasoning event; identities are hashed.
- The KQL validates with the Kusto language service. The functions and every query in the docs ran against a live Fabric Eventhouse with multi-cloud agent telemetry.
- `restricted_view_access` was checked in Fabric: a workspace admin gets `Forbidden`.
- AI gateway on a real API Management in front of Azure OpenAI (gpt-5.4-mini, Responses API):
  - The fragment was checked with an APIM debug trace.
  - 60+ calls from three agents landed in `GatewayLlmCalls` and `GenAIContentRestricted` through the private Event Hubs and the Entra-only reader.
  - The agent's chat span and the gateway record joined on TraceId and span id.
  - The Fabric Data Agent answered gateway questions from `Gold_GatewayReasoning`.
- `refresh_gold.py` published to a live Lakehouse and synced its SQL endpoint.
- The screenshots come from a working deployment with synthetic agents. Identifiers are removed.

## License

[MIT](LICENSE)
