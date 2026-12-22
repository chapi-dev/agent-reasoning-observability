import type { ReasoningRow, ReasoningStepRow, ReasoningTraceRow } from './gold';
import { num, toBool } from './format';

export const STAGES = ['inbound', 'backend', 'outbound', 'on-error'] as const;
export type Stage = (typeof STAGES)[number];

export const STAGE_LABEL: Record<Stage, string> = {
  inbound: 'Inbound processing',
  backend: 'Backend',
  outbound: 'Outbound processing',
  'on-error': 'On error',
};

export interface PolicyStep {
  seq: number;
  stage: Stage;
  type: string;
  name: string;
  detail: string;
  model: string;
  tool: string;
  mcpServer: string;
  startMs: number | null;
  durationMs: number | null;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  costUsd: number;
  reasoningCostUsd: number;
  ok: boolean;
  errorType: string;
  /** Reasoning summary; restricted content, only rendered when the user opts in. */
  content: string;
}

const asStage = (s: string | null | undefined): Stage =>
  (STAGES as readonly string[]).includes(s ?? '') ? (s as Stage) : 'backend';

/** The steps of one run, normalised and grouped by policy section in execution order. */
export function stepsByStage(rows: readonly ReasoningStepRow[], traceId: string): Record<Stage, PolicyStep[]> {
  const out: Record<Stage, PolicyStep[]> = { inbound: [], backend: [], outbound: [], 'on-error': [] };
  for (const r of rows) {
    if (r.traceId !== traceId) continue;
    out[asStage(r.stage)].push({
      seq: num(r.seq) ?? 0,
      stage: asStage(r.stage),
      type: (r.stepType ?? 'step').toLowerCase(),
      name: (r.stepName ?? '').trim(),
      detail: (r.detail ?? '').trim(),
      model: (r.model ?? '').trim(),
      tool: (r.tool ?? '').trim(),
      mcpServer: (r.mcpServer ?? '').trim(),
      startMs: num(r.startMs),
      durationMs: num(r.durationMs),
      inputTokens: num(r.inputTokens) ?? 0,
      outputTokens: num(r.outputTokens) ?? 0,
      reasoningTokens: num(r.reasoningTokens) ?? 0,
      costUsd: num(r.costUsd) ?? 0,
      reasoningCostUsd: num(r.reasoningCostUsd) ?? 0,
      ok: toBool(r.ok) !== false,
      errorType: (r.errorType ?? '').trim(),
      content: r.content ?? '',
    });
  }
  for (const s of STAGES) out[s].sort((a, b) => a.seq - b.seq);
  return out;
}

export interface ReasoningSummary {
  reasoningTokens: number;
  reasoningCostUsd: number;
  modelCostUsd: number;
  /** Reasoning cost as a share of all model cost, 0..1 (null when there is no model cost). */
  reasoningShare: number | null;
  wastedCostUsd: number;
  topAgent: { agent: string; reasoningCostUsd: number; reasoningTokens: number } | null;
}

export function summarize(rows: readonly ReasoningRow[]): ReasoningSummary {
  let reasoningTokens = 0;
  let reasoningCostUsd = 0;
  let modelCostUsd = 0;
  let wastedCostUsd = 0;
  const byAgent = new Map<string, { reasoningCostUsd: number; reasoningTokens: number }>();
  for (const r of rows) {
    const rt = num(r.reasoningTokens) ?? 0;
    const rc = num(r.reasoningCostUsd) ?? 0;
    reasoningTokens += rt;
    reasoningCostUsd += rc;
    modelCostUsd += num(r.costUsd) ?? 0;
    wastedCostUsd += num(r.wastedReasoningCostUsd) ?? 0;
    const agent = r.agent ?? 'unknown';
    const a = byAgent.get(agent) ?? { reasoningCostUsd: 0, reasoningTokens: 0 };
    a.reasoningCostUsd += rc;
    a.reasoningTokens += rt;
    byAgent.set(agent, a);
  }
  let topAgent: ReasoningSummary['topAgent'] = null;
  for (const [agent, a] of byAgent) {
    if (a.reasoningTokens > 0 && (!topAgent || a.reasoningCostUsd > topAgent.reasoningCostUsd)) topAgent = { agent, ...a };
  }
  return {
    reasoningTokens,
    reasoningCostUsd,
    modelCostUsd,
    reasoningShare: modelCostUsd > 0 ? reasoningCostUsd / modelCostUsd : null,
    wastedCostUsd,
    topAgent,
  };
}

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const usd = (v: number) => String(Number(v.toFixed(6)));

/** Wraps long text into lines of at most `width` characters, on word boundaries. */
function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  for (const para of text.split(/\r?\n/)) {
    let line = '';
    for (const word of para.split(/\s+/).filter(Boolean)) {
      if (line && line.length + 1 + word.length > width) {
        lines.push(line);
        line = word;
      } else {
        line = line ? `${line} ${word}` : word;
      }
    }
    lines.push(line);
  }
  return lines;
}

export const RESTRICTED_NOTE = 'GenAIContentRestricted · opt-in · 30 d';

/**
 * The run as API Management-style policy XML. Reasoning summaries are masked
 * unless `reveal` is set.
 */
export function policyXml(trace: ReasoningTraceRow, stages: Record<Stage, PolicyStep[]>, reveal: boolean): string {
  const lines: string[] = [];
  const outcome = trace.taskOutcome ?? 'unknown';
  lines.push(
    `<!-- trace ${trace.traceId ?? ''} · ${trace.agent ?? ''} · ${outcome} · ${Math.round(num(trace.durationMs) ?? 0)} ms -->`
  );
  lines.push('<policies>');
  for (const stage of STAGES) {
    const steps = stages[stage];
    if (!steps.length) {
      lines.push(`  <${stage} />`);
      continue;
    }
    lines.push(`  <${stage}>`);
    for (const s of steps) {
      const attrs: Array<[string, string]> = [['name', s.name]];
      if (s.detail) attrs.push(['detail', s.detail]);
      if (s.model && s.model !== s.name) attrs.push(['model', s.model]);
      if (s.tool && s.tool !== s.name) attrs.push(['tool', s.tool]);
      if (s.mcpServer) attrs.push(['mcp', s.mcpServer]);
      if (s.inputTokens) attrs.push(['input-tokens', String(s.inputTokens)]);
      if (s.outputTokens) attrs.push(['output-tokens', String(s.outputTokens)]);
      if (s.reasoningTokens) attrs.push(['reasoning-tokens', String(s.reasoningTokens)]);
      if (s.costUsd) attrs.push(['cost-usd', usd(s.costUsd)]);
      if (s.reasoningCostUsd) attrs.push(['reasoning-cost-usd', usd(s.reasoningCostUsd)]);
      if (s.durationMs != null) attrs.push(['duration-ms', String(Math.round(s.durationMs))]);
      if (!s.ok) attrs.push(['ok', 'false']);
      if (s.errorType) attrs.push(['error', s.errorType]);
      const open = `    <${s.type} ${attrs.map(([k, v]) => `${k}="${esc(v)}"`).join(' ')}`;
      if (s.type !== 'reasoning') {
        lines.push(`${open} />`);
        continue;
      }
      lines.push(`${open}>`);
      if (!reveal) lines.push(`      <!-- reasoning summary masked · ${RESTRICTED_NOTE} -->`);
      else if (!s.content.trim()) lines.push('      <!-- no reasoning summary captured for this step -->');
      else for (const l of wrap(s.content.trim(), 96)) lines.push(`      ${esc(l)}`);
      lines.push(`    </${s.type}>`);
    }
    lines.push(`  </${stage}>`);
  }
  lines.push('</policies>');
  return lines.join('\n');
}

/** Question and context for "Ask IQ about this trace". Reasoning text is only shared when revealed. */
export function iqAboutTrace(trace: ReasoningTraceRow, stages: Record<Stage, PolicyStep[]>, reveal: boolean) {
  const rt = num(trace.reasoningTokens) ?? 0;
  const rc = num(trace.reasoningCostUsd) ?? 0;
  const cost = num(trace.costUsd) ?? 0;
  const share = cost > 0 ? Math.round((100 * rc) / cost) : null;
  const question =
    `Why did agent ${trace.agent ?? 'unknown'} spend ${rt} reasoning tokens ($${rc.toFixed(4)}` +
    `${share == null ? '' : `, ${share}% of the run's $${cost.toFixed(4)}`}) on this run, and was it worth it given the outcome ` +
    `"${trace.taskOutcome ?? 'unknown'}"? Would a non-reasoning model or a lower reasoning effort have done the job?`;
  const steps = STAGES.flatMap((stage) =>
    stages[stage].map((s) => {
      const parts = [`${stage}/${s.type} ${s.name}`];
      if (s.detail) parts.push(s.detail);
      if (s.reasoningTokens) parts.push(`${s.reasoningTokens} reasoning tokens, $${s.reasoningCostUsd.toFixed(4)}`);
      if (s.durationMs != null) parts.push(`${Math.round(s.durationMs)} ms`);
      if (!s.ok) parts.push(`FAILED ${s.errorType}`);
      if (reveal && s.content.trim()) parts.push(`summary: ${s.content.trim()}`);
      return parts.join(' · ');
    })
  );
  const context = [
    `Reasoning run ${trace.traceId ?? ''} of agent ${trace.agent ?? ''} (${trace.service ?? ''} on ${trace.hosting ?? ''}),`,
    `use case ${trace.useCase ?? ''}, channel ${trace.channel ?? ''}, outcome ${trace.taskOutcome ?? ''},`,
    `${Math.round(num(trace.durationMs) ?? 0)} ms, ${num(trace.modelCalls) ?? 0} model calls, ${num(trace.toolCalls) ?? 0} tool calls,`,
    `models ${trace.models ?? ''}, tools ${trace.tools ?? ''}, guardrail ${trace.guardrail ?? ''}.`,
    `Total cost $${cost.toFixed(4)}, reasoning cost $${rc.toFixed(4)}, reasoning tokens ${rt}.`,
    `Steps: ${steps.join(' | ')}`,
  ].join(' ');
  return { question, context };
}
