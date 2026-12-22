# 4 · Show it in a Fabric app

![Reasoning view](../media/01-app-reasoning-overview.png)

## Why a gold layer

Fabric apps (AppBackend, built with the Rayfin universal app template) read data through connectors. KQL is not an app data source, so the reasoning insights are published as Delta tables in a Lakehouse, and the app reads them through its SQL analytics endpoint.

```mermaid
flowchart LR
  F["Gold functions<br/>(kql/03-gold.kql)"] -->|".set-or-append every 10 min"| T["Gold_* snapshots<br/>(Eventhouse, 2 d)"]
  T -->|"latest snapshot → Delta (overwrite)"| L["Lakehouse<br/>gold_reasoning*"]
  L -->|"refreshMetadata"| S["SQL analytics endpoint"]
  S -->|"read-only SQL connector"| A["Fabric app · Reasoning view"]
  T --> D["Data Agent"]
```

## Run the refresh job

[`gold/refresh_gold.py`](../gold/refresh_gold.py) does the three steps:
1. snapshot;
2. publish to Delta with `deltalake`;
3. sync the SQL endpoint.

It was tested against a live Eventhouse and Lakehouse.

```bash
pip install -r gold/requirements.txt
python gold/refresh_gold.py --cluster https://<id>.<region>.kusto.fabric.microsoft.com --database <db> \
  --lakehouse-uri abfss://<workspace id>@onelake.dfs.fabric.microsoft.com/<lakehouse id> \
  --sql-endpoint <workspace id>/<sql endpoint id>
```

Schedule it every 10 minutes with a managed identity: a container job, an Azure Function, or a scheduled Fabric notebook. Grants:
- Admin + UnrestrictedViewer on the KQL database;
- Contributor on the Lakehouse workspace.

> **Sync the SQL endpoint.** Without `refreshMetadata` the endpoint can keep serving an old snapshot, or go cold, and the app times out.

## The view: an API Management policy editor for one agent run

The reference implementation is in [`fabric/app`](../fabric/app):
- `reasoning.ts`: grouping by stage, totals, policy XML and the prompt for IQ;
- `reasoning-view.tsx`: the React view;
- `reasoning.spec.ts`: tests.

It is written for the Rayfin universal app template, whose `@/components`, `@/hooks` and `@/lib` it imports. Adapt those imports to your app.

| Area | Source | What it shows |
|---|---|---|
| KPIs | `gold_reasoning` | Reasoning tokens, reasoning cost and its share of model cost, reasoning wasted on unresolved turns, top reasoning agent |
| Share chart and table | `gold_reasoning` | Reasoning vs other model cost per agent and model; average and p95 tokens per call |
| Run list | `gold_reasoning_traces` | Newest first, search, agent filter, lock icon when a summary was captured |
| Policy editor | `gold_reasoning_steps` | Four columns: **Inbound processing** (request, input guardrail, entry agent), **Backend** (models, reasoning in purple, tools + MCP server, data calls, delegations), **Outbound processing** (output guardrail, response, evaluations), **On error**. Each block shows duration, tokens and cost. |
| Reveal reasoning | `gold_reasoning_steps.Content` | Hidden by default, per run. Note "GenAIContentRestricted · opt-in · 30 d". |
| Code | same rows | The run as policy-like XML, content masked unless revealed |
| Ask IQ about this trace | Data Agent | "Why this much reasoning, and was it worth it?" Revealed summaries are shared only while revealed. |

| Hidden (default) | Revealed | Code |
|---|---|---|
| ![hidden](../media/02-app-policy-hidden.png) | ![revealed](../media/03-app-policy-revealed.png) | ![code](../media/04-app-policy-code.png) |

### How a run becomes a policy

`ReasoningSteps()` keeps one block per decision. It drops transport spans (MCP `tools/call`, A2A HTTP, the guardrail's call to the safety service) and classifies the rest:

| Stage | Step types |
|---|---|
| inbound | `request` (root server span), `guardrail` (stage input), `agent` (the entry agent's `invoke_agent`) |
| backend | `model`, `reasoning` (chat with reasoning tokens > 0), `tool` (with its MCP server), `data`, `delegate`, delegated `agent` |
| outbound | `guardrail` (stage output), `response` |
| on-error | one `error` step per failed span |
