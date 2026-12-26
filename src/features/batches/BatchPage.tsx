import { Link } from 'wouter';
import { ArrowLeft, Layers } from 'lucide-react';
import { isMissing } from '../../api/client';
import { isActive, useBatch } from '../../api/queries';
import type { MeshStudyState, StudyPath, TrimState } from '../../api/types';
import { usePreferences } from '../../state/preferences';
import { UNITS, formatQuantity, significant, toDisplay } from '../../lib/units';
import { SeriesChart } from '../../charts/SeriesChart';
import { Card, EmptyState, ExperimentalBadge, LoadError, Spinner } from '../../ui';
import { StatusBadge } from '../dashboard/DashboardPage';
import { PARAMETERS } from './BatchDialog';

function axisLabel(path: StudyPath, units: Record<string, string>) {
  const parameter = PARAMETERS.find((p) => p.path === path);
  if (!parameter) return path;
  const unit = parameter.quantity ? UNITS[parameter.quantity][units[parameter.quantity]]?.label : parameter.unit;
  return unit ? `${parameter.label} (${unit})` : parameter.label;
}

/** A parameter value in the user's unit, as a number for the chart axis. */
export function axisNumber(path: StudyPath, value: number, units: Record<string, string>) {
  const quantity = PARAMETERS.find((p) => p.path === path)?.quantity;
  return quantity ? toDisplay(quantity, value, units[quantity]) : value;
}
function displayValue(path: StudyPath, value: number | string, units: Record<string, string>) {
  if (typeof value !== 'number') return value;
  return PARAMETERS.find((p) => p.path === path)?.quantity ? significant(axisNumber(path, value, units), 4) : String(value);
}

const STUDY_STATE: Record<MeshStudyState['state'], string> = {
  running: 'Running: the next level is queued when this one finishes.',
  continue: 'Queuing the next level.',
  independent: 'Mesh independent within the tolerance between the two finest converged levels.',
  budget: 'All levels ran without reaching the tolerance; the result still depends on the mesh.',
  stopped: 'Stopped.',
};

function MeshStudyCard({ study }: { study: MeshStudyState }) {
  const points = study.members.filter((m) => m.value != null && m.cells).map((m) => [m.cells! / 1e6, m.value!] as [number, number]);
  const gci = study.gci;
  return <Card title={`Mesh-independence study · ${study.label}`}>
    <p className={study.state === 'independent' ? 'text-sm font-semibold text-success' : study.state === 'running' || study.state === 'continue' ? 'text-sm text-ink-2' : 'text-sm font-semibold text-warning'}>
      {study.reason || STUDY_STATE[study.state]}{study.change != null ? ` Last change ${(study.change * 100).toFixed(2)} % (tolerance ${(study.settings.tolerance * 100).toFixed(1)} %).` : ''}</p>
    {points.length > 1 && <SeriesChart xLabel="Cells (millions)" yLabel={study.label} height={200} series={[{ name: study.label, values: points }]} />}
    {gci && <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-4">
      <div><dt className="text-muted">GCI (finest)</dt><dd className="font-semibold tabular-nums">{(gci.gci_fine * 100).toFixed(2)} %</dd></div>
      <div><dt className="text-muted">Observed order</dt><dd className="tabular-nums">{significant(gci.order, 3)}{gci.grids < 3 || gci.safety_factor === 3 ? ' (formal)' : ''}</dd></div>
      <div><dt className="text-muted">Extrapolated</dt><dd className="tabular-nums">{gci.extrapolated != null ? significant(gci.extrapolated, 4) : '—'}</dd></div>
      <div><dt className="text-muted">Safety factor</dt><dd className="tabular-nums">{gci.safety_factor}</dd></div>
    </dl>}
    {gci && <p className="hint">{gci.note}. The GCI estimates the discretisation uncertainty of the finest level (Celik et al. 2008); it is not a comparison with a measurement.</p>}
    {study.members.some((m) => m.status === 'completed' && !m.converged) && <p className="hint">Levels whose numerical checks did not pass are shown but left out of the verdict and the GCI.</p>}
  </Card>;
}

const TRIM_STATE: Record<TrimState['state'], string> = {
  running: 'Running: the next attitude is queued when this iteration finishes.', continue: 'Queuing the next attitude.',
  trimmed: 'Trimmed: the pitch and thrust stopped changing.', not_trimmed: 'The iterations ran out before the pitch and thrust settled.',
  stopped: 'Stopped: an iteration did not complete with loads.',
};

function TrimCard({ trim }: { trim: TrimState }) {
  const r = trim.result;
  const unit = usePreferences((s) => s.units.force), force = (n: number) => formatQuantity('force', n, unit, 3);
  return <Card title="Forward-flight trim">
    <p className={trim.state === 'trimmed' ? 'text-sm font-semibold text-success' : trim.state === 'running' || trim.state === 'continue' ? 'text-sm text-ink-2' : 'text-sm font-semibold text-warning'}>{TRIM_STATE[trim.state]}{trim.state === 'stopped' && trim.reason ? ` ${trim.reason}` : ''}</p>
    <div className="overflow-x-auto"><table className="w-full text-sm">
      <thead><tr className="border-b border-line text-left text-xs uppercase tracking-wide text-muted"><th className="py-1.5 pr-4">Iteration</th><th className="pr-4">Pitch</th><th className="pr-4">Front / rear thrust per disk</th><th className="pr-4">Drag</th><th className="pr-4">Lift</th><th>Status</th></tr></thead>
      <tbody>{trim.iterations.map((it) => <tr key={it.id} className="border-b border-line last:border-b-0">
        <td className="py-1.5 pr-4">{it.iteration}</td><td className="pr-4 tabular-nums">{significant(it.pitch_deg, 3)}°</td>
        <td className="pr-4 tabular-nums">{force(it.front_n)} / {force(it.rear_n)}</td>
        <td className="pr-4 tabular-nums">{it.next ? force(it.next.drag_n) : '—'}</td><td className="pr-4 tabular-nums">{it.next ? force(it.next.lift_n) : '—'}</td>
        <td><StatusBadge status={it.status as any} /></td></tr>)}</tbody>
    </table></div>
    {r && <p className="text-sm">Latest estimate: pitch {significant(r.pitch_deg, 3)}°, total thrust {force(r.thrust_n)}, {force(r.front_n)} per front disk and {force(r.rear_n)} per rear disk{r.pitch_balanced ? '' : ' (the disks cannot cancel the pitching moment with positive thrust)'}.</p>}
    <p className="hint">{trim.note}</p>
  </Card>;
}

export default function BatchPage({ id }: { id: string }) {
  const batch = useBatch(id);
  const units = usePreferences((s) => s.units);
  const data = batch.data;
  if (batch.isError && !data) return isMissing(batch.error)
    ? <EmptyState title="Batch not found"><Link href="/" className="btn-primary mt-2">Back to simulations</Link></EmptyState>
    : <div className="mx-auto w-full max-w-xl p-6"><LoadError title="The batch could not be loaded" error={batch.error} onRetry={() => batch.refetch()}> Trying again automatically.</LoadError></div>;
  if (!data) return <div className="grid flex-1 place-items-center"><Spinner label="Loading batch" /></div>;
  const parameters = data.definition.parameters || [];
  const active = data.members.filter((m) => isActive(m.status) || m.status === 'awaiting_review').length;
  const done = data.members.filter((m) => m.status === 'completed').length;
  const numericX = parameters[0] && parameters[0].path !== 'mesh.tier';
  const cd = data.series.find((s) => s.y === 'cd') || data.series.find((s) => s.y === 'drag_n');
  return <div className="mx-auto flex w-full max-w-[1400px] flex-1 flex-col gap-4 px-4 py-4">
    <header className="flex flex-wrap items-start gap-3">
      <Link href="/" className="btn-ghost btn-icon mt-0.5" aria-label="Back to simulations"><ArrowLeft size={18} /></Link>
      <div className="min-w-0 flex-1 space-y-1">
        <h1 className="flex items-center gap-2 text-xl font-semibold"><Layers size={20} className="text-muted" />{data.name}</h1>
        <p className="text-sm text-muted">{data.definition.kind === 'mesh_study' ? 'Mesh-independence study' : data.definition.kind === 'trim' ? 'Forward-flight trim' : `${data.definition.kind === 'sweep' ? 'Sweep' : 'Grid'} of ${parameters.map((p) => axisLabel(p.path, units)).join(' × ')}`} ·
          {' '}{data.members.length} simulations · {done} completed{active ? ` · ${active} in progress` : ''}</p>
        {data.shared_meshes.length > 0 && <p className="hint">{data.members.filter((m) => m.batch?.mesh_from).length} members reuse a mesh built by another member, so the mesh is built and checked once.</p>}
      </div>
    </header>
    {data.mesh_study && <MeshStudyCard study={data.mesh_study} />}
    {data.trim && <TrimCard trim={data.trim} />}
    {cd && numericX && cd.points.length > 1 && <Card title={cd.y === 'cd' ? 'Drag coefficient' : 'Drag'}>
      <SeriesChart xLabel={axisLabel(cd.x, units)} yLabel={cd.y === 'cd' ? 'Cd' : UNITS.force[units.force]?.label || 'N'} height={220}
        series={[{ name: cd.y === 'cd' ? 'Cd' : 'drag', values: cd.points.map((p) => [axisNumber(cd.x, Number(p.x), units),
          cd.y === 'cd' ? p.y : toDisplay('force', p.y, units.force)] as [number, number]) }]} />
      <p className="hint">Each point is one simulation's averaged result; a line only joins completed members and does not interpolate physics.</p>
    </Card>}
    <Card title="Members" pad={false}>
      <div className="overflow-x-auto"><table className="w-full text-sm">
        <thead><tr className="border-b border-line text-left text-xs uppercase tracking-wide text-muted">
          {parameters.map((p) => <th key={p.path} className="px-4 py-2 font-semibold">{axisLabel(p.path, units)}</th>)}
          <th className="px-4 py-2 font-semibold">Status</th><th className="px-4 py-2 font-semibold">Cd</th><th className="px-4 py-2 font-semibold">Drag</th>
          <th className="px-4 py-2 font-semibold">Mesh</th><th className="px-4 py-2" /></tr></thead>
        <tbody>{data.members.map((m) => <tr key={m.id} className="border-b border-line last:border-b-0">
          {parameters.map((p) => <td key={p.path} className="px-4 py-2.5 tabular-nums">{m.batch?.values?.[p.path] != null ? displayValue(p.path, m.batch.values[p.path], units) : '—'}</td>)}
          <td className="px-4 py-2.5"><span className="inline-flex items-center gap-1.5"><StatusBadge status={m.status} />{m.experimental.length > 0 && <ExperimentalBadge />}</span></td>
          <td className="px-4 py-2.5 tabular-nums">{m.headline.cd != null ? significant(m.headline.cd, 4) : '—'}</td>
          <td className="px-4 py-2.5 tabular-nums">{formatQuantity('force', m.headline.drag_n ?? null, units.force)}</td>
          <td className="px-4 py-2.5 text-muted">{m.batch?.mesh_from ? 'shared' : 'own'}</td>
          <td className="px-4 py-2.5 text-right"><Link href={`/simulations/${m.id}`} className="btn-ghost btn-sm">Open</Link></td>
        </tr>)}</tbody>
      </table></div>
    </Card>
    <p className="hint">Every member keeps its own snapshot, evidence and validation status; experimental validation is pending for all of them.</p>
  </div>;
}
