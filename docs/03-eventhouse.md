# 3 · Land it in a Fabric Eventhouse

## 1. Create the KQL database objects

In a Fabric Eventhouse KQL database, run the scripts in order. Use a KQL queryset and run each command block, or run them as one script with `.execute database script <| …`:

1. [`kql/01-landing.kql`](../kql/01-landing.kql): raw OpenTelemetry tables (the exporter's schema), retention and streaming ingestion.
2. [`kql/02-reasoning.kql`](../kql/02-reasoning.kql):
   - `AgentSpans` with `ReasoningTokens`;
   - `AgentLogs` (never the reasoning event);
   - `GenAIContentRestricted` and its update policies;
   - prices.
3. [`kql/03-gold.kql`](../kql/03-gold.kql): gold functions and the first snapshot.
4. [`kql/04-gateway.kql`](../kql/04-gateway.kql): the AI gateway (APIM) side. Landing tables for the two hubs, `GatewayLlmCalls`, gateway summaries into `GenAIContentRestricted`, and gateway gold. Its hubs are landed by [`collector/eventhub-reader.yaml`](../collector/eventhub-reader.yaml) ([6 · AI gateway](06-ai-gateway-apim.md)).
4. [`kql/04-gateway.kql`](../kql/04-gateway.kql): the AI gateway (APIM) side. Landing tables for the two hubs, `GatewayLlmCalls`, gateway summaries into `GenAIContentRestricted`, and gateway gold. Its hubs are landed by [`collector/eventhub-reader.yaml`](../collector/eventhub-reader.yaml) ([6 · AI gateway](06-ai-gateway-apim.md)).

All three validate with the official Kusto language service (syntax, semantics, and update-policy output schema = target table schema). The functions were run against a live Eventhouse with real agent telemetry.

## 2. Lock the content table

Replace the placeholders, then run:

```kusto
.add database ['<database>'] unrestrictedviewers ('aadgroup=<reasoning-readers-group-object-id>') 'Reasoning readers'
.add database ['<database>'] unrestrictedviewers ('aadapp=<gold-job-identity-client-id>;<tenant-id>') 'Gold refresh job'
.alter table GenAIContentRestricted policy restricted_view_access true
```

From now on even workspace admins get `Forbidden` on `GenAIContentRestricted` unless they are in the readers group.

## 3. Point the collector at it

```bash
export EVENTHOUSE_QUERY_URI=https://<id>.<region>.kusto.fabric.microsoft.com
export EVENTHOUSE_DATABASE=<database>
export MANAGED_IDENTITY_ID=<client id of a user-assigned identity>   # or "system"
otelcol-contrib --config=collector/otelcol-reasoning.yaml
```

Give that identity the **Ingestor** role:

```kusto
.add database ['<database>'] ingestors ('aadapp=<client-id>;<tenant-id>') 'OTel collector'
```

Run the collector next to the agent (sidecar), so the agent only talks to `127.0.0.1:4318`.

## 4. Check

```kusto
// tokens on spans
AgentSpans | where StartTime > ago(15m) and Operation == "chat"
| summarize calls = count(), reasoning_calls = countif(ReasoningTokens > 0), reasoning_tokens = sum(ReasoningTokens) by Model

// summaries only in the restricted table, joined to their span
GenAIContentRestricted | where Timestamp > ago(15m)
| join kind=inner (AgentSpans | where StartTime > ago(1h)) on TraceId, SpanId
| project Timestamp, Agent, Model, ReasoningTokens, Content

// never in AgentLogs (expect 0)
AgentLogs | where Timestamp > ago(15m) | where Body == "gen_ai.client.inference.operation.details" | count
```
