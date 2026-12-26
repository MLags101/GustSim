import { RotateCw } from 'lucide-react';
import type { Vec3 } from '../../api/types';
import { formatSize } from '../../lib/units';
import { usePreferences } from '../../state/preferences';
import { Field, Notice, NumberField, Segmented, VectorField } from '../../ui';
import { UNIT_CHOICES } from '../import/importStore';
import { GizmoButton } from './GizmoControls';
import { isTurned, type Turned } from './gizmos';
import { usePreparation } from './preparation';
import { fileUnit, scaleToRead } from './revision';
import { Step } from './Step';
import type { SetupState } from './useSetup';

const QUARTERS: [string, Vec3][] = [['Yaw 90°', [0, 0, 90]], ['Pitch 90°', [0, 90, 0]], ['Roll 90°', [90, 0, 0]]];

/** The model's size and which way it points. Changes are previewed in the 3D view until they are
 *  applied as a new geometry revision. `size` is the size as previewed. */
export function OrientationSection({ s, transform, setTransform, size }: { s: SetupState; transform: Turned; setTransform: (t: Turned) => void; size: number[] }) {
  const geometry = s.geometry.data!, unit = usePreferences((u) => u.units.length);
  const { busy, prepare } = usePreparation(s.projectId, geometry.id);
  const read = fileUnit(geometry, transform.scale), known = scaleToRead(geometry, 'm') !== null;
  return <Step n={3} id="model-orientation" title="Size and rotation" description="The air comes along the travel direction chosen in the next step. Rotate the model when its CAD axes point elsewhere.">
    {geometry.unit_hint && <Notice tone="warn" title="Check the units">
      {geometry.unit_hint.detail} Mesh files carry no units.
      {geometry.unit_hint.suggest && geometry.unit_hint.scale && <div className="mt-2"><button className="btn-primary btn-sm" disabled={busy}
        onClick={() => prepare({ scale: geometry.unit_hint!.scale }, { title: 'Rescaling the model', adopt: true })}>Read as {geometry.unit_hint.suggest}</button></div>}
    </Notice>}
    <div className="grid gap-4 sm:grid-cols-[1fr_9rem]">
      {known ? <Field label="Units of the file" hint={`The model is ${formatSize(size, unit)}.`}>
        <Segmented label="Units of the file" value={read || ''} onChange={(u) => setTransform({ ...transform, scale: scaleToRead(geometry, u)! })} options={UNIT_CHOICES.filter((u) => u !== 'auto').map((u) => ({ value: u as string, label: u }))} /></Field>
        : <Field label="Size"><p className="text-sm tabular-nums text-ink-2">{formatSize(size, unit)}</p><p className="hint">The file names its own units.</p></Field>}
      <NumberField label="Scale" value={transform.scale} min={0.000001} onChange={(v) => setTransform({ ...transform, scale: v })} />
    </div>
    <div>
      <VectorField label="Rotation · degrees about X, Y, Z (applied in that order)" value={transform.rotation} onChange={(rotation) => setTransform({ ...transform, rotation })} />
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <GizmoButton s={s} id="model" name="the model" />
        {QUARTERS.map(([label, quarter]) => <button key={label} className="btn-ghost btn-sm" onClick={() => setTransform({ ...transform, rotation: transform.rotation.map((v, i) => v + quarter[i]) as Vec3 })}><RotateCw size={13} />{label}</button>)}
      </div>
      {isTurned(transform) && <div className="mt-2 flex flex-wrap items-center gap-2 rounded-lg bg-accent-soft px-2.5 py-2"><span className="chip">Preview only</span>
        <button className="btn-primary btn-sm" disabled={busy} onClick={() => prepare({ rotation_deg: transform.rotation, scale: transform.scale }, { title: 'Turning and scaling the model', adopt: true })}>Apply as new revision</button>
        <button className="btn-ghost btn-sm" onClick={() => setTransform({ rotation: [0, 0, 0], scale: 1 })}>Reset</button></div>}
    </div>
  </Step>;
}
