import { useMemo, useState } from 'react';
import { Link } from 'wouter';
import { useQueryClient } from '@tanstack/react-query';
import { Check, CircleAlert, Loader2, Pencil, RotateCcw, Square, StopCircle } from 'lucide-react';
import { post } from '../../api/client';
import { isActive, useMonitor, useRun, useRunEvents } from '../../api/queries';
import type { Finding, Run, Simulation } from '../../api/types';
import { SeriesChart } from '../../charts/SeriesChart';
import { Badge, Card, Check as CheckBox, Notice, ProgressBar, Spinner, cx, significant, toast } from '../../ui';
import { usePreferences } from '../../state/preferences';
import { displayUnit, type UnitSystem } from '../../lib/units';
import { MeshPreview, leakCheck } from './MeshPreview';
import { meshOwner } from './status';

const ITERATING = ['solve_startup', 'solve', 'transient', 'sliding', 'free_surface', 'adjoint_decompose', 'adjoint'];

const STAGES: [string, string][] =[['mesh', 'Mesh'], ['review', 'Mesh check'], ['solve', 'Solve'], ['package', 'Results'], ['completed', 'Report']];

function stageState(simulation: Simulation, key: string): 'done' | 'active' | 'pending' | 'failed' {
  const order = STAGES.map(([k]) => k);
  const current = simulation.status === 'completed' ? 'completed' : simulation.stage;
  const here = order.indexOf(key), at = order.indexOf(current === 'meshing' ? 'mesh' : current);
  if (simulation.status === 'completed') return 'done';
  if (simulation.status === 'failed' && here === at) return 'failed';
  if (here < at) return 'done';
  if (here === at) return 'active';
  return 'pending';
}

export function StageTimeline({ simulation }: { simulation: Simulation }) {
  return <ol className="flex flex-wrap items-center gap-2" aria-label="Simulation stages">
    {STAGES.map(([key, label], i) => {
      const state = stageState(simulation, key);
      return <li key={key} className="flex items-center gap-2">
        <span className={cx('flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-semibold',
          state === 'done' ? 'bg-success-soft text-success' : state === 'active' ? 'bg-accent-soft text-accent-ink' : state === 'failed' ? 'bg-danger-soft text-danger' : 'bg-surface-3 text-muted')}>
          {state === 'done' ? <Check size={13} /> : state === 'active' ? <Loader2 size={13} className="animate-spin" /> : state === 'failed' ? <CircleAlert size={13} /> : <span className="h-1.5 w-1.5 rounded-full bg-current" />}{label}
        </span>
        {i < STAGES.length - 1 && <span className="h-px w-4 bg-line-strong" />}
      </li>;
    })}
  </ol>;
}

function MeshEvidence({ run }: { run: Run }) {
  const summary = run.result?.mesh_summary || {};
  const m = summary.mesh_metrics || {};
  const coverage = summary.layer_coverage, leaks = leakCheck(run);
  const rows: [string, string][] = [
    ['Cells', significant(run.result?.cell_count, 6)],
    ['Max non-orthogonality', m.max_non_orthogonality != null ? `${significant(m.max_non_orthogonality, 3)}°` : '—'],
    ['Max skewness', significant(m.max_skewness, 3)],
    ['Near-wall layers achieved', coverage ? `${significant(coverage.mean_layers, 3)} average (worst ${significant(coverage.min_layers, 3)})` : '—'],
    ['Meshing', summary.method === 'parallel' ? 'Parallel' : summary.method === 'serial_fallback' ? 'Serial (parallel failed)' : summary.method === 'reused' ? 'Reused reviewed mesh' : 'Serial'],
    ...(leaks ? [['Leak check', leaks.components.length ? `Flow inside ${leaks.components.length} part${leaks.components.length === 1 ? '' : 's'}` : leaks.status === 'pass' ? 'No flow inside the parts' : 'Not conclusive'] as [string, string]] : []),
  ];
  return <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">{rows.map(([k, v]) => <div key={k} className="flex justify-between gap-2 border-b border-line py-1"><dt className="text-muted">{k}</dt><dd className="font-medium tabular-nums">{v}</dd></div>)}</dl>;
}

function MeshReview({ simulation, mesh }: { simulation: Simulation; mesh: Run }) {
  const findings: Finding[] = mesh.result?.mesh_summary?.findings || [];
  const reviews = findings.filter((f) => f.status === 'review');
  const blocking = findings.filter((f) => ['fail', 'unavailable'].includes(f.status));
  const [acknowledged, setAcknowledged] = useState(false);
  const client = useQueryClient();
  const owner = meshOwner(simulation);
  async function proceed() {
    try { await post(`/simulations/${simulation.id}/continue?acknowledge_warnings=${acknowledged}`); client.invalidateQueries({ queryKey: ['simulation', simulation.id] }); toast.success('Mesh reviewed; the solve is queued.'); }
    catch (e) { toast.error(e); }
  }
  return <Card title="Check the mesh" actions={<Badge tone="warn">Waiting for your review</Badge>}>
    <div className="grid gap-4 lg:grid-cols-[1fr_22rem]">
      <MeshPreview simulation={simulation} mesh={mesh} />
      <div className="space-y-3">
        <MeshEvidence run={mesh} />
        <ul className="space-y-1.5">{findings.filter((f) => f.status !== 'pass').map((f) => <li key={f.code} className="text-sm"><span className={cx('mr-1.5 text-xs font-bold uppercase', f.status === 'review' ? 'text-warning' : f.status === 'fail' ? 'text-danger' : 'text-muted')}>{f.status}</span>{f.detail}</li>)}</ul>
        {owner ? <Notice tone="active" title="This mesh is shared">Another simulation of the batch built it. Review it there once; every member that shares it then continues.
          <div className="mt-2"><Link href={`/simulations/${owner}/progress`} className="btn-primary btn-sm">Open the mesh review</Link></div></Notice>
        : blocking.length ? <Notice tone="bad">The mesh is missing required evidence; it cannot be used. Retry with refined settings.</Notice> : <>
          {reviews.length > 0 && <CheckBox checked={acknowledged} onChange={setAcknowledged}>I inspected the mesh and the findings above.</CheckBox>}
          <button className="btn-primary w-full" disabled={reviews.length > 0 && !acknowledged} onClick={proceed}>Use this mesh and solve</button>
        </>}
      </div>
    </div>
  </Card>;
}

/** A leak ends the mesh run before anything is solved: show where, and what to do about it. */
function LeakCard({ simulation, mesh }: { simulation: Simulation; mesh: Run }) {
  return <Card title="Flow got inside the model" actions={<Badge tone="bad">Nothing was solved</Badge>}>
    <div className="grid gap-4 lg:grid-cols-[1fr_22rem]">
      {mesh.result?.mesh_available ? <MeshPreview simulation={simulation} mesh={mesh} /> : <p className="hint">This attempt has no mesh preview.</p>}
      <div className="space-y-3 text-sm text-ink-2">
        <p>The mesh has fluid cells inside parts that should be solid, so the loads would be wrong. Trying again with the same setup gives the same leak.</p>
        <ul className="list-disc space-y-1 pl-4">
          <li>Close the openings in the Model step: Fix automatically, cap or wrap.</li>
          <li>If the part is open on purpose, choose “Allow flow inside open parts” there.</li>
          <li>If there is no real gap, use a finer mesh.</li>
        </ul>
        {simulation.project_id && <Link href={`/setup/${simulation.project_id}`} className="btn-primary w-full"><Pencil size={15} />Edit setup</Link>}
      </div>
    </div>
  </Card>;
}

/** A monitored load as the API names it (drag_n, torque_nm): its label and display unit. */
export function monitored(field: string, units: UnitSystem) {
  const moment = field.endsWith('_nm'), { label: unit, factor } = displayUnit(moment ? 'N·m' : 'N', units);
  return { name: field.replace(/_nm?$/, '').replaceAll('_', ' '), unit, factor };
}

function LiveCharts({ runId, live }: { runId: string; live: boolean }) {
  const monitor = useMonitor(runId, live);
  const units = usePreferences((s) => s.units);
  const [convergence, setConvergence] = useState<any>(null);
  useRunEvents(runId, (event) => { if (event.type === 'convergence') setConvergence(event); });
  const data = monitor.data;
  const residualFields = useMemo(() => [...new Set((data?.residuals || []).flatMap((r) => Object.keys(r)).filter((k) => k !== 'iteration'))], [data]);
  const forceFields = useMemo(() => [...new Set((data?.forces || []).flatMap((r) => Object.keys(r)).filter((k) => k !== 'iteration'))], [data]);
  if (monitor.isPending) return <Spinner label="Loading the solver history" />;
  if (!data?.forces.length && !data?.residuals.length) return <p className="hint">Charts appear when the solver writes its first iterations.</p>;
  // Events replay from the start, so once the run has ended the stored verdict is the current one.
  const state = (live && convergence) || data?.convergence || convergence;
  const start = state?.averaging_start ?? state?.averaging?.start;
  return <div className="space-y-4">
    {state && <Notice tone={state.state === 'converged' ? 'good' : state.state === 'runaway' ? 'bad' : 'active'}>
      {state.message || (state.state === 'averaging' ? `Convergence detected at iteration ${start}; averaging the loads.` : state.state === 'converged' ? 'Load convergence detected.' : state.state === 'runaway' ? 'The loads ran away.' : 'Searching for load convergence; the solve stops early once loads settle.')}
    </Notice>}
    <div className="grid gap-4 xl:grid-cols-2">
      <SeriesChart title="Monitored loads" yLabel={[...new Set(forceFields.map((f) => monitored(f, units).unit))].join(', ')} series={forceFields.map((f) => { const { name, factor } = monitored(f, units); return { name, values: data!.forces.filter((r) => r[f] != null).map((r) => [r.iteration, r[f] * factor] as [number, number]) }; })}
        band={start != null ? { start, end: Math.max(...data!.forces.map((r) => r.iteration)), label: 'averaging window' } : null} />
      <SeriesChart title="Residuals" log yLabel="Initial residual" series={residualFields.map((f) => ({ name: f, values: data!.residuals.filter((r) => r[f] != null && r[f] > 0).map((r) => [r.iteration, r[f]] as [number, number]) }))} />
    </div>
  </div>;
}

export function ProgressView({ simulation }: { simulation: Simulation }) {
  const current = useRun(simulation.current_run_id);
  const run = current.data;
  const log = useRunEvents(simulation.current_run_id);
  const mesh = simulation.stages.filter((s) => s.kind === 'mesh').at(-1);
  const meshRun = useRun(simulation.status === 'awaiting_review' ? (mesh?.id || simulation.current_run_id) : null);
  const client = useQueryClient();
  const failed = simulation.status === 'failed';
  const leaked = failed && leakCheck(run)?.status === 'fail';
  const solveRunning = run?.kind === 'solve' && isActive(run.status);
  async function cancel() { try { await post(`/simulations/${simulation.id}/cancel`); client.invalidateQueries({ queryKey: ['simulation'] }); } catch (e) { toast.error(e); } }
  // Iterating stages that can stop early and keep their current solution (worker.STOPPABLE).
  const stoppable = run?.kind === 'solve' && run.status === 'running' && ITERATING.includes(run.stage);
  const stopping = Boolean(run?.finish);
  async function finish() {
    try {
      await post(`/simulations/${simulation.id}/finish`);
      client.invalidateQueries({ queryKey: ['simulation'] }); client.invalidateQueries({ queryKey: ['run'] });
      toast.info('Stopping: the solver writes its current iteration, then the results are packaged.');
    } catch (e) { toast.error(e); }
  }
  async function retry() {
    try { await post(`/runs/${simulation.current_run_id}/retry`); client.invalidateQueries({ queryKey: ['simulation'] }); toast.info('A new attempt is queued; the failed one is kept.'); }
    catch (e) { toast.error(e); }
  }
  return <div className="space-y-4">
    <Card>
      <div className="space-y-4">
        <StageTimeline simulation={simulation} />
        {run && isActive(run.status) && <ProgressBar value={run.progress?.percent ?? 5} label={run.progress?.label} />}
        {simulation.status === 'queued' && !run?.started && <p className="hint">Waiting for the compute worker. Jobs run one at a time per lane.</p>}
        {failed && <Notice tone="bad" title="This attempt failed">{simulation.error || run?.error || 'See the log for details.'}</Notice>}
        <div className="flex flex-wrap gap-2">
          {stoppable && <button className="btn-primary btn-sm" onClick={finish} disabled={stopping}
            title="Write the current iteration, skip any remaining iterating stages and package the results. The run is reported as stopped by you, not as converged.">
            <StopCircle size={13} />{stopping ? 'Stopping…' : 'Stop and use current results'}</button>}
          {(isActive(simulation.status) || simulation.status === 'awaiting_review') && <button className="btn-secondary btn-sm" onClick={cancel}><Square size={13} />Cancel</button>}
          {failed && <button className={cx(leaked ? 'btn-secondary' : 'btn-primary', 'btn-sm')} onClick={retry}><RotateCcw size={13} />Retry as a new attempt</button>}
          {((failed && !leaked) || simulation.status === 'awaiting_review') && simulation.project_id && <Link href={`/setup/${simulation.project_id}`} className="btn-secondary btn-sm" title="Opens the draft this was launched from. This simulation keeps its own settings; launching again makes a new one."><Pencil size={13} />Edit setup</Link>}
        </div>
      </div>
    </Card>
    {simulation.status === 'awaiting_review' && meshRun.data && <MeshReview simulation={simulation} mesh={meshRun.data} />}
    {leaked && <LeakCard simulation={simulation} mesh={run!} />}
    {(solveRunning || run?.kind === 'solve') && <Card title="Solver"><LiveCharts runId={run!.id} live={solveRunning} /></Card>}
    <Card title="Log" actions={run && <span className="hint">{run.kind} · attempt {run.attempt || 1}</span>}>
      <pre className="max-h-72 overflow-auto whitespace-pre-wrap rounded-lg bg-surface-3 p-3 font-mono text-[11px] leading-relaxed text-ink-2" aria-live="polite">{log.join('\n') || 'No log output yet.'}</pre>
    </Card>
  </div>;
}
