import type { Forces, Manifest } from '../../api/types';

type PartForces = Forces['parts'][number];
export type Frame = 'wind' | 'object';
/** A line of the parts table: one group of measured loads, or a part that has none. */
export interface PartLoad {
  key: string; name: string;
  /** Its parts in the 3D view (`part_index` of the surface layer). */
  indices: number[];
  loads: PartForces | null;
}

/** The parts of the model with their loads, highest drag first. Loads are matched by surface, not by
 *  name: assemblies repeat names, and a load group can be a set of parts the user put together. */
export function partLoads(forces: Forces, manifest: Manifest | null): PartLoad[] {
  const parts = manifest?.parts || [], owner = new Map(parts.flatMap((p) => p.patches.map((patch) => [patch, p.index] as const)));
  const rows: PartLoad[] = forces.parts.map((p) => ({ key: p.group, name: p.name, loads: p, indices: [...new Set(p.patches.flatMap((patch) => owner.get(patch) ?? []))] }))
    .sort((a, b) => b.loads!.wind.drag_n - a.loads!.wind.drag_n);
  const measured = new Set(rows.flatMap((r) => r.indices));
  return [...rows, ...parts.filter((p) => !measured.has(p.index)).map((p) => ({ key: `part:${p.index}`, name: p.name, indices: [p.index], loads: null }))];
}

export interface LoadSum {
  /** Force components in the frame's axes, N. */
  force: Record<string, number>; pressureDrag: number; frictionDrag: number; cd: number | null; share: number | null;
  /** Null when a part's moment is not known: a part of the sum is not the sum. */
  moment: Record<string, number> | null;
}
export type Selection = { sum: LoadSum; problem?: undefined } | { sum: null; problem: string };

const names = (rows: PartLoad[]) => rows.slice(0, 4).map((r) => r.name).join(', ') + (rows.length > 4 ? ` and ${rows.length - 4} more` : '');

/** The loads of the selected parts together, or why they cannot be added up. */
export function sumLoads(rows: PartLoad[], frame: Frame): Selection {
  const unknown = rows.filter((r) => !r.loads);
  if (unknown.length) return { sum: null, problem: `No loads were recorded for ${names(unknown)}. Leave ${unknown.length === 1 ? 'it' : 'them'} out of the selection to see the sum.` };
  const loads = rows.map((r) => r.loads!), seen = new Set<string>();
  // Load groups are the user's to define, so two of them can share a surface.
  const shared = rows.filter((r) => r.loads!.patches.filter((p) => seen.has(p) || !seen.add(p)).length);
  if (shared.length) return { sum: null, problem: `${names(shared)} shares surfaces with another selected group, so adding them would count those twice.` };
  const total = (value: (p: PartForces) => number) => loads.reduce((sum, p) => sum + value(p), 0);
  const all = (value: (p: PartForces) => number | null | undefined) => (loads.every((p) => value(p) != null) ? total((p) => value(p)!) : null);
  const force: Record<string, number> = frame === 'wind' ? { drag: total((p) => p.wind.drag_n), side: total((p) => p.wind.side_n), lift: total((p) => p.wind.lift_n) }
    : { x: total((p) => p.object.x), y: total((p) => p.object.y), z: total((p) => p.object.z) };
  const [roll, pitch, yaw] = ['roll', 'pitch', 'yaw'].map((axis) => all((p) => p.moment_nm?.[frame]?.[axis]));
  return { sum: { force, pressureDrag: total((p) => p.wind.pressure_drag_n), frictionDrag: total((p) => p.wind.viscous_drag_n), cd: all((p) => p.cd_contribution), share: all((p) => p.share_of_drag),
    moment: roll === null || pitch === null || yaw === null ? null : { roll, pitch, yaw } } };
}

/** The selection after a click: a plain click takes just this one (or lets go of it), with Ctrl or
 *  Shift it is added or taken away. */
export function clicked(selected: string[], keys: string[], add: boolean): string[] {
  const had = keys.length > 0 && keys.every((k) => selected.includes(k));
  if (add) return had ? selected.filter((k) => !keys.includes(k)) : [...new Set([...selected, ...keys])];
  return had && selected.length === keys.length ? [] : keys;
}
