import { useMemo, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import type { StudyPath } from '../../api/types';
import { usePreferences } from '../../state/preferences';
import { UNITS, editable, formatQuantity, fromDisplay, significant, toDisplay, type Quantity } from '../../lib/units';
import { Dialog, Notice, NumberField, Segmented, VectorField, cx, toast } from '../../ui';
import type { SetupState } from '../setup/useSetup';

const MAX_MEMBERS = 30;
const TIERS = ['basic', 'regular', 'advanced'];

interface Parameter { path: StudyPath; label: string; quantity?: Quantity; unit?: string; sharesMesh: boolean; available: (spec: any) => boolean; current: (spec: any) => number | string }
/** Whitelisted batch paths (backend StudyPath). Yaw and geometry swaps are not offered here. */
export const PARAMETERS: Parameter[] = [
  { path: 'flow.speed', label: 'Speed', quantity: 'speed', sharesMesh: true, available: () => true, current: (s) => s.flow.speed },
  { path: 'flow.alpha_deg', label: 'Angle of attack', unit: '°', sharesMesh: false, available: (s) => !s.environment || s.environment.ground === 'none', current: (s) => s.flow.alpha_deg },
  { path: 'flow.beta_deg', label: 'Side-slip angle', unit: '°', sharesMesh: false, available: () => true, current: (s) => s.flow.beta_deg },
  { path: 'environment.ride_height_m', label: 'Ride height', quantity: 'length', sharesMesh: false, available: (s) => !!s.environment && s.environment.ground !== 'none', current: (s) => s.environment.ride_height_m },
  { path: 'rotation.rpm', label: 'Rotor speed', unit: 'RPM', sharesMesh: true, available: (s) => !!s.rotation?.enabled, current: (s) => s.rotation.rpm },
  { path: 'mesh.tier', label: 'Accuracy', sharesMesh: false, available: () => true, current: (s) => s.mesh.tier },
];

interface Row { path: StudyPath; text: string; tiers: string[] }

/** Parse "10, 15, 20" (display units) into SI numbers; null when any entry is not a number. */
export function parseValues(text: string, quantity: Quantity | undefined, unit: string | undefined): number[] | null {
  const parts = text.split(/[\s,;]+/).map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return null;
  const numbers = parts.map(Number);
  if (numbers.some((n) => !Number.isFinite(n))) return null;
  const si = quantity && unit ? numbers.map((n) => fromDisplay(quantity, n, unit)) : numbers;
  return [...new Set(si)];
}

/** The starting values of a speed sweep, around the current speed, in display units. */
export const defaultSpeeds = (speed: number, unit: string) => [0.75, 1, 1.25].map((f) => editable(toDisplay('speed', speed * f, unit), 3)).join(', ');

export function BatchDialog({ s, onClose, onLaunched }: { s: SetupState; onClose: () => void; onLaunched: (id: string) => void }) {
  const spec: any = s.spec;
  const units = usePreferences((u) => u.units);
  const options = PARAMETERS.filter((p) => p.available(spec));
  const speedUnit = units.speed;
  const [name, setName] = useState(`${spec?.name || 'Simulation'} · batch`);
  const [rows, setRows] = useState<Row[]>(() => [{ path: 'flow.speed', tiers: [],
    text: defaultSpeeds(spec.flow.speed, speedUnit) }]);
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<'parameters' | 'mesh_study' | 'trim'>('parameters');
  const hasDisks = !!spec?.elements?.actuator_disks?.length;
  const origin = (spec?.references?.origin || [0, 0, 0]) as [number, number, number];
  const [trim, setTrim] = useState({ mass_kg: 1, cg: origin, max_iterations: 6 });
  const [study, setStudy] = useState({ ratio: 1.4, max_levels: 3, tolerance: 2 });

  const parsed = useMemo(() => rows.map((row) => {
    const parameter = PARAMETERS.find((p) => p.path === row.path)!;
    const unit = parameter.quantity ? units[parameter.quantity] : undefined;
    const values = row.path === 'mesh.tier' ? (row.tiers.length ? row.tiers : null) : parseValues(row.text, parameter.quantity, unit);
    return { row, parameter, values };
  }), [rows, units]);
  const count = parsed.reduce((n, p) => n*(p.values?.length || 0), 1);
  const invalid = parsed.some((p) => !p.values) || new Set(rows.map((r) => r.path)).size !== rows.length;
  const sharesMesh = parsed.every((p) => p.parameter.sharesMesh);
  const tooMany = count > MAX_MEMBERS;

  const set = (i: number, change: Partial<Row>) => setRows(rows.map((r, j) => (j === i ? { ...r, ...change } : r)));
  const unused = options.filter((o) => !rows.some((r) => r.path === o.path));

  async function launch() {
    setBusy(true);
    try {
      if (mode === 'trim') {
        const batch = await s.launchTrim(name.trim() || 'Trim', { weight_n: trim.mass_kg * 9.80665, cg: trim.cg, max_iterations: trim.max_iterations });
        onLaunched(batch.id);
        return;
      }
      if (mode === 'mesh_study') {
        const batch = await s.launchMeshStudy(name.trim() || 'Mesh study', { ratio: study.ratio, max_levels: study.max_levels, tolerance: study.tolerance / 100 });
        onLaunched(batch.id);
        return;
      }
      const batch = await s.launchBatch(name.trim() || 'Batch', parsed.map((p) => ({ path: p.row.path, values: p.values! })));
      onLaunched(batch.id);
    } catch (e) { toast.error(e); setBusy(false); }
  }

  return <Dialog open onOpenChange={(open) => { if (!open) onClose(); }} title="Launch a batch"
    description="Run several simulations from this setup, varying one parameter (a sweep) or several (a grid). Each member is an ordinary simulation with its own results.">
    <div className="space-y-4">
      <Segmented label="Batch type" value={mode} onChange={setMode} options={[{ value: 'parameters', label: 'Parameter sweep' }, { value: 'mesh_study', label: 'Mesh-independence study' },
        { value: 'trim', label: 'Forward-flight trim', disabled: !hasDisks, title: hasDisks ? undefined : 'Add actuator disks (Elements) first.' }]} />
      <label className="block text-sm"><span className="label">Batch name</span><input className="input" value={name} onChange={(e) => setName(e.target.value)} /></label>
      {mode === 'trim' ? <div className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <NumberField label="Vehicle mass" unit="kg" value={trim.mass_kg} min={0.001} step={0.1} onChange={(mass_kg) => setTrim({ ...trim, mass_kg })} hint={`Weight ${formatQuantity('force', trim.mass_kg * 9.80665, units.force, 3)}`} />
          <NumberField label="At most" unit="iterations" value={trim.max_iterations} min={2} max={10} step={1} onChange={(max_iterations) => setTrim({ ...trim, max_iterations })} />
        </div>
        <VectorField length label="Centre of gravity" value={trim.cg} onChange={(cg) => setTrim({ ...trim, cg })} />
        <p className="hint">Each iteration is a full simulation at the current pitch and disk thrusts. Its drag, lift and pitching moment give the next pitch (thrust tilted to overcome drag), total thrust (holding the weight) and front/rear split (cancelling the pitching moment about the centre of gravity). It stops when the pitch changes by less than 0.75 degrees and the thrust by less than 2 %.</p>
        <div className="flex justify-end gap-2">
          <button className="btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={busy || !hasDisks} onClick={launch}>{busy ? 'Starting…' : 'Start the trim'}</button>
        </div>
      </div> : mode === 'mesh_study' ? <div className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-3">
          <NumberField label="Refinement ratio" value={study.ratio} min={1.2} max={2} step={0.1} onChange={(ratio) => setStudy({ ...study, ratio })} hint="Background cells per level" />
          <NumberField label="At most" unit="levels" value={study.max_levels} min={2} max={5} step={1} onChange={(max_levels) => setStudy({ ...study, max_levels })} />
          <NumberField label="Stop when the change is below" unit="%" value={study.tolerance} min={0.1} max={50} step={0.5} onChange={(tolerance) => setStudy({ ...study, tolerance })} />
        </div>
        <p className="hint">Each level multiplies the background cells by the ratio, so every refinement level follows and the mesh is about {significant(study.ratio ** 3, 2)}× larger per level. Levels run one after another and the study stops once the main load changes by less than {study.tolerance} % between the two finest converged levels. Three levels give a grid-convergence index (GCI).</p>
        <div className="flex justify-end gap-2">
          <button className="btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={busy} onClick={launch}>{busy ? 'Starting…' : 'Start the mesh study'}</button>
        </div>
      </div> : <>
      <div className="space-y-3">
        {parsed.map(({ row, parameter, values }, i) => {
          const unit = parameter.quantity ? UNITS[parameter.quantity][units[parameter.quantity]]?.label : parameter.unit;
          return <div key={i} className="space-y-2 rounded-xl border border-line p-3">
            <div className="flex items-center gap-2">
              <select className="input w-auto py-1.5 text-sm" aria-label={`Parameter ${i + 1}`} value={row.path}
                onChange={(e) => set(i, { path: e.target.value as StudyPath, text: '', tiers: [] })}>
                {options.filter((o) => o.path === row.path || !rows.some((r) => r.path === o.path)).map((o) => <option key={o.path} value={o.path}>{o.label}</option>)}
              </select>
              <span className="hint">now {typeof parameter.current(spec) === 'number' && parameter.quantity
                ? `${significant(toDisplay(parameter.quantity, parameter.current(spec) as number, units[parameter.quantity]), 4)} ${unit}`
                : `${parameter.current(spec)}${parameter.unit && typeof parameter.current(spec) === 'number' ? ` ${parameter.unit}` : ''}`}</span>
              {rows.length > 1 && <button className="btn-ghost btn-icon ml-auto" aria-label="Remove parameter" onClick={() => setRows(rows.filter((_, j) => j !== i))}><Trash2 size={15} /></button>}
            </div>
            {row.path === 'mesh.tier'
              ? <div className="flex flex-wrap gap-1.5" role="group" aria-label="Accuracy tiers">{TIERS.map((tier) => <button key={tier} type="button"
                  className={cx('btn-secondary btn-sm capitalize', row.tiers.includes(tier) && 'border-accent bg-accent-soft text-accent-ink')}
                  aria-pressed={row.tiers.includes(tier)} onClick={() => set(i, { tiers: row.tiers.includes(tier) ? row.tiers.filter((t) => t !== tier) : [...row.tiers, tier] })}>{tier}</button>)}</div>
              : <label className="block text-sm"><span className="sr-only">{parameter.label} values</span>
                  <input className={cx('input', !values && row.text && 'border-danger')} placeholder={`Values in ${unit || 'SI'}, separated by commas`}
                    aria-label={`${parameter.label} values (${unit || 'SI'})`} value={row.text} onChange={(e) => set(i, { text: e.target.value })} /></label>}
          </div>;
        })}
        {unused.length > 0 && rows.length < 3 && <button className="btn-ghost btn-sm" onClick={() => setRows([...rows, { path: unused[0].path, text: '', tiers: [] }])}><Plus size={14} />Add a parameter (grid)</button>}
      </div>
      <p className="text-sm"><span className="font-semibold">{invalid ? '—' : count}</span> simulation{count === 1 ? '' : 's'} · {rows.length === 1 ? 'sweep' : 'grid of every combination'}</p>
      {tooMany && <Notice tone="bad">A batch is limited to {MAX_MEMBERS} simulations.</Notice>}
      <p className="hint">{sharesMesh
        ? 'Every member meshes identically, so they share one mesh: it is built and checked once, then each member solves on it.'
        : 'Angles, ride height and accuracy change the mesh, so those members mesh separately; members that differ only in speed or rotor speed still share a mesh.'}
        {' '}The setup's review findings{s.reviewNeeded ? ' (acknowledged above)' : ''} apply to every member.</p>
      <div className="flex justify-end gap-2">
        <button className="btn-secondary" onClick={onClose}>Cancel</button>
        <button className="btn-primary" disabled={invalid || tooMany || busy || count < 1} onClick={launch}>{busy ? 'Starting…' : `Launch ${invalid ? '' : count} simulations`}</button>
      </div>
      </>}
    </div>
  </Dialog>;
}
