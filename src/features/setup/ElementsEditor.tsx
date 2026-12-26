import { useEffect, useMemo, useState } from 'react';
import { CircleDot, Fan, Plus, Spline, Trash2, Waves, Wind } from 'lucide-react';
import { post } from '../../api/client';
import type { Vec3 } from '../../api/types';
import { useLatest } from '../../lib/latest';
import { displayUnit, formatQuantity, significant } from '../../lib/units';
import { usePreferences } from '../../state/preferences';
import { ExperimentalBadge, NumberField, Segmented, SelectField, Spinner, Switch, VectorField, cx, toast } from '../../ui';
import { GizmoButton } from './GizmoControls';
import { SurfaceSelect, matchSurfaces } from './SurfaceSelect';
import { surfaceLabels, withPatches } from './parts';
import type { DesignBoxDraft, DiskElement, ElementsDraft, OpeningElement, PorousElement, SetupState, ZoneElement } from './useSetup';

function ElementCard({ icon, title, children, actions }: { icon: React.ReactNode; title: string; children: React.ReactNode; actions?: React.ReactNode }) {
  return <section aria-label={title} className="rounded-xl border border-line p-3.5">
    <div className="mb-2 flex items-center gap-2"><span className="text-accent">{icon}</span><h3 className="text-sm font-semibold">{title}</h3><ExperimentalBadge /><span className="ml-auto flex gap-1">{actions}</span></div>
    <div className="space-y-3">{children}</div>
  </section>;
}

function useElements(s: SetupState) {
  const elements: ElementsDraft = s.overrides.elements || {};
  return [elements, s.setElements] as const;
}

export function WheelsEditor({ s }: { s: SetupState }) {
  const [elements, set] = useElements(s);
  const [busy, setBusy] = useState(false);
  const geometry = s.geometry.data!;
  const intent = s.intent!;
  const wheels = elements.wheels || [];
  const length = usePreferences((u) => u.units.length);
  const requests = useLatest(geometry.id);
  async function detect() {
    const current = requests.begin();
    setBusy(true);
    try {
      const travel = intent.direction;
      const found = await post<any>(`/geometry/${geometry.id}/wheels/detect`, { forward: travel, up: [0, 0, 1] });
      if (!current()) return;
      if (!found.candidates.length) { toast.info('No wheel-shaped parts found. Wheels need to be separate parts (bodies) in the model.'); return; }
      const detected = found.candidates.map((c: any, i: number) => ({ name: `wheel${i + 1}`, patches: c.patches, center: c.center, axis: c.axis, radius: c.radius, rotating: true }));
      set({ wheels: detected });
      s.setOverrides({ front_axle: found.front_axle || null, rear_axle: found.rear_axle || null });
      toast.success(`${found.candidates.length} wheels found${found.wheelbase_m ? `, wheelbase ${formatQuantity('length', found.wheelbase_m, length, 3)}` : ''}.`);
    } catch (e) { if (current()) toast.error(e); } finally { setBusy(false); }
  }
  return <ElementCard icon={<CircleDot size={16} />} title="Rotating wheels" actions={<button className="btn-secondary btn-sm" disabled={busy || intent.ground === 'none' || !intent.ground} onClick={detect}>{busy ? <Spinner label="Detecting" /> : 'Detect wheels'}</button>}>
    {(intent.ground || 'none') === 'none' ? <p className="hint">Choose “On ground” under Situation to add wheels.</p>
      : !wheels.length ? <p className="hint">Wheels spin so the tyre contact moves with the ground. Detection looks for round, flat parts with a sideways axle touching the ground.</p>
      : <ul className="space-y-1.5">{wheels.map((w, i) => <li key={w.name} className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={w.rotating} aria-label={`${w.name} rotates`} onChange={(e) => set({ wheels: wheels.map((x, j) => (j === i ? { ...x, rotating: e.target.checked } : x)) })} />
        <span className="font-medium">{w.name}</span><span className="text-muted">r = {formatQuantity('length', w.radius, length, 3)} · {w.patches.length} surfaces · at {w.center.map((v) => formatQuantity('length', v, length, 3)).join(', ')}</span>
        <button className="ml-auto text-muted hover:text-danger" aria-label={`Remove ${w.name}`} onClick={() => set({ wheels: wheels.filter((_, j) => j !== i) })}><Trash2 size={14} /></button>
      </li>)}</ul>}
    {s.overrides.front_axle && <p className="hint">Front and rear axles found: lift is split between them in the results.</p>}
  </ElementCard>;
}

// A typical car radiator curve; the box starts at a size proportional to the model so it is visible and editable.
const DEFAULT_RADIATOR = (center: Vec3, size: number): PorousElement => ({ name: 'radiator', center, axis: [1, 0, 0], up: [0, 0, 1], width_m: round(0.25 * size), height_m: round(0.18 * size), thickness_m: round(0.025 * size), curve: [[5, 330], [7, 556]], transverse_factor: 10 });
const round = (v: number) => Number(v.toPrecision(2));

export function RadiatorsEditor({ s }: { s: SetupState }) {
  const [elements, set] = useElements(s);
  const list = elements.porous || [];
  const geometry = s.geometry.data!;
  const [fit, setFit] = useState<Record<string, any>>({});
  const update = (i: number, change: Partial<PorousElement>) => set({ porous: list.map((x, j) => (j === i ? { ...x, ...change } : x)) });
  const key = JSON.stringify(list.map((p) => [p.curve, p.thickness_m]));
  useEffect(() => {
    let alive = true;
    Promise.all(list.map((p) => post('/porous/fit', { curve: p.curve, thickness_m: p.thickness_m, density: (s.spec as any)?.fluid.density, dynamic_viscosity: (s.spec as any)?.fluid.dynamic_viscosity }).catch((e) => ({ error: String(e.message || e) }))))
      .then((results) => { if (alive) setFit(Object.fromEntries(list.map((p, i) => [p.name, results[i]]))); });
    return () => { alive = false; };
  }, [key]);
  const center = geometry.bounds[0].map((v, i) => (v + geometry.bounds[1][i]) / 2) as Vec3;
  const size = Math.max(...geometry.bounds[1].map((v, i) => v - geometry.bounds[0][i]));
  return <ElementCard icon={<Waves size={16} />} title="Radiators (porous zones)" actions={<button className="btn-secondary btn-sm" onClick={() => set({ porous: [...list, { ...DEFAULT_RADIATOR(center, size), name: `radiator${list.length + 1}` }] })}><Plus size={13} />Add</button>}>
    {!list.length && <p className="hint">A radiator resists the flow like a heat exchanger. Give two measured points (air speed through it, pressure drop) and its box.</p>}
    {list.map((p, i) => <div key={i} className="space-y-3 rounded-lg bg-surface-2 p-3">
      <div className="flex items-center gap-2"><input className="input py-1 text-sm" aria-label="Radiator name" value={p.name} onChange={(e) => update(i, { name: e.target.value.replace(/[^A-Za-z0-9_]/g, '') || 'radiator' })} />
        <GizmoButton s={s} id={`porous:${i}`} name={p.name} />
        <button className="text-muted hover:text-danger" aria-label="Remove radiator" onClick={() => set({ porous: list.filter((_, j) => j !== i) })}><Trash2 size={14} /></button></div>
      <VectorField length label="Centre" value={p.center} onChange={(center) => update(i, { center })} />
      <VectorField label="Flow-through direction" value={p.axis} onChange={(axis) => update(i, { axis })} />
      <div className="grid grid-cols-3 gap-2">
        <NumberField quantity="length" label="Width" value={p.width_m} onChange={(width_m) => update(i, { width_m })} />
        <NumberField quantity="length" label="Height" value={p.height_m} onChange={(height_m) => update(i, { height_m })} />
        <NumberField quantity="length" label="Depth" value={p.thickness_m} onChange={(thickness_m) => update(i, { thickness_m })} />
      </div>
      <div className="grid grid-cols-2 gap-2">{[0, 1].map((k) => <div key={k} className="grid grid-cols-2 gap-2">
        <NumberField quantity="speed" label={`Speed ${k + 1}`} value={p.curve[k][0]} onChange={(v) => update(i, { curve: p.curve.map((c, j) => (j === k ? [v, c[1]] : c)) as PorousElement['curve'] })} />
        <NumberField quantity="pressure" label={`Δp ${k + 1}`} value={p.curve[k][1]} onChange={(v) => update(i, { curve: p.curve.map((c, j) => (j === k ? [c[0], v] : c)) as PorousElement['curve'] })} />
      </div>)}</div>
      {fit[p.name]?.error ? <p className="text-xs text-danger">{fit[p.name].error}</p>
        : fit[p.name] ? <p className="hint">Fitted Darcy–Forchheimer: d = {significant(fit[p.name].d, 3)} 1/m², f = {significant(fit[p.name].f, 3)} 1/m (Δp = {significant(fit[p.name].a, 3)}·v + {significant(fit[p.name].b, 3)}·v² in SI units).</p> : null}
    </div>)}
  </ElementCard>;
}

/** Propellers as actuator disks (fixed thrust momentum sources), e.g. every rotor of a drone. */
export function DisksEditor({ s }: { s: SetupState }) {
  const [elements, set] = useElements(s);
  const list = elements.actuator_disks || [];
  const geometry = s.geometry.data!;
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState<string | null>(null);
  const update = (i: number, change: Partial<DiskElement>) => set({ actuator_disks: list.map((x, j) => (j === i ? { ...x, ...change } : x)) });
  const up = ((s.spec as any)?.references?.object_up || [0, 0, 1]) as Vec3;
  const requests = useLatest(geometry.id);
  async function detect() {
    const current = requests.begin();
    setBusy(true); setReason(null);
    try {
      const found = await post<{ disks: { name: string; center: Vec3; axis: Vec3; diameter_m: number }[]; reason: string | null; note?: string }>(`/geometry/${geometry.id}/motor-detect`, { up });
      if (!current()) return;
      if (!found.disks.length) setReason(found.reason || 'No motors found');
      else { set((now) => ({ actuator_disks: found.disks.map((d) => ({ ...d, thrust_n: now.actuator_disks?.[0]?.thrust_n ?? 2 })) })); toast.success(`${found.disks.length} motors found. ${found.note || ''}`); }
    } catch (e) { if (current()) toast.error(e); } finally { setBusy(false); }
  }
  const center = geometry.bounds[0].map((v, i) => (v + geometry.bounds[1][i]) / 2) as Vec3;
  const size = Math.max(...geometry.bounds[1].map((v, i) => v - geometry.bounds[0][i]));
  const force = usePreferences((u) => u.units.force);
  const total = list.reduce((sum, d) => sum + (d.thrust_n || 0), 0);
  return <ElementCard icon={<Fan size={16} />} title="Propellers (actuator disks)" actions={<>
    <button className="btn-secondary btn-sm" disabled={busy} onClick={detect}>{busy ? <Spinner label="Detecting" /> : 'Detect motors'}</button>
    <button className="btn-secondary btn-sm" onClick={() => set({ actuator_disks: [...list, { name: `motor${list.length + 1}`, center, axis: up, diameter_m: Math.round(size * 30) / 100, thrust_n: 2 }] })}><Plus size={13} />Add</button></>}>
    {!list.length && <p className="hint">Each propeller adds its thrust to the air as a disk of momentum, so a whole multirotor runs on one mesh with no rotating parts. Detect motors finds the motor pads seen from above.</p>}
    {reason && <p className="text-xs text-warning">{reason}</p>}
    {list.map((d, i) => <div key={i} className="space-y-3 rounded-lg bg-surface-2 p-3">
      <div className="flex items-center gap-2"><input className="input py-1 text-sm" aria-label="Disk name" value={d.name} onChange={(e) => update(i, { name: e.target.value.replace(/[^A-Za-z0-9_]/g, '') || 'motor' })} />
        <GizmoButton s={s} id={`actuator_disks:${i}`} name={d.name} />
        <button className="text-muted hover:text-danger" aria-label="Remove disk" onClick={() => set({ actuator_disks: list.filter((_, j) => j !== i) })}><Trash2 size={14} /></button></div>
      <VectorField length label="Centre" value={d.center} onChange={(center) => update(i, { center })} />
      <VectorField label="Thrust direction (on the vehicle)" value={d.axis} onChange={(axis) => update(i, { axis })} />
      <div className="grid grid-cols-2 gap-2">
        <NumberField quantity="length" label="Diameter" value={d.diameter_m} min={0.001} onChange={(diameter_m) => update(i, { diameter_m })} />
        <NumberField quantity="force" label="Thrust" value={d.thrust_n} min={0} onChange={(thrust_n) => update(i, { thrust_n })} />
      </div>
    </div>)}
    {list.length > 0 && <p className="hint">Total thrust {formatQuantity('force', total, force, 3)}. Uniform loading without swirl; a forward-flight trim (Launch → batch) finds the attitude and thrusts that hold the weight.</p>}
  </ElementCard>;
}

const OPENING_KINDS: { value: OpeningElement['kind']; label: string; unit: string }[] = [
  { value: 'outflow_flow_rate', label: 'Air leaves here (flow rate)', unit: 'm³/s' }, { value: 'outflow_pressure', label: 'Air leaves here (pressure)', unit: 'Pa' },
  { value: 'inflow_velocity', label: 'Air enters here (speed)', unit: 'm/s' }, { value: 'inflow_flow_rate', label: 'Air enters here (flow rate)', unit: 'm³/s' },
  { value: 'total_pressure', label: 'Air enters here (total pressure)', unit: 'Pa' },
];

export function OpeningsEditor({ s }: { s: SetupState }) {
  const [elements, set] = useElements(s);
  const list = elements.openings || [];
  const units = usePreferences((u) => u.units);
  const geometry = s.geometry.data!;
  const free = useMemo(() => { const taken = new Set(list.map((o) => o.patch)); return geometry.patches.flatMap((p) => (taken.has(p.name) ? [] : [p.name])); }, [geometry, elements.openings]);
  const labels = useMemo(() => surfaceLabels(geometry), [geometry]);
  const update = (i: number, change: Partial<OpeningElement>) => set({ openings: list.map((x, j) => (j === i ? { ...x, ...change } : x)) });
  return <ElementCard icon={<Wind size={16} />} title="Flow openings" actions={<button className="btn-secondary btn-sm" disabled={!free.length} onClick={() => set({ openings: [...list, { patch: free[0], kind: 'outflow_flow_rate', value: 0.05 }] })}><Plus size={13} />Add</button>}>
    {!list.length && <p className="hint">Intakes, grilles and exhausts: a surface of the model where air leaves or enters with a set flow, speed or pressure. Openings are excluded from the measured walls.</p>}
    {list.map((o, i) => { const { label: unit, factor } = displayUnit(OPENING_KINDS.find((k) => k.value === o.kind)?.unit, units); return <div key={i} className="grid grid-cols-[1fr_1fr_7rem_auto] items-end gap-2">
      <SurfaceSelect label="Surface" value={o.patch} onChange={(patch) => update(i, { patch })} names={[o.patch, ...free]} labels={labels} />
      <SelectField label="Condition" value={o.kind} onChange={(kind) => update(i, { kind })} options={OPENING_KINDS.map(({ value, label }) => ({ value, label }))} />
      <NumberField label={unit} value={o.value * factor} onChange={(value) => update(i, { value: value / factor })} />
      <button className="mb-2 text-muted hover:text-danger" aria-label="Remove opening" onClick={() => set({ openings: list.filter((_, j) => j !== i) })}><Trash2 size={14} /></button>
    </div>; })}
  </ElementCard>;
}

export function RotorsEditor({ s }: { s: SetupState }) {
  const [elements, set] = useElements(s);
  const list = elements.rotating_zones || [];
  const length = usePreferences((u) => u.units.length);
  const intent = s.intent!;
  const geometry = s.geometry.data!;
  const [patches, setPatches] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState('');
  const requests = useLatest(geometry.id);
  // Ticked surfaces belong to this model; a new revision has its own names.
  useEffect(() => setPatches([]), [geometry.id]);
  const free = useMemo(() => {
    const claimed = new Set([...intent.patches, ...(elements.rotating_zones || []).flatMap((z) => z.patches)]);
    return geometry.patches.flatMap((p) => (claimed.has(p.name) ? [] : [p.name]));
  }, [geometry, intent.patches, elements.rotating_zones]);
  // Ticked surfaces stay in view whatever the search text is.
  const shown = useMemo(() => withPatches(patches, matchSurfaces(free, query)), [free, query, patches]);
  async function add() {
    if (!patches.length) { toast.info('Tick the surfaces of the additional rotor first.'); return; }
    const current = requests.begin();
    setBusy(true);
    try {
      const fit = await post<any>(`/geometry/${geometry.id}/rotor-detect`, { patches });
      if (!current()) return;
      const zone: Omit<ZoneElement, 'name'> = { origin: fit.origin, axis: fit.axis, rpm: intent.rpm, radius: fit.radius, length: fit.length, blade_radius: fit.blade_radius, patches };
      set((now) => {
        const zones = now.rotating_zones || [], names = new Set(zones.map((z) => z.name));
        let n = zones.length + 2;
        while (names.has(`rotor${n}`)) n++;
        return { rotating_zones: [...zones, { name: `rotor${n}`, ...zone }] };
      });
      setPatches([]);
    } catch (e) { if (current()) toast.error(e); } finally { setBusy(false); }
  }
  const update = (i: number, change: Partial<ZoneElement>) => set({ rotating_zones: list.map((x, j) => (j === i ? { ...x, ...change } : x)) });
  return <ElementCard icon={<Fan size={16} />} title="Additional rotors">
    {list.map((z, i) => <div key={i} className="space-y-2 rounded-lg bg-surface-2 p-3">
      <div className="flex items-center gap-2 text-sm"><span className="font-semibold">{z.name}</span><span className="text-muted">{z.patches.length} surfaces · region radius {formatQuantity('length', z.radius, length, 3)}</span>
        <span className="ml-auto" /><GizmoButton s={s} id={`rotating_zones:${i}`} name={z.name} />
        <button className="text-muted hover:text-danger" aria-label={`Remove ${z.name}`} onClick={() => set({ rotating_zones: list.filter((_, j) => j !== i) })}><Trash2 size={14} /></button></div>
      <div className="grid grid-cols-2 gap-2"><NumberField label="RPM (signed)" value={z.rpm} onChange={(rpm) => update(i, { rpm })} /><VectorField label="Axis" value={z.axis} onChange={(axis) => update(i, { axis })} /></div>
      <VectorField length label="Centre" value={z.origin} onChange={(origin) => update(i, { origin })} />
    </div>)}
    <details><summary className="cursor-pointer text-sm font-semibold text-ink-2">Add another rotor</summary>
      <p className="hint my-2">Tick its surfaces (not already rotating), then fit a region around them. Rotating regions must not overlap.</p>
      {free.length > 20 && <input className="input mb-2 py-1.5" placeholder={`Search ${free.length.toLocaleString()} surfaces`} aria-label="Search surfaces for another rotor" value={query} onChange={(e) => setQuery(e.target.value)} />}
      <div className="max-h-40 space-y-0.5 overflow-y-auto">{shown.map((name) => <label key={name} className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={patches.includes(name)} onChange={() => setPatches((v) => (v.includes(name) ? v.filter((x) => x !== name) : [...v, name]))} />{name}</label>)}</div>
      <button className={cx('btn-secondary btn-sm mt-2')} disabled={busy} onClick={add}><Plus size={13} />Fit region and add</button>
    </details>
  </ElementCard>;
}

export function DesignEditor({ s }: { s: SetupState }) {
  const [elements, set] = useElements(s);
  const geometry = s.geometry.data!;
  const design = s.overrides.design || { enabled: false, objective: 'drag' as const, iterations: 400, cycles: 8 };
  const boxes = elements.design_boxes || [];
  const setDesign = (change: Partial<typeof design>) => s.setOverrides({ design: { ...design, ...change } });
  const setBoxes = (design_boxes: DesignBoxDraft[]) => {
    set({ design_boxes });
    if (design_boxes.length && !design.enabled) setDesign({ enabled: true });
  };
  function addBox() {
    const bounds = geometry.bounds;
    const center = bounds[0].map((v, i) => (v + bounds[1][i]) / 2) as Vec3;
    const size = Math.max(...bounds[0].map((v, i) => bounds[1][i] - v)) * 0.35 || 0.1;
    setBoxes([...boxes, { name: `box${boxes.length + 1}`, center, dimensions: [size, size, size], max_displacement_m: Math.max(size * 0.02, 0.001) }]);
  }
  return <ElementCard icon={<Spline size={16} />} title="Design advice" actions={<Switch checked={design.enabled} onChange={(enabled) => setDesign({ enabled })} label="On" />}>
    <p className="hint">Adjoint sensitivity of drag or lift. Blue means move the surface inward to reduce it; red means move it outward. With a design box, morphing runs afterwards as its own attempt and queues a check simulation of the moved shape. Both are experimental and are not a measured improvement.</p>
    {design.enabled && <>
      <Segmented label="Objective" value={design.objective} onChange={(objective) => setDesign({ objective })} options={[{ value: 'drag', label: 'Drag' }, { value: 'lift', label: 'Lift' }]} />
      <div className="grid grid-cols-2 gap-2">
        <NumberField label="Adjoint iterations" value={design.iterations} min={50} max={2000} step={50} onChange={(iterations) => setDesign({ iterations })} />
        <NumberField label="Morphing cycles" value={design.cycles} min={1} max={20} step={1} onChange={(cycles) => setDesign({ cycles })} hint="Used only when a design box is set. Stops early when the objective rises." />
      </div>
      {boxes.map((box, i) => <div key={i} className="space-y-2 rounded-lg bg-surface-2 p-3">
        <div className="flex items-center gap-2 text-sm"><span className="font-semibold">{box.name}</span>
          <span className="ml-auto" /><GizmoButton s={s} id={`design_boxes:${i}`} name={box.name} />
          <button className="text-muted hover:text-danger" aria-label={`Remove ${box.name}`} onClick={() => setBoxes(boxes.filter((_, j) => j !== i))}><Trash2 size={14} /></button></div>
        <VectorField length label="Centre" value={box.center} onChange={(center) => setBoxes(boxes.map((b, j) => (j === i ? { ...b, center } : b)))} />
        <VectorField length label="Size" value={box.dimensions} onChange={(dimensions) => setBoxes(boxes.map((b, j) => (j === i ? { ...b, dimensions } : b)))} />
        <NumberField quantity="length" label="Maximum move" value={box.max_displacement_m} min={0.0001} step={0.001} onChange={(max_displacement_m) => setBoxes(boxes.map((b, j) => (j === i ? { ...b, max_displacement_m } : b)))} />
      </div>)}
      <button className="btn-secondary btn-sm" onClick={addBox}><Plus size={13} />Add a design box</button>
      {!boxes.length && <p className="hint">No design box: the run still writes the sensitivity map, and does not move the shape.</p>}
    </>}
  </ElementCard>;
}
