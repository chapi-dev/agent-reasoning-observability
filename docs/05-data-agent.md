# 5 · Ask a Fabric Data Agent

![Data Agent answering a reasoning-cost question](../media/05-data-agent.png)

A Fabric Data Agent over the Eventhouse answers in plain English and, in the Fabric portal, draws charts. Three things make its answers about reasoning correct.

## 1. Add the tables with their columns

Add the KQL database as a source and select `Gold_Reasoning`, `Gold_ReasoningTraces`, `Gold_ReasoningSteps`, `Gold_GatewayReasoning` and `Gold_GatewayCalls` (plus `AgentSpans` and `GatewayLlmCalls` for detail). When you build the agent through the API, each table element must list its columns. With bare table names the agent answers without data.

Do **not** add `GenAIContentRestricted`. The agent queries with the user's identity, and restricted view access would deny it anyway.

## 2. Instructions

Paste [`fabric/data-agent/instructions.md`](../fabric/data-agent/instructions.md). The parts that matter:
- read only the latest snapshot;
- reasoning tokens are output tokens;
- use `WastedReasoningCostUsd`, not the general wasted cost;
- quote at most one short summary, and never dump summaries in bulk.

## 3. Example queries (few-shots)

[`fabric/data-agent/fewshots.json`](../fabric/data-agent/fewshots.json) holds question → KQL pairs for cost per agent and model, the latest run's steps, the most expensive runs, and reasoning through the AI gateway.

## Questions to try

- *Show a bar chart of reasoning cost (USD) by agent and model for the last 24 hours, and tell me which agent wastes the most reasoning on unresolved turns.*
- *Which runs spent the most on reasoning in the last 6 hours, and did they resolve?*
- *Why did the agent call those tools in its latest reasoning run?* (It explains it from the policy steps.)
- *What share of our model cost is reasoning, per model?*
- *How much reasoning goes through the AI gateway (APIM) per agent and model, and what does it cost?* In testing it answered per agent, with calls, reasoning tokens, cost, share of model cost, latency and how many calls had a captured summary.

> Like any LLM-generated answer, check the numbers. In testing the agent sometimes picked a general "wasted cost" column for a reasoning question. The explicit instruction above reduces this, and the few-shots anchor the right columns.
