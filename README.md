# Agent reasoning observability on Microsoft Fabric

See **what your AI agents thought, what they decided and what that reasoning cost**, for any model and any cloud, with OpenTelemetry and Microsoft Fabric. Reasoning content stays opt-in and restricted.

![Fabric app: Reasoning view](media/01-app-reasoning-overview.png)

## Three signals

| Signal | Example | How |
|---|---|---|
| **Reasoning tokens and cost** | 704 reasoning tokens = $0.0031 on o4-mini; reasoning = 10 % of model cost | `gen_ai.usage.reasoning.output_tokens` on every `chat` span, priced at the output price |
| **Reasoning summaries** | *"Billing question. I need the last invoices, so plan: 1) call get_invoices on billing-mcp…"* | Opt-in event `gen_ai.client.inference.operation.details` (`ReasoningPart`), routed to a restricted table |
| **Decisions** | input guardrail → reasoning → tool on MCP server → data call → output guardrail → response | The span tree, laid out like an **API Management policy**: inbound, backend, outbound, on-error |

No API gateway is needed. APIM can add gateway-side token metrics (see [docs/01](docs/01-what-you-need.md#optional-what-azure-api-management-adds-and-what-it-cannot)), but only the agent knows why it called the model.

## Architecture

```mermaid
flowchart LR
  subgraph Agent["Agent (any cloud)"]
    SDK["Model call<br/>reasoning summary on"] --> OT["OpenTelemetry SDK<br/>GenAI semconv"]
  end
  OT -->|OTLP localhost| COL["OTel Collector<br/>delete content except reasoning event<br/>hash identities"]
  COL -->|"Entra ID · streaming"| RAW["Eventhouse<br/>OTELTraces · OTELLogs"]
  RAW -->|update policy| SP["AgentSpans<br/>ReasoningTokens"]
  RAW -->|update policy| GC["GenAIContentRestricted<br/>restricted view access · 30 d"]
  RAW -->|update policy, event excluded| AL["AgentLogs"]
  SP --> GOLD["Gold_Reasoning*<br/>snapshots every 10 min"]
  GC --> GOLD
  GOLD --> DA["Fabric Data Agent"]
  GOLD -->|Delta| LH["Lakehouse + SQL endpoint"] --> APP["Fabric app<br/>Reasoning view"]
```

## Start here

1. **[What you need to see reasoning: policies and settings](docs/01-what-you-need.md)**. The six layers (model request, agent, collector, Eventhouse policies, gold, readers), each with its exact settings.
2. [Capture reasoning in your agent](docs/02-capture.md): Python sample for Azure OpenAI / OpenAI, Claude and Gemini.
3. [Land it in a Fabric Eventhouse](docs/03-eventhouse.md): KQL scripts, security, collector.
4. [Show it in a Fabric app](docs/04-fabric-app.md): gold tables, Lakehouse, an APIM-style policy editor per run.
5. [Ask a Fabric Data Agent](docs/05-data-agent.md): instructions, few-shots, questions with charts.

| Policy view (reasoning revealed) | Same run as policy XML |
|---|---|
| ![revealed](media/03-app-policy-revealed.png) | ![code](media/04-app-policy-code.png) |

## Repository

| Path | What |
|---|---|
| [`samples/python`](samples/python) | `reasoning_otel.py` (provider mappers, span attributes, opt-in event), `demo.py` (one agent run, three reasoning models, no keys), tests |
| [`collector/otelcol-reasoning.yaml`](collector/otelcol-reasoning.yaml) | OTel Collector with the privacy processors and the Eventhouse exporter |
| [`kql/`](kql) | `01-landing` (raw tables), `02-reasoning` (typed tables, update policies, restricted table, prices), `03-gold` (functions and snapshots) |
| [`gold/refresh_gold.py`](gold/refresh_gold.py) | Scheduled job: snapshots → Delta in a Lakehouse → SQL endpoint sync |
| [`fabric/app`](fabric/app) | Reference React view and logic for the Reasoning view (Fabric app, Rayfin template) |
| [`fabric/data-agent`](fabric/data-agent) | Data Agent instructions and few-shot queries |
| [`apim/`](apim) | Optional `llm-emit-token-metric` policy |

## Privacy principles

- **Opt-in.** Summaries are captured only with `GENAI_CAPTURE_REASONING=true`. Tokens and decisions never carry content.
- **Summaries only.** Use the provider's reasoning-summary feature. Do not try to extract raw chain of thought.
- **Separated at the source.** Content never travels on spans. The collector strips it from every log except the one event, and hashes identities everywhere.
- **Restricted at rest.** `GenAIContentRestricted` has restricted view access: even workspace admins need `UnrestrictedViewer`. It keeps 30 days of retention, and the raw logs keep 7.
- **Hidden in the UI.** The app shows summaries only after *Reveal reasoning*, per run. The Data Agent quotes at most one.
- **Production.** Publish the steps table (`Content`) to a Lakehouse protected by OneLake security, or drop the column for broad audiences.

## Verified

- Python sample: tests pass on OpenTelemetry SDK 1.46.
- The demo runs end to end through `otelcol-contrib` 0.167.0 with this collector config. Content is removed from spans and normal logs and kept on the reasoning event; identities are hashed.
- The KQL validates with the Kusto language service. The functions and every query in the docs ran against a live Fabric Eventhouse with multi-cloud agent telemetry.
- `restricted_view_access` was checked in Fabric: a workspace admin gets `Forbidden`.
- `refresh_gold.py` published to a live Lakehouse and synced its SQL endpoint.
- The screenshots come from a working deployment with synthetic agents. Identifiers are removed.

## License

[MIT](LICENSE)
