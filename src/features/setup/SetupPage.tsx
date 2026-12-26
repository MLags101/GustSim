import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Link, useLocation } from 'wouter';
import { ArrowLeft, Check, CircleAlert, Clock, Cpu, Crosshair, Download, Layers3, MemoryStick, RefreshCw, Rocket, RotateCw } from 'lucide-react';
import { download, isMissing } from '../../api/client';
import { useHealth, useScene } from '../../api/queries';
import type { CameraPreset, Finding, Vec3 } from '../../api/types';
import { usePreferences } from '../../state/preferences';
import { formatFine, formatQuantity, formatSize, significant } from '../../lib/units';
import { transformMatrix } from '../../lib/euler';
import { Badge, Check as CheckBox, EmptyState, ExperimentalBadge, Field, LoadError, Notice, NumberField, QuantityField, Segmented, Spinner, Switch, VectorField, cx, toast, useRadioKeys } from '../../ui';
import { ViewerFrame } from '../../viewer/ViewerFrame';
import { GizmoOverlay } from '../../viewer/GizmoOverlay';
import { movedBounds } from '../../viewer/sceneGeometry';
import type { AnchorPosition } from '../../viewer/Viewport';
import { useViewerTheme } from '../../viewer/theme';
import { groupIndex, groupsFor, leafParts, partOfSurface, surfaceLabels, withPatches, withoutPatches } from './parts';
import { ModelSection, type ModelView } from './ModelSection';
import { openingCamera, openingOutline, openingsOf } from './openings';
import { usePreparations } from './preparation';
import { Step } from './Step';
import { SurfaceSelect } from './SurfaceSelect';
import { GizmoBar, useGizmo } from './GizmoControls';
import { elementShapes } from './gizmos';
import { OrientationSection } from './OrientationSection';
import { SituationSection } from './SituationSection';
import { DesignEditor, DisksEditor, OpeningsEditor, RadiatorsEditor, RotorsEditor, WheelsEditor } from './ElementsEditor';
import { BatchDialog } from '../batches/BatchDialog';
import { RotorCard } from './RotorCard';
import { useAgentBridge } from '../../agent/BrowserTools';
import { compressible as isCompressible, defaultMach, elementsFor, useSetup, type SetupState, type Tier } from './useSetup';

const DIRECTIONS: [string, Vec3, Vec3][] = [
  ['+X', [1, 0, 0], [0, 0, 1]], ['−X', [-1, 0, 0], [0, 0, 1]], ['+Y', [0, 1, 0], [0, 0, 1]],
  ['−Y', [0, -1, 0], [0, 0, 1]], ['+Z', [0, 0, 1], [1, 0, 0]], ['−Z', [0, 0, -1], [1, 0, 0]],
];
/** Unit flow direction from the spec's angles (mirrors models.Flow.velocity). */
const flowDirection = (alphaDeg: number, betaDeg: number) => {
  const a = (alphaDeg * Math.PI) / 180, b = (betaDeg * Math.PI) / 180;
  return [Math.cos(a) * Math.cos(b), Math.sin(b), Math.sin(a) * Math.cos(b)];
};
const same = (a: number[], b: number[]) => a.every((v, i) => Math.abs(v - b[i]) < 1e-9);

function FlowSection({ s }: { s: SetupState }) {
  const intent = s.intent!;
  const geometry = s.geometry.data!;
  const patches = useMemo(() => geometry.patches.map((p) => p.name), [geometry]);
  const labels = useMemo(() => surfaceLabels(geometry), [geometry]);
  const unit = usePreferences((u) => u.units.speed);
  return <Step n={4} id="incident-flow" title={intent.kind === 'pipe' ? 'Flow through the model' : intent.kind === 'propeller' ? 'Rotor and inflow' : 'Speed and direction'}>
    {intent.kind === 'aerodynamics' && <>
      {isCompressible(intent)
        ? <NumberField label="Flight Mach number" value={intent.mach ?? defaultMach(intent)} min={0.05} max={6} step={0.05}
            onChange={(mach) => s.setIntent({ mach })}
            hint={(s.spec as any)?.flow?.speed ? `${formatQuantity('speed', (s.spec as any).flow.speed, unit)} at a speed of sound of ${formatQuantity('speed', (s.spec as any).fluid.speed_of_sound, unit)}.` : undefined} />
        : <QuantityField label="Travel speed" quantity="speed" value={intent.speed} min={0} onChange={(speed) => s.setIntent({ speed })} />}
      <Field label="Direction of travel" hint="The model moves this way; air comes from the opposite side. Arrows in the 3D view show the incoming flow.">
        <div className="flex flex-wrap gap-1.5">{DIRECTIONS.map(([label, direction, lift]) => <button key={label} className={cx('btn-secondary btn-sm', same(intent.direction, direction) && 'border-accent bg-accent-soft text-accent-ink')} onClick={() => s.setIntent({ direction, lift_axis: lift })}>{label}</button>)}</div>
      </Field>
      <details><summary className="cursor-pointer text-sm font-semibold text-ink-2">Custom directions</summary>
        <div className="mt-3 grid gap-3"><VectorField label="Travel direction" value={intent.direction} onChange={(direction) => s.setIntent({ direction })} />
          <VectorField label="Lift direction (perpendicular to travel)" value={intent.lift_axis} onChange={(lift_axis) => s.setIntent({ lift_axis })} /></div></details>
    </>}
    {intent.kind === 'propeller' && <>
      <RotorCard s={s} />
      {isCompressible(intent)
        ? <NumberField label="Axial inflow Mach number" value={intent.mach ?? defaultMach(intent)} min={0.01} max={1} step={0.01} onChange={(mach) => s.setIntent({ mach })}
            hint="Compressible rotors need some inflow (no hover). The blade tips add their own speed; the review shows the tip Mach." />
        : <QuantityField label="Axial inflow (0 = still fluid, e.g. a hovering drone)" quantity="speed" value={intent.speed} min={0} onChange={(speed) => s.setIntent({ speed })}
            hint="Air coming towards the rotor along its axis, e.g. the flight speed of a propeller aircraft." />}
    </>}
    {intent.kind === 'pipe' && <>
      <div className="grid gap-3 sm:grid-cols-2">
        {(['inlet', 'outlet'] as const).map((end) => <div key={end} className="space-y-1.5">
          <SurfaceSelect label={end === 'inlet' ? 'Inlet surface' : 'Outlet surface'} value={intent[end]} onChange={(name) => s.setIntent({ [end]: name })} names={patches} labels={labels} placeholder={`Choose the ${end} cap`} />
          <button className={cx(s.placing === end ? 'btn-primary' : 'btn-ghost', 'btn-sm')} onClick={() => s.setPlacing(s.placing === end ? null : end)}><Crosshair size={13} />{s.placing === end ? `Click the ${end} in the 3D view…` : `Pick the ${end} in 3D`}</button>
        </div>)}
      </div>
      <Field label="Driving condition"><Segmented label="Driving condition" value={intent.driving} onChange={(driving) => s.setIntent({ driving })} options={[
        { value: 'speed', label: 'Inlet speed' }, { value: 'flow', label: 'Volume flow' }, { value: 'pressure', label: 'Pressures' }]} /></Field>
      {intent.driving === 'flow' ? <QuantityField label="Volume flow" quantity="flow" value={intent.flow_rate} onChange={(flow_rate) => s.setIntent({ flow_rate })} />
        : <QuantityField label={intent.driving === 'pressure' ? 'Reference speed estimate (turbulence only)' : 'Mean inlet speed'} quantity="speed" value={intent.speed} onChange={(speed) => s.setIntent({ speed })} />}
      {intent.driving === 'pressure' && <QuantityField label="Inlet total pressure (gauge)" quantity="pressure" value={intent.inlet_pressure_pa} onChange={(inlet_pressure_pa) => s.setIntent({ inlet_pressure_pa })} />}
      <QuantityField label="Outlet static pressure (gauge)" quantity="pressure" value={intent.outlet_pressure_pa} onChange={(outlet_pressure_pa) => s.setIntent({ outlet_pressure_pa })} />
    </>}
  </Step>;
}

function ElementsSection({ s }: { s: SetupState }) {
  const intent = s.intent!;
  const rotation = (s.spec as any)?.rotation;
  const unit = usePreferences((u) => u.units.length), long = (v: number) => formatQuantity('length', v, unit, 3);
  return <Step n={5} id="rotating-region" title="Elements" description="Wheels, rotors, radiators and openings. Each element is experimental until its benchmark passes.">
    {intent.kind === 'propeller' ? <div className="rounded-xl border border-line bg-surface-2 p-3.5 text-sm">
      <div className="flex items-center gap-2 font-semibold"><RotateCw size={16} className="text-coral" />Rotating region (steady MRF)</div>
      {rotation?.enabled ? <p className="mt-1 text-ink-2">{intent.patches.length} rotating surfaces · {significant(Math.abs(intent.rpm), 5)} RPM · region radius {long(rotation.radius)}, length {long(rotation.length)} · blade radius {long(rotation.blade_radius)}.</p>
        : <p className="hint mt-1">Select the rotating parts under Model to fit the region.</p>}
      <p className="hint mt-1">A frozen-rotor (MRF) solution predicts mean thrust and torque at one blade position; blade-passing unsteadiness is not resolved.</p>
    </div> : null}
    {intent.kind === 'propeller' && <RotorsEditor s={s} />}
    {intent.kind === 'aerodynamics' && <DisksEditor s={s} />}
    {intent.kind === 'aerodynamics' && <WheelsEditor s={s} />}
    {intent.kind !== 'pipe' && <RadiatorsEditor s={s} />}
    {intent.kind !== 'propeller' && <OpeningsEditor s={s} />}
    {intent.kind === 'aerodynamics' && <DesignEditor s={s} />}
  </Step>;
}

const TIER_TEXT: Record<string, string> = {
  basic: 'Quick concept comparisons. Coarse surface cells; trends over absolute values.',
  regular: 'Design work. Finer surface and a nested wake refinement.',
  advanced: 'Detailed study. Fine cells and three wake boxes; limited by this computer’s memory.',
};

function AccuracySection({ s }: { s: SetupState }) {
  const intent = s.intent!;
  // Without a setup there is nothing to estimate; the numbers of an earlier one would mislead.
  const estimate = s.spec ? s.estimate.data : undefined;
  const outdated = !!estimate && !s.estimate.current;
  const tiers = useRadioKeys(intent.tier, [{ value: 'basic' }, { value: 'regular' }, { value: 'advanced' }] as { value: Tier }[], (tier) => s.setIntent({ tier }));
  const units = usePreferences((u) => u.units);
  const minutes = (m: number) => m < 60 ? `${Math.max(1, Math.round(m))} min` : `${(m / 60).toFixed(1)} h`;
  return <Step n={6} id="mesh-resolution" title="Accuracy" description="Sets the mesh and solver effort. Estimates calibrate from your past runs on this computer." aside={estimate && <span className="chip">{estimate.basis === 'calibrated' ? `Calibrated · ${estimate.samples} runs` : 'Heuristic estimate'}</span>}>
    <div className="grid gap-3 sm:grid-cols-3" role="radiogroup" aria-label="Accuracy">
      {(['basic', 'regular', 'advanced'] as Tier[]).map((tier) => {
        const e = estimate?.tiers.find((t) => t.tier === tier);
        const active = intent.tier === tier;
        return <button key={tier} {...tiers({ value: tier })} type="button" role="radio" aria-checked={active} onClick={() => s.setIntent({ tier })}
          className={cx('rounded-xl border p-3.5 text-left transition', active ? 'border-accent bg-accent-soft ring-2 ring-accent/30' : 'border-line hover:border-accent/60')}>
          <div className="flex items-center justify-between"><span className="font-semibold capitalize">{tier}</span>{active && <Check size={16} className="text-accent" />}</div>
          <p className="hint mt-1 min-h-[2.5rem]">{TIER_TEXT[tier]}</p>
          {e ? <dl className={cx('mt-2 space-y-1 text-xs text-ink-2', outdated && 'opacity-50')} title={outdated ? 'Updating for the current setup' : undefined}>
            <div className="flex items-center gap-1.5"><Layers3 size={13} className="text-muted" />{significant(e.cells.expected / 1e6, 2)} M cells</div>
            <div className="flex items-center gap-1.5"><Clock size={13} className="text-muted" />~{minutes(e.runtime_min.mesh + e.runtime_min.solve + e.runtime_min.post)}</div>
            <div className="flex items-center gap-1.5"><MemoryStick size={13} className="text-muted" />{significant(Math.max(e.memory_gb.mesh, e.memory_gb.solve), 2)} GB</div>
            {e.time_steps != null && <div className="text-muted">≈ {significant(e.time_steps, 2)} time steps</div>}
            {!e.feasible && <div className="text-danger">{e.reason}</div>}
          </dl> : <div className="mt-2">{s.estimate.failed || !s.spec ? <span className="hint">{s.spec ? 'No estimate' : s.previewError ? 'Estimated once the setup is complete' : ''}</span> : <Spinner label="Estimating" />}</div>}
        </button>;
      })}
    </div>
    {s.estimate.failed && <LoadError title="The mesh size could not be estimated" error={s.estimate.error} onRetry={() => s.estimate.refetch()} />}
    <div className="flex items-center gap-2">
      <button className={cx('btn-ghost btn-sm', intent.tier === 'custom' && 'bg-surface-3')} onClick={() => s.setIntent({ tier: 'custom' })}><Cpu size={14} />Custom mesh settings</button>
      {estimate && <span className="hint">Surface cells ≈ {formatFine(estimate.surface_cell_m, units.length)} · first layer {formatFine(estimate.first_layer_m, units.length, 2)}</span>}
    </div>
    {intent.tier === 'custom' && <div className="grid gap-3 rounded-xl border border-line p-3 sm:grid-cols-3">
      {([['base_cells', 'Background cells (longest side)'], ['surface_level', 'Surface refinement level'], ['feature_level', 'Edge refinement level'], ['body_level', 'Body box level'], ['layers', 'Near-wall layers'], ['max_cells', 'Cell budget']] as const).map(([key, label]) =>
        <NumberField key={key} label={label} value={(s.overrides.mesh?.[key] ?? (s.spec as any)?.mesh?.[key]) as number} step={1} onChange={(v) => s.setOverrides({ mesh: { ...(s.overrides.mesh || {}), [key]: v } })} />)}
    </div>}
    <div className="rounded-xl border border-line bg-surface-2 p-3">
      <label className="flex items-center justify-between gap-3 text-sm font-semibold text-ink-2">
        <span className="flex items-center gap-2">Stop when the forces converge {s.earlyStopMaturity !== 'core' && <ExperimentalBadge />}</span>
        <Switch checked={!!(s.spec as any)?.convergence?.enabled} onChange={(early_stop) => s.setOverrides({ early_stop })} label="Stop when the forces converge" />
      </label>
      <p className="hint mt-1">Ends the solve once drag and lift settle and averages them over a window, often well before the iteration limit. Off, the solve runs the full {significant((s.spec as any)?.solver?.iterations, 4)} iterations and still reports the converged-window average.</p>
    </div>
    <p className="hint">Accuracy tiers do not guarantee accuracy; a mesh study (Basic vs Regular vs Advanced) shows how much the result still depends on the mesh.</p>
  </Step>;
}

function FindingRow({ finding }: { finding: Finding }) {
  const tone = finding.status === 'fail' ? 'text-danger' : finding.status === 'review' ? 'text-warning' : finding.status === 'pass' ? 'text-success' : 'text-muted';
  return <li className="flex items-start gap-2 text-sm">
    <span className={cx('mt-0.5 shrink-0 text-xs font-bold uppercase', tone)}>{finding.status === 'fail' ? 'Fix' : finding.status === 'review' ? 'Review' : finding.status === 'pass' ? 'OK' : 'Note'}</span>
    <span className="flex-1 text-ink-2">{finding.detail}</span>
    {finding.control && finding.status !== 'pass' && <button className="text-xs font-semibold text-accent-ink hover:underline" onClick={() => document.getElementById(finding.control!)?.scrollIntoView({ behavior: 'smooth', block: 'start' })}>Go to</button>}
  </li>;
}

/** The full configuration as text. Built only while open: a large assembly makes it megabytes long. */
function ConfigurationJson({ value }: { value: unknown }) {
  const [open, setOpen] = useState(false);
  return <details className="mt-3" onToggle={(e) => setOpen(e.currentTarget.open)}><summary className="cursor-pointer text-xs font-semibold text-muted">Full configuration (JSON)</summary>
    {open && <pre className="mt-2 max-h-72 overflow-auto rounded-lg bg-surface-3 p-3 text-[11px]">{JSON.stringify(value, null, 2)}</pre>}</details>;
}

function ReviewSection({ s }: { s: SetupState }) {
  const spec: any = s.spec;
  const report = s.report;
  const health = useHealth();
  const [, navigate] = useLocation();
  const [busy, setBusy] = useState(false);
  const [batching, setBatching] = useState(false);
  const units = usePreferences((u) => u.units);
  // One fact can come from two checks; the list shows it once.
  const findings = (report?.findings || []).filter((f, i, all) => f.status !== 'pass' && all.findIndex((other) => other.detail === f.detail) === i);
  const failing = findings.filter((f) => f.status === 'fail');
  const canLaunch = s.settled && !!report?.valid && s.attested.dims && s.acknowledged && !busy;
  const experimental = report?.physics_maturity === 'experimental';
  async function launch() {
    setBusy(true);
    try { const simulation = await s.launch(); navigate(`/simulations/${simulation.id}`); }
    catch (e) { toast.error(e); setBusy(false); }
  }
  async function caseOnly() {
    try { const run: any = await s.caseOnly(); await download(`/runs/${run.id}/export/case`, 'gustsim-case.zip'); } catch (e) { toast.error(e); }
  }
  const rows: [string, string][] = spec ? [
    ['Fluid', `${spec.fluid.name === 'water' ? 'Water' : 'Air'} · ρ ${significant(spec.fluid.density, 4)} kg/m³ · μ ${significant(spec.fluid.dynamic_viscosity, 3)} Pa·s`],
    ['Flow', `${formatQuantity('speed', spec.flow.speed, units.speed)} · ${spec.flow.turbulence === 'laminar' ? 'laminar' : 'k–ω SST'}`],
    ['Reynolds number', report?.reynolds ? significant(report.reynolds, 3) : '—'],
    ...(spec.compressible ? [['Free stream', `Mach ${significant(spec.flow.speed / spec.fluid.speed_of_sound, 3)} · ${formatQuantity('pressure', spec.compressible.pressure_pa, units.pressure)} · ${significant(spec.compressible.temperature_k, 4)} K`] as [string, string],
      ['Regime', `${spec.compressible.regime === 'supersonic' ? 'Supersonic · rhoCentralFoam' : 'Transonic · rhoSimpleFoam'} · experimental`] as [string, string]] : []),
    ['Wind tunnel', formatSize(spec.domain.maximum.map((v: number, i: number) => v - spec.domain.minimum[i]), units.length)],
    ['Reference area · length', `${formatQuantity('area', spec.references.area, units.area)} · ${formatQuantity('length', spec.references.length, units.length)}`],
  ] : [];
  return <Step n={7} id="reference-quantities" title="Review and launch" description="Confirm what GustSim inferred, then start the simulation.">
    {s.previewUnavailable ? <LoadError title="The setup could not be built" error={s.previewError} onRetry={() => s.preview.refetch()} />
      : s.previewError ? <Notice tone="warn" title="Complete the setup">{s.previewError}</Notice> : !spec ? <Spinner label="Building the setup" /> : <>
      <dl className="grid gap-x-6 gap-y-1.5 text-sm sm:grid-cols-2">{rows.map(([k, v]) => <div key={k} className="flex justify-between gap-3 border-b border-line py-1"><dt className="text-muted">{k}</dt><dd className="text-right font-medium tabular-nums">{v}</dd></div>)}</dl>
      <details id="domain-fluid-region" className="rounded-xl border border-line px-3 py-2">
        <summary className="cursor-pointer text-sm font-semibold">Reference values and advanced settings</summary>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <VectorField length label="A point inside the fluid" value={s.overrides.fluid_point || spec.domain.fluid_point} onChange={(v) => s.setOverrides({ fluid_point: v })} />
          <NumberField quantity="area" label="Reference area" value={s.overrides.reference_area || spec.references.area} onChange={(v) => s.setOverrides({ reference_area: v })} hint="Defaults to the frontal area along the travel direction." />
          <NumberField quantity="length" label="Reference length" value={s.overrides.reference_length || spec.references.length} onChange={(v) => s.setOverrides({ reference_length: v })} />
          <NumberField label="Iteration limit" value={s.overrides.iterations || spec.solver.iterations} step={100} onChange={(v) => s.setOverrides({ iterations: v })} hint="Convergence detection usually stops earlier." />
          <NumberField label="CPU processes" value={s.overrides.processes || spec.solver.processes} step={1} min={1} max={64} onChange={(v) => s.setOverrides({ processes: v })} />
          <NumberField label="Automatic retries on failure" value={s.overrides.auto_retry ?? spec.solver.auto_retry ?? 0} step={1} min={0} max={3} onChange={(v) => s.setOverrides({ auto_retry: v })} hint="Each retry is a new attempt with recorded setting changes." />
        </div>
        <ConfigurationJson value={(s.settled && report?.resolved_spec) || spec} />
      </details>
      {s.validationError && <LoadError title="The setup could not be checked" error={s.validationError} onRetry={() => s.validation.refetch()} />}
      {!report && s.updating && <Spinner label="Checking the setup" />}
      {report && !s.validationError && <div className={cx(s.updating && 'opacity-60')} aria-busy={s.updating}>
        <div className="mb-2 flex items-center gap-2"><h3 className="label mb-0">Checks</h3>
          {s.updating ? <Badge tone="active"><RefreshCw size={12} className="animate-spin" />Updating</Badge> : report.valid ? <Badge tone="good">Ready to mesh</Badge> : <Badge tone="bad">{failing.length} to fix</Badge>}
          {experimental && <ExperimentalBadge />}</div>
        {findings.length ? <ul className="space-y-1.5">{findings.map((f, i) => <FindingRow key={f.code + i} finding={f} />)}</ul> : <p className="hint">All checks pass.</p>}
      </div>}
      <div className="space-y-1 rounded-xl border border-line bg-surface-2 p-3">
        <CheckBox checked={s.attested.dims} disabled={!s.confirmable} onChange={(dims) => s.attest({ dims })}>I checked the model size, the flow direction, the selected parts and the point inside the fluid.</CheckBox>
        {spec.use_case?.kind !== 'pipe' && <CheckBox checked={s.attested.refs} disabled={!s.confirmable} onChange={(refs) => s.attest({ refs })}>The reference area and length are right for drag and lift coefficients (without this, forces are still reported).</CheckBox>}
        {s.reviewNeeded && <CheckBox checked={s.acknowledged} disabled={!s.settled} onChange={s.acknowledge}>I read the items marked “Review” above{experimental ? ', including the experimental physics,' : ''} and want to continue.</CheckBox>}
      </div>
      <div className="flex flex-wrap items-center gap-2" data-tour="launch">
        <button className="btn-primary px-5 py-2.5" disabled={!canLaunch} onClick={launch}><Rocket size={16} />{busy ? 'Starting…' : 'Launch simulation'}</button>
        <button className="btn-secondary" disabled={!canLaunch} onClick={() => setBatching(true)}><Layers3 size={15} />Launch a batch…</button>
        <button className="btn-secondary" disabled={!s.settled || !report?.valid} onClick={caseOnly}><Download size={15} />Download OpenFOAM case only</button>
        {!health.data?.worker.online && <span className="hint">The compute worker is offline: the simulation will wait in the queue.</span>}
      </div>
      {!canLaunch && report?.valid && <p className="hint">{s.updating ? 'Updating: the checks are catching up with your last change.' : !s.settled ? 'Launch is available once the setup has been checked.' : !s.attested.dims ? 'Tick the confirmation above to launch.' : !s.acknowledged ? 'Acknowledge the review items to launch.' : ''}</p>}
      {batching && <BatchDialog s={s} onClose={() => setBatching(false)} onLaunched={(id) => navigate(`/batches/${id}`)} />}
      <p className="hint">The simulation meshes, checks the mesh (continuing automatically when the mesh has no findings), solves until the forces converge, then builds the results and the PDF report. Completed results are not experimentally validated.</p>
    </>}
  </Step>;
}

/** A pin on the chosen opening. It is drawn over the 3D view, so it shows where the opening is even
 *  when other parts are in front of it. */
function OpeningPin({ sink, text }: { sink: RefObject<((positions: Record<string, AnchorPosition>) => void) | null>; text: string }) {
  const [at, setAt] = useState<AnchorPosition | null>(null);
  useEffect(() => { sink.current = (positions) => setAt(positions.opening || null); return () => { sink.current = null; }; }, [sink]);
  if (!at?.visible) return null;
  return <span className="pointer-events-none absolute flex -translate-x-1/2 -translate-y-full flex-col items-center" style={{ left: at.x, top: at.y }}>
    <span className="rounded-md bg-danger px-2 py-0.5 text-[11px] font-semibold text-white shadow-md">{text}</span><span className="h-3 w-0.5 bg-danger" /></span>;
}

/** What a duplicated simulation's draft could not take over. */
function OriginNotice({ s }: { s: SetupState }) {
  const origin = s.workspace?.origin;
  if (!origin || (origin.basis === 'spec' && !origin.differs.length)) return null;
  const shown = origin.differs.slice(0, 8);
  return <Notice tone="warn" title={`This draft differs from “${origin.name}”`}>
    {origin.basis === 'spec' ? <>These settings of that simulation could not be carried over: {shown.join(', ')}{origin.differs.length > shown.length ? ` and ${origin.differs.length - shown.length} more` : ''}. Check them before comparing results.</>
      : origin.basis === 'draft' ? 'Its configuration could not be read as a guided setup, so this starts from the draft it was launched from, which may have changed since.'
      : 'Its configuration could not be read as a guided setup, so only the model was carried over. Set the flow and elements again.'}
    <div className="mt-2"><button className="btn-secondary btn-sm" onClick={() => s.update({ origin: undefined })}>Got it</button></div>
  </Notice>;
}

function SaveChip({ s }: { s: SetupState }) {
  const { status, error } = s.saveState;
  if (status !== 'error') return <span className="chip shrink-0" role="status">{status === 'saved' ? 'Draft · saved' : 'Draft · saving…'}</span>;
  return <button className="chip shrink-0 border-danger/40 bg-danger-soft text-danger" role="alert" title={`${error}. Click to try again.`} onClick={s.saveNow}><CircleAlert size={13} />Not saved · retry</button>;
}

const NONE: string[] = [];
/** Parts picked to be left out, in the colour of a removal. */
const LEFT_OUT = [220, 60, 60];

export default function SetupPage({ projectId, step }: { projectId: string; step?: string }) {
  const s = useSetup(projectId);
  const theme = useViewerTheme();
  const [hidden, setHidden] = useState<string[]>([]);
  const [transform, setTransform] = useState<{ rotation: Vec3; scale: number }>({ rotation: [0, 0, 0], scale: 1 });
  const [showDomain, setShowDomain] = useState(false);
  const [leaving, setLeaving] = useState<string[] | null>(null);
  const [showResult, setShowResult] = useState(true);
  const [opening, setOpening] = useState<number | null>(null);
  const [camera, setCamera] = useState<{ camera: CameraPreset | null; exact: boolean; nonce: number } | null>(null);
  const geometry = s.geometry.data;
  const intent = s.intent;
  const spec: any = s.spec;
  // Hidden parts, an unapplied rotation and a chosen opening belong to the model they were set on.
  useEffect(() => { setHidden([]); setTransform({ rotation: [0, 0, 0], scale: 1 }); setLeaving(null); setOpening(null); }, [geometry?.id]);
  // A finished revision on offer is shown first; the comparison card switches between the two.
  const preparation = usePreparations((p) => p.byKey[`${projectId}:${geometry?.id}`]);
  const result = preparation?.stage === 'ready' && !preparation.adopt ? preparation.result : undefined;
  useEffect(() => { setShowResult(true); setOpening(null); }, [result?.id]);
  const resultScene = useScene(result?.id);
  const compared = !!result && showResult && !!resultScene.data;
  // Parts the fix rebuilt stand out from the ones that kept their exact shape.
  const rebuiltGroups = useMemo(() => {
    const names = new Set(result?.wrap?.components || []);
    return result ? groupsFor(groupIndex(result), leafParts(result).filter((p) => names.has(p.name)).flatMap((p) => p.patches)) : [];
  }, [result]);
  const groups = useMemo(() => groupIndex(geometry), [geometry]);
  const owners = useMemo(() => (geometry ? partOfSurface(geometry) : null), [geometry]);
  const patches = leaving || intent?.patches || NONE;
  const selectedGroups = useMemo(() => groupsFor(groups, patches), [groups, patches]);
  const hiddenGroups = useMemo(() => groupsFor(groups, hidden), [groups, hidden]);
  const elements = s.overrides.elements;
  const highlightGroups = useMemo(() => groupsFor(groups, [...(elements?.wheels || []).filter((w) => w.rotating).flatMap((w) => w.patches), ...(elements?.rotating_zones || []).flatMap((z) => z.patches), ...(intent?.kind === 'pipe' ? [intent.inlet, intent.outlet] : [])]), [groups, elements?.wheels, elements?.rotating_zones, intent?.kind, intent?.inlet, intent?.outlet]);
  const matrix = useMemo(() => (transform.scale !== 1 || transform.rotation.some((v) => v) ? transformMatrix(transform.rotation, transform.scale) : null), [transform]);
  const units = usePreferences((u) => u.units);
  const scene = s.scene.data;
  // The box around the model as it is shown, so its size and the ground follow a previewed turn.
  const bounds = useMemo(() => (geometry ? matrix && scene ? movedBounds(scene, matrix) : geometry.bounds : undefined), [geometry, scene, matrix]);
  const size = bounds ? bounds[1].map((v, i) => v - bounds[0][i]) : [0, 0, 0];
  const gizmo = useGizmo(s, transform, setTransform);
  const shapes = useMemo(() => elementShapes(elementsFor(intent?.kind, intent?.ground, elements || {}), gizmo.target ? gizmo.id : null, matrix, transform), [intent?.kind, intent?.ground, elements, gizmo.id, gizmo.target, matrix, transform]);
  const outlines = useMemo(() => {
    if (!geometry || !scene || compared) return null;
    const every = openingOutline(geometry, scene, { color: [0.86, 0.15, 0.15], width: 2 });
    const one = opening === null ? null : openingOutline(geometry, scene, { color: [0.98, 0.45, 0.09], width: 5 }, opening);
    return [every, one].filter((o) => o !== null);
  }, [geometry, scene, opening, compared]);
  const pinned = !compared && opening !== null && geometry ? openingsOf(geometry)[opening] : undefined;
  const anchors = useMemo(() => (pinned ? [{ id: 'opening', point: pinned.center }] : undefined), [pinned]);
  const pin = useRef<((positions: Record<string, AnchorPosition>) => void) | null>(null);
  const movePin = useCallback((positions: Record<string, AnchorPosition>) => pin.current?.(positions), []);
  const showOpening = (index: number | null) => {
    setOpening(index);
    if (index === null || !geometry) return;
    // The opening is given in the coordinates of the stored model.
    setTransform({ rotation: [0, 0, 0], scale: 1 });
    setCamera({ camera: openingCamera(geometry, openingsOf(geometry)[index]), exact: true, nonce: Date.now() });
  };
  // Whatever closes the opening (another click, a finished fix) also ends the close-up.
  const closeUp = useRef(false);
  useEffect(() => {
    if (opening === null && closeUp.current) setCamera({ camera: null, exact: false, nonce: Date.now() });
    closeUp.current = opening !== null;
  }, [opening]);
  // A link from a mesh review can ask for one step (/setup/<draft>/mesh-resolution).
  const ready = !!geometry && !!intent;
  useEffect(() => { if (step && ready) document.getElementById(step)?.scrollIntoView({ block: 'start' }); }, [step, ready]);
  const view: ModelView = { hidden, setHidden, leaving, setLeaving, showResult, setShowResult, opening, showOpening };
  useEffect(() => {
    useAgentBridge.getState().publish({ projectId, geometry: geometry || null, spec: s.spec, report: s.report || null, updating: !!intent && !s.previewCurrent && !s.previewError, setIntent: (change) => s.setIntent(change as any),
      attest: s.attest, acknowledge: s.acknowledge, launch: s.launch });
  });
  useEffect(() => () => useAgentBridge.getState().publish(null), []);

  if (s.project.isError && !s.workspace) return isMissing(s.project.error)
    ? <EmptyState title="This setup was not found"><Link href="/" className="btn-primary mt-2">Back to simulations</Link></EmptyState>
    : <div className="mx-auto w-full max-w-xl p-6"><LoadError title="The setup could not be opened" error={s.project.error} onRetry={() => s.project.refetch()} /></div>;
  const draft: any = s.project.data?.workspace;
  if (!s.workspace && s.project.data && !draft?.geometry_id && !draft?.spec?.geometry_id) return <EmptyState title="This draft has no model"><Link href="/" className="btn-primary mt-2">Back to simulations</Link></EmptyState>;
  if (!s.workspace) return <div className="grid flex-1 place-items-center"><Spinner label="Opening the setup" /></div>;
  const flowVector = spec ? flowDirection(spec.flow.alpha_deg, spec.flow.beta_deg) : [1, 0, 0];
  const pick = (group: number, modifiers: { shift: boolean }, position: Vec3 | null) => {
    if (s.placing === 'rotor_origin' && intent) {
      if (!position) { toast.error('Click on the model surface to place the rotor centre.'); return; }
      // Move the centre within the rotor plane (its axial position is kept), like dragging a
      // rotor across its own plane; Shift takes the picked surface point as it is.
      const axis = intent.axis.map((v) => v / (Math.hypot(...intent.axis) || 1));
      const along = position.reduce((sum, v, i) => sum + (v - intent.origin[i]) * axis[i], 0);
      const origin = (modifiers.shift ? position : position.map((v, i) => v - along * axis[i])) as Vec3;
      s.setIntent({ origin, axis_mode: 'manual' });
      s.setPlacing(null);
      return;
    }
    const patch = geometry?.patches.find((p) => p.group === group);
    if (!patch || !intent) return;
    if (s.placing === 'inlet' || s.placing === 'outlet') { s.setIntent({ [s.placing]: patch.name }); s.setPlacing(null); return; }
    if (leaving) {
      const part = owners?.get(patch.name)?.patches || [patch.name];
      setLeaving(leaving.includes(patch.name) ? withoutPatches(leaving, part) : withPatches(leaving, part));
      return;
    }
    s.setIntent({ patches: intent.patches.includes(patch.name) ? withoutPatches(intent.patches, [patch.name]) : withPatches(intent.patches, [patch.name]) });
  };
  const steps: [string, string][] = [['geometry-diagnostics', 'Model'], ['guided-setup', 'Situation'], ['model-orientation', 'Rotation'], ['incident-flow', 'Speed'], ['rotating-region', 'Elements'], ['mesh-resolution', 'Accuracy'], ['reference-quantities', 'Launch']];
  return <div className="flex min-h-[32rem] flex-col lg:h-[calc(100dvh-3.5rem)] lg:flex-row">
    <div className="relative h-[48vh] shrink-0 lg:h-auto lg:min-w-0 lg:flex-1">
      <ViewerFrame className="absolute inset-0" dimensions bounds={geometry?.bounds} flow={flowVector} lift={spec?.references.lift_axis}
        geometry={compared ? { scene: resultScene.data!, highlightGroups: rebuiltGroups, colors: { neutral: theme.selected, selected: theme.selected, highlight: theme.highlight } }
          : scene ? { scene, selectedGroups, hiddenGroups, onPick: gizmo.id ? undefined : pick, matrix, highlightGroups,
            colors: { neutral: theme.neutral, selected: leaving ? LEFT_OUT : intent?.kind === 'propeller' ? theme.highlight : theme.selected, highlight: theme.highlight } } : null}
        outlines={outlines} anchors={anchors} onAnchors={movePin} cameraOverride={camera} loading={!!result && showResult && resultScene.isPending}
        overlays={geometry && spec ? { flow: spec.flow, rotation: gizmo.target && gizmo.id === 'rotor' ? null : spec.rotation, domain: showDomain ? spec.domain : null, bounds, ...shapes, color: [0.98, 0.45, 0.33],
          ground: spec.environment?.ground && spec.environment.ground !== 'none' ? { up: [0, 0, 1], offset: Math.max(intent?.ride_height_m || 0, 0) } : null } : null}
        overlay={gizmo.target && !compared ? (now) => <GizmoOverlay key={gizmo.id} view={now} target={gizmo.target!} onMove={gizmo.onMove} onEnd={gizmo.onEnd} onCancel={gizmo.onCancel} /> : null}
        toolbar={<label className="flex items-center gap-2 rounded-xl bg-surface/95 px-2.5 py-1.5 text-xs font-semibold shadow-[var(--shadow-float)] backdrop-blur"><input type="checkbox" checked={showDomain} onChange={(e) => setShowDomain(e.target.checked)} />Wind tunnel</label>}>
        {pinned && <OpeningPin sink={pin} text={`${formatFine(pinned.width_m, units.length)} opening`} />}
        {result && <div className="pointer-events-none absolute left-1/2 top-16 -translate-x-1/2 rounded-full bg-surface/95 px-3 py-1 text-xs font-semibold shadow-[var(--shadow-float)]" role="status">{resultScene.isError ? 'The new revision could not be loaded; showing the current model' : showResult ? `After: the new revision${rebuiltGroups.length ? ' · rebuilt parts in orange' : ''}` : 'Before: the current model'}</div>}
        {geometry && !gizmo.id && <div className="pointer-events-none absolute bottom-3 right-3 rounded-xl bg-surface/95 px-3 py-2 text-xs shadow-[var(--shadow-float)] backdrop-blur">
          <div className="eyebrow mb-0.5">Model dimensions</div>
          {['X', 'Y', 'Z'].map((axis, i) => <div key={axis} className="flex justify-between gap-4 tabular-nums"><span className={['text-axis-x', 'text-axis-y', 'text-axis-z'][i] + ' font-bold'}>{axis}</span><span>{formatQuantity('length', size[i], units.length, 4)}</span></div>)}
        </div>}
        <GizmoBar gizmo={gizmo} onReset={() => setTransform({ rotation: [0, 0, 0], scale: 1 })} onClose={() => s.setGizmo(null)} />
        {spec && !gizmo.id && intent?.kind !== 'pipe' && <div className="pointer-events-none absolute bottom-3 left-1/2 -translate-x-1/2 rounded-full bg-surface/95 px-3 py-1 text-xs font-medium text-ink-2 shadow-[var(--shadow-float)]">
          {intent?.kind === 'propeller' ? `${significant(Math.abs(intent.rpm), 5)} RPM · axis and spin shown` : `${formatQuantity('speed', spec.flow.speed, units.speed, 3)} · arrows show the incoming flow`}
        </div>}
      </ViewerFrame>
    </div>
    <div className="flex min-h-0 flex-col border-line bg-bg lg:w-[36rem] lg:shrink-0 lg:border-l xl:w-[38rem]">
      <div className="space-y-2 border-b border-line bg-surface px-3 py-2.5">
        <div className="flex items-center gap-2">
          <Link href="/" className="btn-ghost btn-icon" aria-label="Back to simulations"><ArrowLeft size={18} /></Link>
          <input className="input border-transparent bg-transparent px-2 py-1 text-base font-semibold hover:border-line focus:bg-surface" value={s.name} onChange={(e) => s.setName(e.target.value)} aria-label="Simulation name" maxLength={120} />
          <SaveChip s={s} />
        </div>
        <nav className="flex gap-1 overflow-x-auto scrollbar-thin" aria-label="Setup steps">
          {steps.map(([anchor, label], i) => <button key={anchor} className="flex shrink-0 items-center gap-1 rounded-full px-1.5 py-1 text-xs font-semibold text-muted hover:bg-surface-3 hover:text-ink"
            onClick={() => document.getElementById(anchor)?.scrollIntoView({ behavior: 'smooth', block: 'start' })}>
            <span className="grid h-4 w-4 place-items-center rounded-full bg-accent-soft text-[10px] text-accent-ink">{i + 1}</span>{label}</button>)}
        </nav>
      </div>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3 pb-24 scrollbar-thin sm:p-4">
        {s.geometry.isError && !geometry ? <LoadError title="The model could not be loaded" error={s.geometry.error} onRetry={() => s.geometry.refetch()} />
          : s.scene.isError && !s.scene.data ? <LoadError title="The model's surfaces could not be loaded" error={s.scene.error} onRetry={() => s.scene.refetch()} /> : null}
        {!geometry || !intent ? !s.geometry.isError && !s.scene.isError && <Spinner label="Loading the model" /> : <>
          <OriginNotice s={s} />
          <ModelSection s={s} view={view} />
          <SituationSection s={s} />
          <OrientationSection s={s} transform={transform} setTransform={setTransform} size={size} />
          <FlowSection s={s} />
          <ElementsSection s={s} />
          <AccuracySection s={s} />
          <ReviewSection s={s} />
        </>}
      </div>
    </div>
  </div>;
}

