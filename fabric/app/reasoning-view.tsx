import { useMemo, useState, type ComponentType } from 'react';
import { KpiCard, VegaVisual, useCssTheme } from '@microsoft/fabric-visuals';
import type { VisualizationSpec } from '@microsoft/fabric-visuals';
import { DataGrid } from '@microsoft/fabric-datagrid';
import type { DataTable } from '@microsoft/fabric-visuals-core';
import {
  AlertTriangle,
  Bot,
  BrainCircuit,
  ChevronRight,
  CircleX,
  Code,
  Cpu,
  Database,
  Gauge,
  GitFork,
  Globe,
  LayoutGrid,
  Loader2,
  Lock,
  LockOpen,
  Search,
  Send,
  ShieldCheck,
  Sparkles,
  Wrench,
} from 'lucide-react';

import { MarkdownText } from '@/components/markdown-text';
import { ViewHeader } from '@/components/view-header';
import { Badge, type BadgeTone } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { EmptyState, ErrorState, LoadingState, Panel, QueryTile, Tile, frameClass } from '@/components/ui/panel';
import { useGoldQuery } from '@/hooks/use-gold-query';
import {
  loadReasoning,
  loadReasoningSteps,
  loadReasoningTraces,
  type ReasoningStepRow,
  type ReasoningTraceRow,
} from '@/lib/gold';
import { gridColumns } from '@/lib/grid';
import { askIq, type IqAnswer } from '@/lib/iq';
import { FMT, fmtInt, fmtMs, fmtTime, fmtUsd, num, pctToFraction, toDate, updatedLabel } from '@/lib/format';
import {
  iqAboutTrace,
  policyXml,
  RESTRICTED_NOTE,
  STAGE_LABEL,
  STAGES,
  stepsByStage,
  summarize,
  type PolicyStep,
  type Stage,
} from '@/lib/reasoning';
import { cn } from '@/lib/utils';

const costSplitSpec: VisualizationSpec = {
  width: 'container',
  height: 'container',
  transform: [{ fold: ['Reasoning', 'Other model cost'], as: ['Part', 'Usd'] }],
  mark: { type: 'bar' },
  encoding: {
    y: { field: 'combo', type: 'nominal', title: null, sort: { field: 'rank', op: 'min', order: 'ascending' }, axis: { labelLimit: 260 } },
    x: { field: 'Usd', type: 'quantitative', stack: 'zero', title: 'Model cost, 24 h (USD)' },
    color: { field: 'Part', type: 'nominal', title: null, scale: { domain: ['Reasoning', 'Other model cost'] } },
    tooltip: [
      { field: 'combo', type: 'nominal' },
      { field: 'Part', type: 'nominal' },
      { field: 'Usd', type: 'quantitative' },
      { field: 'tokens', type: 'quantitative' },
    ],
  },
};

const STEP_ICON: Record<string, ComponentType<{ className?: string }>> = {
  request: Globe,
  guardrail: ShieldCheck,
  agent: Bot,
  delegate: GitFork,
  reasoning: BrainCircuit,
  model: Cpu,
  tool: Wrench,
  data: Database,
  evaluation: Gauge,
  response: Send,
  error: CircleX,
};

const outcomeTone = (outcome: string | null | undefined): BadgeTone =>
  outcome === 'completed' ? 'success' : outcome === 'escalated' ? 'warning' : outcome ? 'danger' : 'neutral';

function Chip({ children, tone }: { children: React.ReactNode; tone?: 'reasoning' | 'danger' }) {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-100 rounded-md border px-200-nudge py-px font-numeric text-[length:var(--text-100)] leading-200 whitespace-nowrap',
        tone === 'reasoning'
          ? 'border-reasoning/40 bg-reasoning/10 text-reasoning'
          : tone === 'danger'
            ? 'border-destructive/40 bg-destructive/10 text-destructive'
            : 'border-border text-muted-foreground'
      )}
    >
      {children}
    </span>
  );
}

function ReasoningContent({ step, reveal }: { step: PolicyStep; reveal: boolean }) {
  if (!reveal) {
    return (
      <div className="mt-200 flex items-center gap-200 rounded-md border border-dashed border-reasoning/40 px-200 py-200-nudge text-200 leading-200 text-muted-foreground">
        <Lock className="icon-size-100 shrink-0 text-reasoning" aria-hidden />
        <span className="flex min-w-0 flex-1 flex-col gap-100" aria-label="Reasoning summary hidden">
          <span className="h-100 w-11/12 rounded-sm bg-reasoning/25" />
          <span className="h-100 w-2/3 rounded-sm bg-reasoning/25" />
        </span>
        <span className="shrink-0 font-monospace text-[length:var(--text-100)]">restricted</span>
      </div>
    );
  }
  if (!step.content.trim()) {
    return (
      <p className="mt-200 rounded-md border border-dashed border-border px-200 py-200-nudge text-200 leading-200 text-muted-foreground">
        No reasoning summary was captured for this step.
      </p>
    );
  }
  return (
    <blockquote className="mt-200 max-h-[240px] overflow-auto rounded-md border-l-2 border-reasoning bg-reasoning/8 px-300 py-200 text-200 leading-300 whitespace-pre-wrap text-foreground">
      {step.content.trim()}
    </blockquote>
  );
}

function PolicyBlock({ step, reveal }: { step: PolicyStep; reveal: boolean }) {
  const Icon = STEP_ICON[step.type] ?? Sparkles;
  const reasoning = step.type === 'reasoning';
  return (
    <li
      className={cn(
        'rounded-lg border bg-card px-300 py-200 transition-colors',
        reasoning && 'border-reasoning/55 bg-reasoning/6 shadow-[inset_3px_0_0_var(--color-reasoning)]',
        !step.ok && 'border-destructive/55 bg-destructive/6 shadow-[inset_3px_0_0_var(--color-destructive)]',
        step.ok && !reasoning && 'border-border'
      )}
    >
      <div className="flex min-w-0 items-center gap-200">
        <Icon
          className={cn(
            'icon-size-200 shrink-0',
            !step.ok ? 'text-destructive' : reasoning ? 'text-reasoning' : 'text-primary'
          )}
          aria-hidden
        />
        <span className="font-monospace text-[length:var(--text-100)] tracking-wider text-muted-foreground uppercase">
          {step.type}
        </span>
        <span className="min-w-0 truncate text-300 leading-300 font-medium" title={step.name}>
          {step.name}
        </span>
      </div>
      {step.detail && (
        <p className="mt-100 truncate text-200 leading-200 text-muted-foreground" title={step.detail}>
          {step.detail}
        </p>
      )}
      <div className="mt-200 flex flex-wrap gap-100">
        {step.durationMs != null && <Chip>{fmtMs(step.durationMs)}</Chip>}
        {(step.inputTokens > 0 || step.outputTokens > 0) && (
          <Chip>
            {fmtInt(step.inputTokens)} in · {fmtInt(step.outputTokens)} out
          </Chip>
        )}
        {step.reasoningTokens > 0 && <Chip tone="reasoning">{fmtInt(step.reasoningTokens)} reasoning tok</Chip>}
        {step.costUsd > 0 && <Chip>{fmtUsd(step.costUsd, 4)}</Chip>}
        {step.reasoningCostUsd > 0 && <Chip tone="reasoning">{fmtUsd(step.reasoningCostUsd, 4)} reasoning</Chip>}
        {step.tool && step.mcpServer && <Chip>MCP {step.mcpServer}</Chip>}
        {!step.ok && <Chip tone="danger">{step.errorType || 'failed'}</Chip>}
      </div>
      {reasoning && <ReasoningContent step={step} reveal={reveal} />}
    </li>
  );
}

/** Colours the policy XML: tags, attribute names, values, comments and text. */
function XmlLine({ line }: { line: string }) {
  const parts: React.ReactNode[] = [];
  const re = /(<!--.*?-->)|(<\/?)([\w-]+)|([\w-]+)(=)("[^"]*")|(\/?>)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(line))) {
    if (m.index > last) parts.push(<span key={k++}>{line.slice(last, m.index)}</span>);
    if (m[1]) parts.push(<span key={k++} className="text-muted-foreground italic">{m[1]}</span>);
    else if (m[2]) {
      parts.push(<span key={k++} className="text-muted-foreground">{m[2]}</span>);
      parts.push(
        <span key={k++} className={cn('font-semibold', m[3] === 'reasoning' ? 'text-reasoning' : 'text-primary')}>
          {m[3]}
        </span>
      );
    } else if (m[4]) {
      parts.push(<span key={k++} className="text-warning">{m[4]}</span>);
      parts.push(<span key={k++} className="text-muted-foreground">{m[5]}</span>);
      parts.push(<span key={k++} className="text-success">{m[6]}</span>);
    } else if (m[7]) parts.push(<span key={k++} className="text-muted-foreground">{m[7]}</span>);
    last = re.lastIndex;
  }
  if (last < line.length) parts.push(<span key={k++}>{line.slice(last)}</span>);
  return <>{parts}</>;
}

function CodeView({ xml }: { xml: string }) {
  const lines = xml.split('\n');
  return (
    <div className="overflow-auto rounded-lg border border-border bg-background/60">
      <pre className="min-w-full py-300 font-monospace text-200 leading-300" aria-label="Policy code">
        {lines.map((l, i) => (
          <div key={i} className="flex">
            <span className="w-800 shrink-0 pr-300 text-right text-muted-foreground/60 select-none">{i + 1}</span>
            <code className="pr-400 whitespace-pre">
              <XmlLine line={l} />
            </code>
          </div>
        ))}
      </pre>
    </div>
  );
}

function DesignView({ stages, reveal, onCode }: { stages: Record<Stage, PolicyStep[]>; reveal: boolean; onCode: () => void }) {
  return (
    <div className="grid grid-cols-1 gap-300 md:grid-cols-2 xl:grid-cols-4">
      {STAGES.map((stage, i) => {
        const steps = stages[stage];
        const error = stage === 'on-error';
        return (
          <section
            key={stage}
            aria-label={STAGE_LABEL[stage]}
            className={cn(
              'relative flex min-w-0 flex-col rounded-lg border',
              error ? 'border-destructive/30 bg-destructive/4' : 'border-border bg-background/40'
            )}
          >
            <header
              className={cn(
                'flex items-center justify-between gap-200 rounded-t-lg border-b px-300 py-200',
                error ? 'border-destructive/30 bg-destructive/8' : 'border-border bg-muted/60'
              )}
            >
              <h4 className={cn('font-heading text-300 leading-300 font-semibold', error && 'text-destructive')}>
                {STAGE_LABEL[stage]}
              </h4>
              <span className="flex items-center gap-200">
                <span className="font-numeric text-200 text-muted-foreground">{steps.length}</span>
                <button
                  type="button"
                  onClick={onCode}
                  aria-label={`Show ${STAGE_LABEL[stage]} as code`}
                  title="Policy code editor"
                  className="rounded-md p-100 text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  <Code className="icon-size-200" aria-hidden />
                </button>
              </span>
            </header>
            {i < STAGES.length - 2 && (
              <ChevronRight
                aria-hidden
                className="absolute top-200 -right-300 z-10 hidden icon-size-300 rounded-full border border-border bg-card p-px text-muted-foreground xl:block"
              />
            )}
            {steps.length === 0 ? (
              <p className="m-300 rounded-md border border-dashed border-border px-300 py-300 text-center text-200 text-muted-foreground">
                {error ? 'No errors handled in this run.' : 'No policies in this section.'}
              </p>
            ) : (
              <ol className="flex flex-col gap-200 p-200">
                {steps.map((s) => (
                  <PolicyBlock key={s.seq} step={s} reveal={reveal} />
                ))}
              </ol>
            )}
          </section>
        );
      })}
    </div>
  );
}

const SOURCE_LABEL: Record<string, string> = { 'fabric-iq': 'Fabric IQ', 'data-agent': 'Fabric data agent' };

function AskIqAboutTrace({ trace, stages, reveal }: { trace: ReasoningTraceRow; stages: Record<Stage, PolicyStep[]>; reveal: boolean }) {
  const [state, setState] = useState<
    | { status: 'idle' }
    | { status: 'pending'; since: number }
    | { status: 'done'; answer: IqAnswer }
    | { status: 'error'; message: string }
  >({ status: 'idle' });

  const ask = () => {
    const { question, context } = iqAboutTrace(trace, stages, reveal);
    setState({ status: 'pending', since: Date.now() });
    askIq(question, context).then(
      (answer) => setState({ status: 'done', answer }),
      (error: unknown) =>
        setState({ status: 'error', message: error instanceof Error && error.message ? error.message : 'IQ did not return an answer.' })
    );
  };

  return (
    <div className="flex flex-col gap-200">
      <div className="flex flex-wrap items-center gap-300">
        <Button variant="primary" size="sm" onClick={ask} disabled={state.status === 'pending'}>
          {state.status === 'pending' ? <Loader2 className="animate-spin" aria-hidden /> : <Sparkles aria-hidden />}
          Ask IQ about this trace
        </Button>
        <span className="text-200 leading-200 text-muted-foreground">
          Why this much reasoning, and was it worth it?{reveal ? ' Revealed summaries are shared with IQ.' : ' Reasoning summaries are not shared while hidden.'}
        </span>
      </div>
      {state.status === 'pending' && (
        <div role="status" className="flex items-start gap-300 rounded-lg border border-border px-400 py-300">
          <Loader2 className="mt-100 icon-size-200 shrink-0 animate-spin text-primary" aria-hidden />
          <div className="text-300 leading-300">
            Asking IQ…
            <span className="block text-200 leading-200 text-muted-foreground">
              Answers can take up to a few minutes (typically about 25 seconds).
            </span>
          </div>
        </div>
      )}
      {state.status === 'done' && (
        <div className="rounded-lg border border-border border-l-2 border-l-reasoning bg-background/40 px-400 py-300">
          {state.answer.answer.trim() ? (
            <MarkdownText text={state.answer.answer} />
          ) : (
            <p className="text-300 text-muted-foreground">IQ returned an empty answer.</p>
          )}
          <p className="mt-200 font-monospace text-200 leading-200 text-muted-foreground">
            {SOURCE_LABEL[state.answer.source] ?? state.answer.source} · {(state.answer.durationMs / 1000).toFixed(1)} s
            {state.answer.truncated && ' · answer truncated'}
          </p>
        </div>
      )}
      {state.status === 'error' && (
        <div role="alert" className="flex items-start gap-300 rounded-lg border border-destructive/40 bg-destructive/10 px-400 py-300">
          <AlertTriangle className="mt-100 icon-size-200 shrink-0 text-destructive" aria-hidden />
          <p className="text-300 leading-300">{state.message}</p>
        </div>
      )}
    </div>
  );
}

function PolicyEditor({ trace, steps, refreshedAt }: { trace: ReasoningTraceRow; steps: readonly ReasoningStepRow[]; refreshedAt: Date | null }) {
  const [mode, setMode] = useState<'design' | 'code'>('design');
  const [reveal, setReveal] = useState(false);
  const traceId = trace.traceId ?? '';
  const stages = useMemo(() => stepsByStage(steps, traceId), [steps, traceId]);
  const xml = useMemo(() => policyXml(trace, stages, reveal), [trace, stages, reveal]);
  const hasSteps = STAGES.some((s) => stages[s].length > 0);
  const hasContent = STAGES.some((s) => stages[s].some((p) => p.type === 'reasoning' && p.content.trim()));

  const cost = num(trace.costUsd) ?? 0;
  const rCost = num(trace.reasoningCostUsd) ?? 0;
  const share = cost > 0 ? Math.min(1, rCost / cost) : 0;

  return (
    <section className={cn(frameClass, 'flex flex-col gap-400 p-400')} aria-label="Reasoning policy editor">
      <header className="flex flex-col gap-300 xl:flex-row xl:items-start xl:justify-between">
        <div className="flex min-w-0 flex-col gap-100">
          <div className="flex flex-wrap items-center gap-200">
            <h3 className="font-heading text-500 leading-500 font-semibold">{trace.agent}</h3>
            <Badge tone={outcomeTone(trace.taskOutcome)}>{trace.taskOutcome ?? 'unknown'}</Badge>
            {trace.guardrail && <Badge tone="neutral">guardrail {trace.guardrail}</Badge>}
          </div>
          <p className="truncate font-monospace text-200 leading-200 text-muted-foreground" title={traceId}>
            {traceId} · {fmtTime(toDate(trace.start))} · {trace.service} on {trace.hosting} · {trace.useCase} · {trace.channel}
          </p>
          <p className="text-200 leading-200 text-muted-foreground">
            {fmtMs(num(trace.durationMs))} · {fmtInt(num(trace.modelCalls))} model calls · {fmtInt(num(trace.toolCalls))} tool calls ·
            models {trace.models || '—'} · tools {trace.tools || '—'}
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-300">
          <div role="group" aria-label="Editor mode" className="inline-flex rounded-lg border border-border bg-background/50 p-100">
            {(
              [
                ['design', 'Design', LayoutGrid],
                ['code', 'Code', Code],
              ] as const
            ).map(([id, label, Icon]) => (
              <button
                key={id}
                type="button"
                aria-pressed={mode === id}
                onClick={() => setMode(id)}
                className={cn(
                  'inline-flex h-700 items-center gap-100 rounded-md px-300 text-[length:var(--text-200)] font-medium transition-colors',
                  mode === id ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-accent hover:text-foreground'
                )}
              >
                <Icon className="icon-size-100" aria-hidden />
                {label}
              </button>
            ))}
          </div>
          <button
            type="button"
            role="switch"
            aria-checked={reveal}
            onClick={() => setReveal((r) => !r)}
            className={cn(
              'inline-flex h-8 items-center gap-200 rounded-lg border px-300 text-[length:var(--text-200)] font-medium transition-colors',
              reveal ? 'border-reasoning/60 bg-reasoning/12 text-reasoning' : 'border-border text-muted-foreground hover:text-foreground'
            )}
          >
            {reveal ? <LockOpen className="icon-size-200" aria-hidden /> : <Lock className="icon-size-200" aria-hidden />}
            {reveal ? 'Hide reasoning' : 'Reveal reasoning'}
          </button>
        </div>
      </header>

      <p className="flex flex-wrap items-center gap-200 rounded-md border border-reasoning/30 bg-reasoning/6 px-300 py-200 text-200 leading-200 text-muted-foreground">
        <Lock className="icon-size-100 text-reasoning" aria-hidden />
        <span className="font-monospace text-reasoning">{RESTRICTED_NOTE}</span>
        <span>
          Reasoning summaries are restricted content, hidden until you reveal them for this run.
          {!hasContent && ' This run has no captured summary.'}
        </span>
      </p>

      {!hasSteps ? (
        <EmptyState message="No steps were recorded for this run in the latest snapshot." />
      ) : mode === 'design' ? (
        <DesignView stages={stages} reveal={reveal} onCode={() => setMode('code')} />
      ) : (
        <CodeView xml={xml} />
      )}

      <footer className="flex flex-col gap-200 border-t border-border pt-300">
        <div className="flex flex-wrap items-baseline justify-between gap-300 text-300 leading-300">
          <span>
            Run cost <b className="font-numeric">{fmtUsd(cost, 4)}</b> · reasoning{' '}
            <b className="font-numeric text-reasoning">{fmtUsd(rCost, 4)}</b>{' '}
            <span className="text-muted-foreground">({Math.round(share * 100)}%)</span>
          </span>
          <span className="font-numeric text-200 text-muted-foreground">
            {fmtInt(num(trace.reasoningTokens))} reasoning tokens · {fmtInt(num(trace.reasoningSteps))} reasoning steps ·{' '}
            {updatedLabel(refreshedAt)}
          </span>
        </div>
        <div className="flex h-200 w-full overflow-hidden rounded-full bg-muted" role="img" aria-label={`Reasoning is ${Math.round(share * 100)}% of the run cost`}>
          <div className="h-full bg-reasoning" style={{ width: `${share * 100}%` }} />
        </div>
      </footer>

      <AskIqAboutTrace key={traceId} trace={trace} stages={stages} reveal={reveal} />
    </section>
  );
}

function TraceList({
  rows,
  selected,
  onSelect,
}: {
  rows: readonly ReasoningTraceRow[];
  selected: string | null;
  onSelect: (id: string) => void;
}) {
  const [query, setQuery] = useState('');
  const [agent, setAgent] = useState('');
  const agents = useMemo(() => [...new Set(rows.map((r) => r.agent).filter(Boolean) as string[])].sort(), [rows]);
  const q = query.trim().toLowerCase();
  const visible = rows.filter(
    (r) =>
      (!agent || r.agent === agent) &&
      (!q ||
        [r.agent, r.traceId, r.taskOutcome, r.models, r.tools, r.useCase].some((v) => (v ?? '').toLowerCase().includes(q)))
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-300">
      <div className="flex flex-col gap-200">
        <label className="relative">
          <span className="sr-only">Search runs</span>
          <Search className="pointer-events-none absolute top-1/2 left-200 icon-size-200 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search agent, model, tool, trace id…"
            className="h-9 w-full rounded-lg border border-input bg-card pr-300 pl-700 text-[length:var(--text-300)] text-foreground placeholder:text-muted-foreground focus-visible:border-ring"
          />
        </label>
        <label className="flex items-center gap-200 text-200 text-muted-foreground">
          Agent
          <select
            value={agent}
            onChange={(e) => setAgent(e.target.value)}
            className="h-8 min-w-0 flex-1 rounded-lg border border-input bg-card px-200 text-[length:var(--text-300)] text-foreground"
          >
            <option value="">All agents ({rows.length} runs)</option>
            {agents.map((a) => (
              <option key={a} value={a}>
                {a}
              </option>
            ))}
          </select>
        </label>
      </div>
      {visible.length === 0 ? (
        <EmptyState message="No runs match this filter." />
      ) : (
        <ul className="-mx-200 flex min-h-0 flex-1 flex-col overflow-y-auto" aria-label="Reasoning runs">
          {visible.map((r) => {
            const id = r.traceId ?? '';
            const active = id === selected;
            return (
              <li key={id}>
                <button
                  type="button"
                  aria-current={active ? 'true' : undefined}
                  onClick={() => onSelect(id)}
                  className={cn(
                    'flex w-full flex-col gap-100 border-l-2 px-300 py-200 text-left transition-colors',
                    active ? 'border-l-reasoning bg-accent' : 'border-l-transparent hover:bg-accent/60'
                  )}
                >
                  <span className="flex items-center justify-between gap-200">
                    <span className="truncate text-300 leading-300 font-medium">{r.agent}</span>
                    <span className="shrink-0 font-numeric text-200 leading-200 text-muted-foreground">{fmtTime(toDate(r.start))}</span>
                  </span>
                  <span className="flex flex-wrap items-center gap-200 text-200 leading-200 text-muted-foreground">
                    <Badge tone={outcomeTone(r.taskOutcome)}>{r.taskOutcome ?? '—'}</Badge>
                    <span className="font-numeric text-reasoning">{fmtInt(num(r.reasoningTokens))} rt</span>
                    <span className="font-numeric">{fmtUsd(num(r.costUsd), 4)}</span>
                    {r.hasContent === true && <Lock className="icon-size-100 text-reasoning" aria-label="Has a restricted reasoning summary" />}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

export function ReasoningView() {
  const theme = useCssTheme();
  const reasoning = useGoldQuery('reasoning', loadReasoning);
  const traces = useGoldQuery('reasoning-traces', loadReasoningTraces);
  const steps = useGoldQuery('reasoning-steps', loadReasoningSteps);
  const [selected, setSelected] = useState<string | null>(null);

  const summary = useMemo(() => (reasoning.status === 'ready' ? summarize(reasoning.data.rows) : null), [reasoning]);
  const traceRows = useMemo(
    () =>
      traces.status === 'ready'
        ? [...traces.data.rows].sort((a, b) => (toDate(b.start)?.getTime() ?? 0) - (toDate(a.start)?.getTime() ?? 0))
        : [],
    [traces]
  );
  const current = traceRows.find((r) => r.traceId === selected) ?? traceRows[0];

  // Reasoning is drawn in the app's reasoning colour; the rest of the model cost stays neutral.
  const splitConfig = useMemo(() => {
    const css = getComputedStyle(document.documentElement);
    const reasoningColor = css.getPropertyValue('--color-reasoning').trim() || '#6d3fd6';
    const other = css.getPropertyValue('--color-data-9').trim() || '#4f5d66';
    return { range: { category: [reasoningColor, other] } };
    // Recompute when the theme (light/dark) changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [theme]);

  const reasoningRows = useMemo(
    () => (reasoning.status === 'ready' ? reasoning.data.rows.filter((r) => (num(r.reasoningTokens) ?? 0) > 0) : []),
    [reasoning]
  );

  const splitTable = useMemo<DataTable>(() => {
    const sorted = [...reasoningRows].sort((a, b) => (num(b.reasoningCostUsd) ?? 0) - (num(a.reasoningCostUsd) ?? 0));
    return {
      columns: [
        { name: 'combo', displayName: 'Agent · model' },
        { name: 'Reasoning', displayName: 'Reasoning', format: FMT.usd4 },
        { name: 'Other model cost', displayName: 'Other model cost', format: FMT.usd4 },
        { name: 'tokens', displayName: 'Reasoning tokens', format: FMT.int },
        { name: 'rank', displayName: 'Rank' },
      ],
      rows: sorted.map((r, i) => {
        const rc = num(r.reasoningCostUsd) ?? 0;
        return [`${r.agent ?? '?'} · ${r.model ?? '?'}`, rc, Math.max(0, (num(r.costUsd) ?? 0) - rc), num(r.reasoningTokens), i + 1];
      }),
    };
  }, [reasoningRows]);

  const gridTable = useMemo<DataTable | null>(() => {
    if (reasoning.status !== 'ready') return null;
    return {
      columns: [
        { name: 'agent', displayName: 'Agent' },
        { name: 'model', displayName: 'Model' },
        { name: 'provider', displayName: 'Provider' },
        { name: 'turns', displayName: 'Turns', format: FMT.int },
        { name: 'reasoningCalls', displayName: 'Reasoning calls', format: FMT.int },
        { name: 'reasoningTokens', displayName: 'Reasoning tokens', format: FMT.int },
        { name: 'avgReasoningTokens', displayName: 'Avg / call', format: FMT.int },
        { name: 'p95ReasoningTokens', displayName: 'p95 / call', format: FMT.int },
        { name: 'reasoningSharePct', displayName: 'Of output tokens', format: FMT.pct1 },
        { name: 'costUsd', displayName: 'Model cost', format: FMT.usd4 },
        { name: 'reasoningCostUsd', displayName: 'Reasoning cost', format: FMT.usd4 },
        { name: 'reasoningCostSharePct', displayName: 'Of model cost', format: FMT.pct1 },
        { name: 'wastedReasoningCostUsd', displayName: 'Wasted', format: FMT.usd4 },
      ],
      rows: reasoning.data.rows.map((r) => [
        r.agent ?? null,
        r.model ?? null,
        r.provider ?? null,
        num(r.turns),
        num(r.reasoningCalls),
        num(r.reasoningTokens),
        num(r.avgReasoningTokens),
        num(r.p95ReasoningTokens),
        pctToFraction(r.reasoningSharePct),
        num(r.costUsd),
        num(r.reasoningCostUsd),
        pctToFraction(r.reasoningCostSharePct),
        num(r.wastedReasoningCostUsd),
      ]),
    };
  }, [reasoning]);

  const rSubtitle = reasoning.status === 'ready' ? updatedLabel(reasoning.data.refreshedAt, '24 h') : undefined;
  const kpiFrame = { containerRootClassName: 'h-full', containerClassName: frameClass } as const;
  const kpi = (title: string, index: number, tone: 'primary' | 'signal' | 'destructive', node: (s: NonNullable<typeof summary>) => React.ReactNode) => (
    <QueryTile query={reasoning} title={title} subtitle={rSubtitle} className="h-kpi" index={index} tone={tone} isEmpty={(d) => d.rows.length === 0} emptyMessage="No model calls in the last 24 hours.">
      {() => (summary ? node(summary) : null)}
    </QueryTile>
  );

  return (
    <div className="flex flex-col gap-600">
      <ViewHeader
        code="CH-09 · Reasoning"
        title="What the agents thought, and what it cost"
        description="Reasoning tokens and their cost per agent and model, and every recent run that used a reasoning model laid out like an API Management policy: inbound, backend, outbound and on-error. Reasoning summaries are restricted and stay hidden until you reveal them."
        updatedAt={reasoning.status === 'ready' ? reasoning.data.refreshedAt : undefined}
      />

      <div className="grid grid-cols-1 gap-400 sm:grid-cols-2 xl:grid-cols-4">
        {kpi('Reasoning tokens', 0, 'primary', (s) => (
          <KpiCard
            header={{ title: 'Reasoning tokens', subtitle: 'All agents, 24 h' }}
            theme={theme}
            callout={{ metric: { value: s.reasoningTokens, format: FMT.int } }}
            {...kpiFrame}
          />
        ))}
        {kpi('Reasoning cost', 1, 'primary', (s) => (
          <KpiCard
            header={{ title: 'Reasoning cost', subtitle: 'Token list prices, 24 h' }}
            theme={theme}
            callout={{
              metric: { value: s.reasoningCostUsd, format: FMT.usd2 },
              metricSubtext: s.reasoningShare == null ? undefined : `${(s.reasoningShare * 100).toFixed(1)}% of model cost`,
            }}
            {...kpiFrame}
          />
        ))}
        {kpi('Wasted reasoning', 2, 'destructive', (s) => (
          <KpiCard
            header={{ title: 'Wasted reasoning', subtitle: 'Spent on unresolved turns, 24 h' }}
            theme={theme}
            callout={{ metric: { value: s.wastedCostUsd, format: FMT.usd4 } }}
            {...kpiFrame}
          />
        ))}
        {kpi('Top reasoning agent', 3, 'signal', (s) => (
          <KpiCard
            header={{ title: 'Top reasoning agent', subtitle: 'By reasoning cost, 24 h' }}
            theme={theme}
            callout={{
              metric: { value: s.topAgent?.agent ?? null },
              metricSubtext: s.topAgent
                ? `${fmtUsd(s.topAgent.reasoningCostUsd, 2)} · ${fmtInt(s.topAgent.reasoningTokens)} tokens`
                : undefined,
            }}
            {...kpiFrame}
          />
        ))}
      </div>

      <div className="grid grid-cols-1 gap-400 lg:grid-cols-12">
        <QueryTile
          query={reasoning}
          title="Reasoning share of model cost"
          subtitle={rSubtitle}
          className="h-panel lg:col-span-5"
          index={4}
          isEmpty={() => reasoningRows.length === 0}
          emptyMessage="No agent used a reasoning model in the last 24 hours."
        >
          {(d) => (
            <VegaVisual
              spec={costSplitSpec}
              data={splitTable}
              theme={theme}
              configVegaLite={splitConfig}
              header={{ title: 'Reasoning share of model cost', subtitle: updatedLabel(d.refreshedAt, 'Per agent · model, 24 h') }}
              containerRootClassName="h-full"
              containerClassName={frameClass}
            />
          )}
        </QueryTile>
        <QueryTile
          query={reasoning}
          title="Reasoning by agent and model"
          subtitle={rSubtitle}
          className="h-panel lg:col-span-7"
          index={5}
          isEmpty={(d) => d.rows.length === 0}
          emptyMessage="No model calls in the last 24 hours."
        >
          {(d) =>
            gridTable && (
              <DataGrid
                data={gridTable}
                columns={gridColumns(gridTable, { agent: { width: 170 }, model: { width: 170 }, provider: { width: 140 } }, { width: 112 })}
                theme={theme}
                header={{ title: 'Reasoning by agent and model', subtitle: updatedLabel(d.refreshedAt, 'Wasted = reasoning on unresolved turns, 24 h') }}
                defaultSort={[{ columnId: 'reasoningCostUsd', direction: 'desc' }]}
                containerRootClassName="h-full"
                containerClassName={frameClass}
              />
            )
          }
        </QueryTile>
      </div>

      <div className="grid grid-cols-1 gap-400 lg:grid-cols-12">
        <QueryTile
          query={traces}
          title="Recent reasoning runs"
          className="h-panel-xl lg:col-span-3"
          index={6}
          isEmpty={(d) => d.rows.length === 0}
          emptyMessage="No run used a reasoning model recently."
        >
          {(d) => (
            <Panel title="Recent reasoning runs" subtitle={updatedLabel(d.refreshedAt, `${d.rows.length} runs`)}>
              <TraceList rows={traceRows} selected={current?.traceId ?? null} onSelect={setSelected} />
            </Panel>
          )}
        </QueryTile>

        <Tile className="min-w-0 lg:col-span-9" index={7} tone="signal">
          {!current ? (
            <div className="h-panel-xl">
              <Panel title="Policy view">
                {traces.status === 'loading' ? <LoadingState /> : <EmptyState message="Select a run to see its policy." />}
              </Panel>
            </div>
          ) : steps.status === 'loading' ? (
            <div className="h-panel-xl">
              <Panel title="Policy view" subtitle="Loading steps…">
                <LoadingState label="Loading steps…" />
              </Panel>
            </div>
          ) : steps.status === 'error' ? (
            <div className="h-panel-xl">
              <Panel title="Policy view">
                <ErrorState title={steps.error.title} detail={steps.error.detail} onRetry={steps.error.retryable ? steps.reload : undefined} />
              </Panel>
            </div>
          ) : (
            <PolicyEditor key={current.traceId} trace={current} steps={steps.data.rows} refreshedAt={steps.data.refreshedAt} />
          )}
        </Tile>
      </div>
    </div>
  );
}
