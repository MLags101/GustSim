import { memo, useMemo, useState } from 'react';
import type { Forces, Manifest, Run, TransientStats } from '../../api/types';
import { useConvergence, useMonitor, useTransient } from '../../api/queries';
import { usePreferences } from '../../state/preferences';
import { formatQuantity, significant, toDisplay, UNITS } from '../../lib/units';
import { SeriesChart } from '../../charts/SeriesChart';
import { EmptyState, FloatCard, InfoTip, Metric, Notice, Segmented, cx } from '../../ui';
import { AxesOverlay } from '../../viewer/AxesOverlay';
import { ViewerFrame } from '../../viewer/ViewerFrame';
import type { ProbeResult } from '../../viewer/Viewport';
import { useViewerTheme } from '../../viewer/theme';
import { clicked, partLoads, sumLoads, type Frame, type LoadSum, type PartLoad } from './partLoads';

const TYPICAL_CD: [string, number][] = [['Streamlined body', 0.04], ['Sports car', 0.3], ['Family car', 0.33], ['SUV', 0.4], ['Truck', 0.6], ['Upright cyclist', 0.9], ['Cube', 1.05], ['Flat plate', 1.28]];

function CdScale({ cd }: { cd: number }) {
  const pct = (v: number) => `${Math.min(100, (v / 1.5) * 100)}%`;
  return <div>
    <div className="relative mt-6 h-3 rounded-full bg-gradient-to-r from-success-soft via-warning-soft to-danger-soft">
      {TYPICAL_CD.map(([name, v]) => <span key={name} className="absolute top-0 h-3 w-px bg-line-strong" style={{ left: pct(v) }} title={`${name}: ${v}`} />)}
      <span className="absolute -top-6 -translate-x-1/2 rounded-md bg-accent px-1.5 py-0.5 text-[11px] font-bold text-white dark:text-slate-950" style={{ left: pct(cd) }}>{significant(cd, 3)}</span>
      <span className="absolute -top-1 h-5 w-1 -translate-x-1/2 rounded bg-accent" style={{ left: pct(cd) }} />
    </div>
    <div className="relative mt-1 h-10 text-[10px] text-muted">{TYPICAL_CD.filter((_, i) => i % 2 === 0 || i === TYPICAL_CD.length - 1).map(([name, v]) => <span key={name} className="absolute -translate-x-1/2 whitespace-nowrap text-center" style={{ left: pct(v) }}>{name}<br />{v}</span>)}</div>
    <p className="hint">Typical published values for orientation only; they are not GustSim results.</p>
  </div>;
}

const STATE_TONE: Record<string, 'good' | 'warn' | 'bad'> = { converged: 'good', review: 'warn', incomplete: 'warn', unavailable: 'bad' };

function TransientCard({ stats }: { stats: TransientStats }) {
  const units = usePreferences((s) => s.units);
  const history = stats.history;
  const cross = stats.cross_flow || 'lift_n';
  const spectrum = stats.spectra?.[cross];
  const coefficient = (key: string) => stats.statistics?.[key];
  const row = (name: string, key: string) => {
    const s = coefficient(key);
    return s ? <Metric key={key} label={name} value={`${significant(s.mean, 4)} ± ${significant(s.std, 2)}`} /> : null;
  };
  return <FloatCard title="Transient loads">
    <Notice tone={STATE_TONE[stats.state] || 'warn'}>{stats.message}</Notice>
    <div className="grid grid-cols-2 gap-2">
      {row('Cd (mean ± std)', 'cd')}{row('Cl (mean ± std)', 'cl')}
      <Metric label="Strouhal number" value={stats.strouhal != null ? significant(stats.strouhal, 3) : '—'} />
      <Metric label="Dominant frequency" value={stats.dominant_frequency_hz != null ? `${significant(stats.dominant_frequency_hz, 3)} Hz` : '—'} />
    </div>
    <p className="hint">
      {significant(stats.plan.duration_s, 4)} s simulated ({significant(stats.plan.flow_throughs, 3)} domain flow-throughs, {significant(stats.plan.convective_times, 3)} convective times);
      averaged from {significant(stats.plan.average_start - stats.plan.start, 4)} s{stats.periods_in_window != null ? ` over ${significant(stats.periods_in_window, 3)} shedding periods` : ''}.
      St = f·L/U with the reference length.</p>
    {history && <SeriesChart xLabel="Time (s)" yLabel={UNITS.force[units.force]?.label || units.force} height={200}
      series={[{ name: 'drag', values: history.t_s.map((t, i) => [t, toDisplay('force', history.drag_n[i], units.force)] as [number, number]) },
        { name: 'lift', values: history.t_s.map((t, i) => [t, toDisplay('force', history.lift_n[i], units.force)] as [number, number]) }]}
      band={stats.window ? { start: stats.window.start_s, end: stats.window.end_s, label: 'averaging window' } : null} />}
    {spectrum && <SeriesChart xLabel="Frequency (Hz)" yLabel="PSD" log height={180}
      series={[{ name: `${cross.replace('_n', '')} force spectrum`, values: spectrum.frequency_hz.slice(1).map((f, i) => [f, Math.max(spectrum.psd[i + 1], 1e-30)] as [number, number]) }]} />}
  </FloatCard>;
}

const FORCE_AXES: Record<Frame, [string, string, string][]> = {
  wind: [['drag', 'Fx', 'Drag'], ['side', 'Fy', 'Side'], ['lift', 'Fz', 'Lift']],
  object: [['x', 'Fx', 'Backward'], ['y', 'Fy', 'Sideways'], ['z', 'Fz', 'Up']],
};
const MOMENT_AXES: [string, string, string][] = [['roll', 'Mx', 'Roll'], ['pitch', 'My', 'Pitch'], ['yaw', 'Mz', 'Yaw']];
const AXIS_TEXT = ['text-axis-x', 'text-axis-y', 'text-axis-z'];

function Tiles({ axes, value }: { axes: [string, string, string][]; value: (key: string) => string }) {
  return <dl className="grid grid-cols-3 gap-2">{axes.map(([key, symbol, name], i) => <div key={key} className="min-w-0 rounded-lg bg-surface-3 px-2.5 py-2">
    <dt className="flex items-baseline gap-1 text-[11px] text-muted"><span className={cx('text-xs font-bold', AXIS_TEXT[i])}>{symbol}</span>{name}</dt>
    <dd className="mt-0.5 truncate text-sm font-semibold tabular-nums text-ink">{value(key)}</dd></div>)}</dl>;
}

/** Force and moment of the whole model, or of the selected parts together. */
function LoadsCard({ forces, rows, selected, frame, onFrame, onClear }: { forces: Forces; rows: PartLoad[]; selected: string[]; frame: Frame; onFrame: (frame: Frame) => void; onClear: () => void }) {
  const units = usePreferences((s) => s.units);
  const F = (v: number | null | undefined) => formatQuantity('force', v ?? null, units.force), M = (v: number | null | undefined) => formatQuantity('moment', v ?? null, units.moment);
  const chosen = useMemo(() => rows.filter((r) => selected.includes(r.key)), [rows, selected]);
  const selection = useMemo(() => (chosen.length ? sumLoads(chosen, frame) : null), [chosen, frame]);
  const block = forces.frames[frame].total;
  const whole: LoadSum = { force: block.force_n, pressureDrag: forces.frames.wind.total.pressure_n.drag, frictionDrag: forces.frames.wind.total.viscous_n.drag, cd: forces.coefficients.cd, share: null, moment: block.moment_nm };
  const shown = selection ? selection.sum : whole;
  const title = !chosen.length ? 'Whole model' : chosen.length === 1 ? chosen[0].name : `${chosen.length} parts together`;
  return <FloatCard title="Forces" right={<Segmented size="sm" label="Frame" value={frame} onChange={onFrame} options={[{ value: 'wind', label: 'Wind tunnel' }, { value: 'object', label: 'Object' }]} />}>
    <div className="flex min-h-7 items-center justify-between gap-2" aria-live="polite">
      <span className="min-w-0"><span className="block truncate text-sm font-semibold" title={chosen.map((r) => r.name).join(', ')}>{title}</span>
        {chosen.length > 1 && <span className="hint block truncate">{chosen.map((r) => r.name).join(', ')}</span>}</span>
      {chosen.length > 0 ? <button className="btn-secondary btn-sm shrink-0" onClick={onClear}>Clear</button> : <span className="hint shrink-0">Total forces</span>}
    </div>
    {!shown ? <Notice tone="warn" title="No sum for this selection">{selection!.problem}</Notice> : <>
      <Tiles axes={FORCE_AXES[frame]} value={(key) => F(shown.force[key])} />
      {shown.moment ? <Tiles axes={MOMENT_AXES} value={(key) => M(shown.moment![key])} /> : <p className="hint">Moments of single parts are not in this results package.</p>}
      <dl className="space-y-1 text-sm">
        {[['Magnitude', F(Math.hypot(...Object.values(shown.force)))], ['Drag from pressure', F(shown.pressureDrag)], ['Drag from friction', F(shown.frictionDrag)],
          ...(selection ? [['Share of drag', shown.share == null ? '—' : `${(shown.share * 100).toFixed(1)} %`], ['Contribution to Cd', significant(shown.cd, 3)]] : [])]
          .map(([k, v]) => <div key={k} className="flex justify-between gap-3"><dt className="text-muted">{k}</dt><dd className="font-medium tabular-nums">{v}</dd></div>)}
      </dl>
      {!selection && <details><summary className="cursor-pointer text-xs font-semibold text-muted">Pressure and friction by axis</summary>
        <table className="mt-1 w-full text-xs"><thead><tr className="text-right text-muted"><th className="py-1 text-left font-medium">Axis</th><th className="font-medium">Pressure</th><th className="font-medium">Friction</th><th className="font-medium">Total</th></tr></thead>
          <tbody>{FORCE_AXES[frame].map(([key, symbol, name], i) => <tr key={key} className="border-t border-line text-right tabular-nums"><td className={cx('py-1 text-left font-semibold', AXIS_TEXT[i])}>{symbol} <span className="font-normal text-muted">{name}</span></td>
            <td>{F(block.pressure_n[key])}</td><td>{F(block.viscous_n[key])}</td><td className="font-semibold">{F(block.force_n[key])}</td></tr>)}</tbody></table></details>}
    </>}
    <p className="hint">{frame === 'wind' ? 'Wind tunnel: x follows the air, z is up.' : 'Object: x points to the back of the model, z is its up direction.'} Moments are about the reference origin.</p>
  </FloatCard>;
}

/** Every part with its drag. A row and its part in the 3D view are selected and highlighted together. */
function PartsCard({ forces, rows, selected, hovered, onPick, onHover }: { forces: Forces; rows: PartLoad[]; selected: string[]; hovered: string[]; onPick: (key: string, add: boolean) => void; onHover: (keys: string[]) => void }) {
  const unit = usePreferences((s) => s.units.force);
  const largest = Math.max(...rows.map((r) => Math.abs(r.loads?.wind.drag_n || 0)), 1e-12);
  const bar = (v: number) => ({ width: `${(Math.max(0, v) / largest) * 100}%` });
  return <FloatCard title="Drag by part" right={<InfoTip content="Share of the drag on the measured surfaces. Click a row or the part in the 3D view; Ctrl or Shift adds more." />}>
    <ul className="-mx-1.5 max-h-80 overflow-y-auto scrollbar-thin" aria-label="Parts" onMouseLeave={() => onHover([])}>{rows.map(({ key, name, loads }) => { const on = selected.includes(key); return <li key={key}>
      <button type="button" aria-pressed={on} className={cx('block w-full rounded-lg px-1.5 py-1 text-left', on ? 'bg-accent-soft' : hovered.includes(key) && 'bg-surface-3')}
        onClick={(e) => onPick(key, e.ctrlKey || e.metaKey || e.shiftKey)} onMouseEnter={() => onHover([key])} onFocus={() => onHover([key])} onBlur={() => onHover([])}>
        <span className="flex items-baseline justify-between gap-3 text-xs"><span className={cx('truncate', on ? 'font-semibold text-accent-ink' : 'text-ink-2')} title={name}>{name}</span>
          <span className="shrink-0 tabular-nums text-ink-2">{loads ? <>{formatQuantity('force', loads.wind.drag_n, unit)}{loads.share_of_drag != null && <span className="ml-2 inline-block w-11 text-right text-muted">{(loads.share_of_drag * 100).toFixed(1)} %</span>}</> : <span className="text-muted">no loads</span>}</span></span>
        {loads && <span className="mt-1 flex h-1.5 overflow-hidden rounded-full bg-surface-3"><span className={loads.wind.drag_n < 0 ? 'bg-success' : 'bg-indigo-brand'} style={loads.wind.drag_n < 0 ? bar(-loads.wind.drag_n) : bar(loads.wind.pressure_drag_n)} />{loads.wind.drag_n >= 0 && <span className="bg-brand" style={bar(loads.wind.viscous_drag_n)} />}</span>}
      </button></li>; })}</ul>
    <p className="hint"><span className="mr-1 inline-block h-2 w-2 rounded-sm bg-indigo-brand" />pressure <span className="ml-2 mr-1 inline-block h-2 w-2 rounded-sm bg-brand" />friction <span className="ml-2 mr-1 inline-block h-2 w-2 rounded-sm bg-success" />pulls forward. {forces.parts_sum_check && !forces.parts_sum_check.ok ? forces.parts_sum_check.note : 'The parts sum to the drag of the measured surfaces.'}</p>
  </FloatCard>;
}

const Coefficients = memo(function Coefficients({ forces }: { forces: Forces }) {
  const units = usePreferences((s) => s.units);
  const c = forces.coefficients;
  return <>
    {!forces.reference.confirmed && <Notice tone="warn">Coefficients are hidden because the reference area and length were not confirmed in the setup. Forces are still reported.</Notice>}
    {forces.blockage && forces.blockage.ratio > 0.05 && <Notice tone="warn">Blockage {(forces.blockage.ratio * 100).toFixed(1)} %: the virtual wind tunnel is narrow for this model. Corrected Cd ≈ {significant(forces.blockage.cd_corrected, 4)} ({forces.blockage.method}).</Notice>}
    <FloatCard title="Aerodynamic coefficients">
      <div className="grid grid-cols-2 gap-2">
        <Metric emphasis label="Cd" value={significant(c.cd, 4)} help="Drag coefficient: drag / (½ ρ V² A_ref)." />
        <Metric label="CdA" value={formatQuantity('area', c.cda_m2, units.area)} help="Drag area, independent of the reference area: drag / (½ ρ V²)." />
        <Metric label="Cl" value={significant(c.cl, 4)} help="Lift coefficient; positive along the lift direction." />
        <Metric label="Cl front · rear" value={c.cl_front != null ? `${significant(c.cl_front, 3)} · ${significant(c.cl_rear, 3)}` : '—'} help={forces.lift_split ? `Split at ${forces.lift_split.basis === 'axles' ? 'the axles' : 'the model ends (no axles given)'}, wheelbase ${formatQuantity('length', forces.lift_split.wheelbase_m, units.length, 3)}.` : undefined} />
        <Metric label="L/D" value={significant(c.l_over_d, 3)} />
        <Metric label="Frontal area" value={formatQuantity('area', forces.frontal_area_m2, units.area)} />
      </div>
    </FloatCard>
    <FloatCard title="Drag coefficient in context">{c.cd != null ? <CdScale cd={c.cd} /> : <p className="hint">Confirm the reference area to see Cd on the scale.</p>}</FloatCard>
  </>;
});

/** Curves and histories. Kept apart from the selection, which changes while the pointer moves. */
const Charts = memo(function Charts({ run, forces }: { run: Run; forces: Forces }) {
  const units = usePreferences((s) => s.units);
  const convergence = useConvergence(run.id);
  const transient = useTransient(run.id, run.spec?.time?.mode === 'transient');
  const monitor = useMonitor(run.id);
  const force = UNITS.force[units.force]?.label || units.force, F = (v: number) => toDisplay('force', v, units.force);
  const speedCurve = forces.speed_curve;
  // For a transient run the convergence card shows only the steady initialisation.
  const start = transient.data?.plan.start;
  const history = (monitor.data?.forces || []).filter((r) => start == null || r.iteration <= start);
  const averaging = convergence.data?.averaging;
  return <>
    {speedCurve && <FloatCard title="Drag and power against speed">
      <SeriesChart xLabel={`Speed (${units.speed})`} yLabel={force} series={[{ name: `Drag (${force})`, values: speedCurve.points.map((p) => [toDisplay('speed', p.speed_m_s, units.speed), F(p.drag_n)] as [number, number]) }]} height={170} />
      <SeriesChart xLabel={`Speed (${units.speed})`} yLabel={units.power} series={[{ name: `Power (${units.power})`, values: speedCurve.points.map((p) => [toDisplay('speed', p.speed_m_s, units.speed), toDisplay('power', p.power_w, units.power)] as [number, number]) }]} height={170} />
      <p className="hint">{speedCurve.assumption}.</p>
    </FloatCard>}
    {transient.data && <TransientCard stats={transient.data} />}
    <FloatCard title={transient.data ? 'Steady initialisation' : 'Convergence'}>
      {convergence.data && <p className="text-sm text-ink-2">{convergence.data.message}</p>}
      <SeriesChart yLabel={force} series={['drag_n', 'lift_n', 'thrust_n', 'force_n'].filter((k) => history.some((r) => r[k] != null)).map((k) => ({ name: k.replace('_n', ''), values: history.map((r) => [r.iteration, F(r[k])] as [number, number]) }))}
        band={averaging ? { start: averaging.start, end: averaging.end, label: 'averaging window used for the reported loads' } : null} height={200} />
      <p className="hint">{transient.data?.window
        ? `Loads are averaged over the transient window t = ${significant(transient.data.window.start_s, 4)}–${significant(transient.data.window.end_s, 4)} s (time-accurate).`
        : `Loads are averaged over iterations ${forces.averaging.start ?? '—'}–${forces.averaging.end ?? '—'} (${forces.averaging.basis.replace('_', ' ')}).`}</p>
    </FloatCard>
  </>;
});

const NOBODY: string[] = [];
const mix = (a: number[], b: number[], t: number) => a.map((v, i) => Math.round(v + t * (b[i] - v)));

export function ForcesTab({ run, forces, manifest }: { run: Run; forces: Forces | null; manifest: Manifest | null }) {
  const units = usePreferences((s) => s.units);
  const theme = useViewerTheme();
  const [frame, setFrame] = useState<Frame>('wind');
  const [selected, setSelected] = useState(NOBODY);
  const [hovered, setHovered] = useState(NOBODY);
  const [probe, setProbe] = useState<ProbeResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const rows = useMemo(() => (forces ? partLoads(forces, manifest) : []), [forces, manifest]);
  const surface = manifest?.layers.find((l) => l.id === 'surface' && l.url);
  // The part of every triangle; a package without it still has the table.
  const clickable = !!surface?.arrays.some((a) => a.name === 'part_index');
  const layers = useMemo(() => (surface ? [{ id: 'surface', url: `/api/runs/${run.id}/files/${surface.url}`, color: theme.neutral.map((v) => v / 255) as [number, number, number], ambient: 0.35, model: true }] : []), [run.id, surface?.url, theme]);

  if (!forces) {
    const m = run.result?.metrics || {}, F = (v: number | null | undefined) => formatQuantity('force', v ?? null, units.force);
    if (m.drag_n == null && m.thrust_n == null) return <EmptyState title="No force results yet">Forces appear when the results package completes.</EmptyState>;
    return <div className="grid gap-3 p-4 pl-[calc(1rem+var(--viewer-left,0px))] sm:grid-cols-4">
      <Metric label="Drag" value={F(m.drag_n)} /><Metric label="Lift" value={F(m.lift_n)} />
      <Metric label="Cd" value={significant(m.cd, 4)} /><Metric label="Cl" value={significant(m.cl, 4)} />
    </div>;
  }
  const at = (index: number | null | undefined) => (index == null ? NOBODY : rows.filter((r) => r.indices.includes(index)).map((r) => r.key));
  const parts = (keys: string[]) => rows.filter((r) => keys.includes(r.key)).flatMap((r) => r.indices);
  function hover(keys: string[]) { setHovered((old) => (old.join('|') === keys.join('|') ? old : keys)); }
  const axes = forces.frames[frame].axes, center = manifest?.bounds.model[0].map((v, i) => (v + manifest.bounds.model[1][i]) / 2);
  const pointed = probe ? rows.find((r) => r.key === at(probe.partIndex)[0]) : undefined;
  return <div className="absolute inset-0 overflow-y-auto bg-[var(--viewer-bottom)] scrollbar-thin lg:overflow-hidden">
    {surface ? <ViewerFrame className="relative h-[52vh] lg:absolute lg:inset-y-0 lg:left-0 lg:right-[27.5rem] lg:h-auto" layers={layers} bounds={manifest!.bounds.model} presets={manifest!.camera_presets} dimensions={false}
      flow={manifest!.reference.frames.wind.drag} lift={manifest!.reference.frames.wind.lift} loading={loading} error={error} onLoading={setLoading} onError={setError}
      highlight={clickable ? { layerId: 'surface', array: 'part_index', selected: parts(selected), hovered: parts(hovered), colors: { neutral: theme.neutral, selected: theme.selected, highlight: mix(theme.neutral, theme.selected, 0.45) } } : null}
      probeLayer={clickable ? { layerId: 'surface', field: null } : null} onProbe={(hit) => { setProbe(hit); hover(at(hit?.partIndex)); }}
      onPickLayer={(hit, { ctrl, shift }) => { const keys = at(hit.partIndex); if (keys.length) setSelected((now) => clicked(now, keys, ctrl || shift)); }}
      overlay={(view) => <AxesOverlay view={view} origin={center!} axes={(frame === 'wind' ? ['drag', 'side', 'lift'] : ['x', 'y', 'z']).map((k) => axes[k])} labels={['Fx', 'Fy', 'Fz']} />} screenshotName={`${run.spec.name || 'gustsim'}-parts.png`}>
      <p className="pointer-events-none absolute bottom-3 left-1/2 w-max max-w-[calc(100%-1.5rem)] -translate-x-1/2 rounded-full bg-[var(--pill-bar)] px-3.5 py-1 text-xs text-ink-2">
        {clickable ? <>Click a part for its loads. Hold <kbd className="rounded bg-surface px-1 font-semibold">Ctrl</kbd> or <kbd className="rounded bg-surface px-1 font-semibold">Shift</kbd> to add more.</> : 'This results package does not record which part each surface belongs to. Choose parts in the list.'}</p>
      {probe && pointed && <div className="pointer-events-none absolute z-10 rounded-lg bg-surface/95 px-2.5 py-1.5 text-xs shadow-[var(--shadow-float)]" style={{ left: probe.screen.x + 14, top: probe.screen.y + 14 }}>
        <div className="font-semibold">{pointed.name}</div><div className="tabular-nums text-muted">{pointed.loads ? `Drag ${formatQuantity('force', pointed.loads.wind.drag_n, units.force)}` : 'No loads recorded'}</div></div>}
    </ViewerFrame> : <div className="p-6 pl-[calc(1.5rem+var(--viewer-left,0px))] lg:pr-[28rem]"><Notice>{manifest ? 'This results package has no surface to show. Choose parts in the list.' : 'The 3D view appears when the results package is built.'}</Notice></div>}
    <aside className="space-y-2 p-3 pl-[calc(0.75rem+var(--viewer-left,0px))] scrollbar-thin lg:absolute lg:inset-y-0 lg:right-0 lg:w-[27.5rem] lg:overflow-y-auto lg:pl-1" aria-label="Forces">
      <LoadsCard forces={forces} rows={rows} selected={selected} frame={frame} onFrame={setFrame} onClear={() => setSelected(NOBODY)} />
      {rows.length > 0 && <PartsCard forces={forces} rows={rows} selected={selected} hovered={hovered} onHover={hover} onPick={(key, add) => setSelected((now) => clicked(now, [key], add))} />}
      <Coefficients forces={forces} />
      <Charts run={run} forces={forces} />
    </aside>
  </div>;
}
