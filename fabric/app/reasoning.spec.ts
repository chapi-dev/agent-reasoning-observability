import { describe, expect, it } from 'vitest';

import type { ReasoningRow, ReasoningStepRow, ReasoningTraceRow } from './gold';
import { iqAboutTrace, policyXml, stepsByStage, summarize } from './reasoning';

const trace: ReasoningTraceRow = {
  traceId: 't1',
  agent: 'netops-gemini',
  taskOutcome: 'failed',
  durationMs: 15187,
  costUsd: 0.01073,
  reasoningCostUsd: 0.00847,
  reasoningTokens: 847,
};

const steps: ReasoningStepRow[] = [
  { traceId: 't1', seq: 4, stage: 'backend', stepType: 'reasoning', stepName: 'gemini-2.5-pro', model: 'gemini-2.5-pro', reasoningTokens: 847, reasoningCostUsd: 0.00847, ok: true, content: 'Check <alarms> before "diagnostics".' },
  { traceId: 't1', seq: 2, stage: 'inbound', stepType: 'guardrail', stepName: 'guardrail.input', detail: 'allow / none', ok: true },
  { traceId: 't1', seq: 7, stage: 'backend', stepType: 'tool', stepName: 'query_alarms', tool: 'query_alarms', mcpServer: 'netops-mcp', ok: 'false', errorType: 'tool_error' },
  { traceId: 't1', seq: 9, stage: 'on-error', stepType: 'error', stepName: 'execute_tool query_alarms', ok: false, errorType: 'tool_error' },
  { traceId: 'other', seq: 1, stage: 'inbound', stepType: 'request', stepName: 'POST /x' },
];

describe('reasoning policy', () => {
  it('groups one run into policy sections in execution order', () => {
    const s = stepsByStage(steps, 't1');
    expect(s.inbound.map((x) => x.name)).toEqual(['guardrail.input']);
    expect(s.backend.map((x) => x.seq)).toEqual([4, 7]);
    expect(s.backend[1].ok).toBe(false);
    expect(s['on-error']).toHaveLength(1);
    expect(s.outbound).toEqual([]);
  });

  it('masks reasoning summaries in the policy code until revealed, and escapes them when shown', () => {
    const s = stepsByStage(steps, 't1');
    const hidden = policyXml(trace, s, false);
    expect(hidden).toContain('<reasoning name="gemini-2.5-pro" reasoning-tokens="847" reasoning-cost-usd="0.00847">');
    expect(hidden).toContain('reasoning summary masked');
    expect(hidden).not.toContain('alarms&gt;');
    expect(hidden).toContain('<tool name="query_alarms" mcp="netops-mcp" ok="false" error="tool_error" />');
    expect(hidden).toContain('<outbound />');

    const shown = policyXml(trace, s, true);
    expect(shown).toContain('Check &lt;alarms&gt; before &quot;diagnostics&quot;.');
  });

  it('only shares reasoning text with IQ when it is revealed', () => {
    const s = stepsByStage(steps, 't1');
    const hidden = iqAboutTrace(trace, s, false);
    expect(hidden.question).toContain('847 reasoning tokens');
    expect(hidden.question).toContain('79%');
    expect(hidden.context).not.toContain('Check <alarms>');
    expect(iqAboutTrace(trace, s, true).context).toContain('summary: Check <alarms>');
  });

  it('summarises reasoning spend and picks the top agent by reasoning cost', () => {
    const rows: ReasoningRow[] = [
      { agent: 'hr', model: 'gpt-4.1-mini', reasoningTokens: 0, reasoningCostUsd: 0, costUsd: 0.3 },
      { agent: 'hr', model: 'o4-mini', reasoningTokens: 23634, reasoningCostUsd: 0.104, costUsd: 0.4337 },
      { agent: 'netops', model: 'gemini-2.5-pro', reasoningTokens: 200275, reasoningCostUsd: 2.0028, costUsd: 5.14, wastedReasoningCostUsd: 0.1172 },
    ];
    const s = summarize(rows);
    expect(s.reasoningTokens).toBe(223909);
    expect(s.reasoningCostUsd).toBeCloseTo(2.1068);
    expect(s.reasoningShare).toBeCloseTo(2.1068 / 5.8737);
    expect(s.wastedCostUsd).toBeCloseTo(0.1172);
    expect(s.topAgent?.agent).toBe('netops');
  });
});
