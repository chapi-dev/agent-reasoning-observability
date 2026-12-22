# Reasoning view (reference)

React code of the *Reasoning* view of a Fabric app built with the Rayfin universal app template. It shows one agent run as an API Management policy editor, with reasoning cost and summaries behind *Reveal reasoning*.

| File | What |
|---|---|
| `reasoning.ts` | Pure logic: KPIs from `gold_reasoning`, steps grouped by stage, run totals, policy XML (content masked unless revealed), the prompt for *Ask IQ about this trace* |
| `reasoning.spec.ts` | Vitest tests of that logic |
| `reasoning-view.tsx` | The view: KPI strip, share chart, run list, four-column policy editor, Code mode, reveal toggle, IQ |

It imports the template's building blocks (`@/components/ui/*`, `@/hooks/use-gold-query`, `@/lib/format`, `@/lib/iq`, the `gold` row types, `@microsoft/fabric-visuals`, `@microsoft/fabric-datagrid`), so copy it into an app built from the same template or adapt those imports. The data comes from the gold connector entities `gold_reasoning`, `gold_reasoning_traces` and `gold_reasoning_steps` ([docs/04](../../docs/04-fabric-app.md)).
