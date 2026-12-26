import type { Geometry, Vec3 } from '../../api/types';
import { apply, rotation, transformMatrix } from '../../lib/euler';
import { isClosed } from './parts';
import type { ElementsDraft, Intent, Overrides, SetupWorkspace } from './useSetup';

/** What happened to the setup when it moved to another geometry revision. */
export interface RevisionResult {
  workspace: SetupWorkspace;
  /** Settings that could not follow the model, named for the user. */
  cleared: string[];
  /** Positions and sizes were rotated, scaled or moved with the model. */
  moved: boolean;
  /** Merged surfaces made the selection larger than what the user had picked. */
  widened: boolean;
}

interface Affine { deg: Vec3; scale: number; translation: Vec3 }
const UNIT_FACTOR: Record<string, number> = { m: 1, mm: 0.001, cm: 0.01, in: 0.0254 };

/** The rotation, scale and translation that made `next` from `previous` (backend
 *  geometry.prepare), or null when `next` was not derived directly from it. */
export function revisionTransform(previous: Geometry | undefined, next: Geometry): Affine | null {
  if (!previous) return null;
  if (next.id === previous.id) return { deg: [0, 0, 0], scale: 1, translation: [0, 0, 0] };
  const op = next.parent_id === previous.id ? next.operations?.at(-1) : null;
  if (op && 'regroup_angle' in op) return { deg: [0, 0, 0], scale: 1, translation: [0, 0, 0] };
  if (!op || !Array.isArray(op.rotation_deg)) return null;
  return { deg: op.rotation_deg, scale: (op.scale ?? 1) * (UNIT_FACTOR[op.units ?? 'm'] ?? 1), translation: op.translation || [0, 0, 0] };
}

/** Old surface name → new names. A wrap of grouped components can report an empty mapping; the
 *  parts keep their ids, so the surfaces are then followed through their part. */
function patchTargets(previous: Geometry | undefined, next: Geometry): Record<string, string[]> | undefined {
  if (!previous || next.parent_id !== previous.id || !next.patch_mapping) return undefined;
  if (Object.values(next.patch_mapping).some((list) => list.length)) return next.patch_mapping;
  const after = new Map((next.parts || []).map((p) => [p.id, p.patches]));
  const parents = new Set((previous.parts || []).map((p) => p.parent_id));
  const out: Record<string, string[]> = {};
  for (const part of previous.parts || []) if (!parents.has(part.id)) for (const name of part.patches) out[name] = after.get(part.id) || [];
  return out;
}

const tidy = (v: number) => (Math.abs(v) < 1e-12 ? 0 : Number(v.toPrecision(12)));

/** Carry a setup over to another geometry revision. Values tied to the old coordinates move with
 *  the model when the revision's transform is known; surface names follow `patch_mapping`;
 *  whatever cannot follow is removed and named, never kept silently. */
export function reviseWorkspace(w: SetupWorkspace, previous: Geometry | undefined, next: Geometry): RevisionResult {
  const cleared: string[] = [];
  const affine = revisionTransform(previous, next);
  const rotated = !!affine && affine.deg.some((d) => d % 360 !== 0);
  const moved = !!affine && (rotated || affine.scale !== 1 || affine.translation.some((v) => v !== 0));
  const matrix = affine && transformMatrix(affine.deg, affine.scale, affine.translation);
  const r = affine && rotation(affine.deg);
  const point = (p: Vec3) => (moved ? apply(matrix!, p).map(tidy) : p) as Vec3;
  const direction = (d: Vec3) => (rotated ? r!.map((row) => tidy(row[0] * d[0] + row[1] * d[1] + row[2] * d[2])) : d) as Vec3;
  const size = (v: number) => (affine && affine.scale !== 1 ? tidy(v * affine.scale) : v);
  // Axis-aligned boxes stay axis-aligned: exact for quarter turns, enclosing for other angles.
  const extent = (d: Vec3) => (moved ? r!.map((row) => tidy((Math.abs(row[0]) * d[0] + Math.abs(row[1]) * d[1] + Math.abs(row[2]) * d[2]) * affine!.scale)) : d) as Vec3;

  // --- surface names ---
  const names = new Set(next.patches.map((p) => p.name));
  const map = patchTargets(previous, next);
  const targets = (name: string) => (map && Object.hasOwn(map, name) ? map[name] : [name]).filter((n) => names.has(n));
  const sources = new Map<string, number>();
  for (const p of previous?.patches || []) for (const t of targets(p.name)) sources.set(t, (sources.get(t) || 0) + 1);
  /** The new names of a selection, and whether each merged surface was selected completely. */
  const follow = (list: string[]) => {
    const hits = new Map<string, number>();
    for (const name of new Set(list)) for (const t of targets(name)) hits.set(t, (hits.get(t) || 0) + 1);
    return { patches: [...hits.keys()], whole: [...hits].every(([t, n]) => n >= (sources.get(t) || 1)) };
  };
  /** A single surface that must stay exactly itself (an inlet, an opening). */
  const single = (name: string) => { const f = follow([name]); return f.patches.length === 1 && f.whole ? f.patches[0] : null; };

  let widened = false;
  let intent: Intent | undefined = w.intent;
  if (w.intent) {
    const old = w.intent, selection = follow(old.patches);
    const everything = old.kind === 'aerodynamics' && (!old.patches.length || new Set(old.patches).size >= (previous?.patches.length ?? Infinity));
    intent = { ...old, patches: everything ? [...names] : selection.patches };
    widened = old.kind !== 'pipe' && !everything && !selection.whole;
    if (old.patches.length && !intent.patches.length && old.kind !== 'pipe') {
      cleared.push(old.kind === 'propeller' ? 'the rotating parts' : 'the measured parts (all parts are measured now)');
      if (old.kind === 'aerodynamics') intent.patches = [...names];
    }
    for (const end of ['inlet', 'outlet'] as const) {
      if (!old[end]) continue;
      intent[end] = single(old[end]) || '';
      if (!intent[end] && old.kind === 'pipe') cleared.push(`the ${end} surface`);
    }
    if (affine) {
      intent.origin = point(old.origin); intent.axis = direction(old.axis);
      if (old.ride_height_m) intent.ride_height_m = size(old.ride_height_m);
    } else {
      intent.origin = next.bounds[0].map((v, i) => (v + next.bounds[1][i]) / 2) as Vec3;
      intent.axis_mode = 'auto';
      if (old.kind === 'propeller') cleared.push('the rotor centre and axis (detected again)');
      if (old.ride_height_m) { intent.ride_height_m = 0; if (old.kind === 'aerodynamics') cleared.push('the ride height'); }
    }
    if (old.waterline_z !== undefined) {
      // A waterline is a height: it follows the model only while up stays up.
      if (affine && direction([0, 0, 1])[2] === 1) intent.waterline_z = tidy(old.waterline_z * affine.scale + affine.translation[2]);
      else {
        intent.waterline_z = next.bounds[0][2] + 0.4 * (next.bounds[1][2] - next.bounds[0][2]);
        if (old.fluid === 'multiphase') cleared.push('the waterline (back to 40 % of the height)');
      }
    }
  }

  const overrides: Overrides = { ...(w.overrides || {}) };
  // Accepting an open surface was a decision about openings that are gone once the model is closed.
  if (isClosed(next)) delete overrides.open_surfaces;
  // Outside a body the automatic point always lies in the flow; a rotated one may leave the tunnel.
  if (overrides.fluid_point) {
    if (affine && (!rotated || w.intent?.kind === 'pipe')) overrides.fluid_point = point(overrides.fluid_point);
    else { delete overrides.fluid_point; cleared.push('the point inside the fluid (automatic again)'); }
  }
  if (affine) {
    if (overrides.reference_area) overrides.reference_area = tidy(overrides.reference_area * affine.scale ** 2);
    if (overrides.reference_length) overrides.reference_length = size(overrides.reference_length);
    if (overrides.front_axle) overrides.front_axle = point(overrides.front_axle);
    if (overrides.rear_axle) overrides.rear_axle = point(overrides.rear_axle);
  } else {
    if (overrides.reference_area || overrides.reference_length) cleared.push('the reference area and length (automatic again)');
    if (overrides.front_axle || overrides.rear_axle) cleared.push('the axle positions');
    delete overrides.reference_area; delete overrides.reference_length; delete overrides.front_axle; delete overrides.rear_axle;
  }

  const e = overrides.elements;
  if (e) {
    /** Keep the elements that can follow; name the ones that cannot. */
    const keep = <T, >(list: T[] | undefined, label: (x: T) => string, move: (x: T) => T | null) => list?.flatMap((x) => {
      const out = move(x);
      if (!out) cleared.push(label(x));
      return out ? [out] : [];
    });
    /** Positioned elements that also name surfaces: the surfaces must follow as a whole. */
    const parts = <T extends { patches: string[] }>(x: T): T | null => { const f = follow(x.patches); return affine && f.patches.length && f.whole ? { ...x, patches: f.patches } : null; };
    const elements: ElementsDraft = {
      wheels: keep(e.wheels, (x) => x.name, (x) => { const p = parts(x); return p && { ...p, center: point(x.center), axis: direction(x.axis), radius: size(x.radius) }; }),
      rotating_zones: keep(e.rotating_zones, (x) => x.name, (x) => { const p = parts(x); return p && { ...p, origin: point(x.origin), axis: direction(x.axis), radius: size(x.radius), length: size(x.length), blade_radius: size(x.blade_radius) }; }),
      porous: keep(e.porous, (x) => x.name, (x) => affine && { ...x, center: point(x.center), axis: direction(x.axis), up: direction(x.up), width_m: size(x.width_m), height_m: size(x.height_m), thickness_m: size(x.thickness_m) }),
      actuator_disks: keep(e.actuator_disks, (x) => x.name, (x) => affine && { ...x, center: point(x.center), axis: direction(x.axis), diameter_m: size(x.diameter_m),
        ...(x.thickness_m ? { thickness_m: size(x.thickness_m) } : {}) }),
      design_boxes: keep(e.design_boxes, (x) => x.name, (x) => affine && { ...x, center: point(x.center), dimensions: extent(x.dimensions), max_displacement_m: size(x.max_displacement_m) }),
      openings: keep(e.openings, (x) => `the opening on ${x.patch}`, (x) => { const patch = single(x.patch); return patch ? { ...x, patch } : null; }),
    };
    overrides.elements = Object.fromEntries(Object.entries(elements).filter(([, list]) => list)) as ElementsDraft;
  }
  return { workspace: { ...w, geometry_id: next.id, intent, overrides, attestation: undefined, ack: '' }, cleared, moved, widened };
}

/** Metres that one unit of the imported file stands for in this revision; null when the file named
 *  its own unit, so there is nothing to choose. */
function fileFactor(geometry: Geometry): number | null {
  const [first, ...rest] = geometry.operations || [], unit = UNIT_FACTOR[first?.import_units];
  return unit ? rest.reduce((f, op) => f * (op.scale ?? 1) * (UNIT_FACTOR[op.units ?? 'm'] ?? 1), unit) : null;
}
/** The scale that makes this revision read the file in another unit. */
export function scaleToRead(geometry: Geometry, unit: string): number | null {
  const factor = fileFactor(geometry);
  return factor && Number((UNIT_FACTOR[unit] / factor).toPrecision(12));
}
/** The unit the file is read in with this scale previewed, or null for any other scale. */
export function fileUnit(geometry: Geometry, scale: number): string | null {
  const factor = fileFactor(geometry);
  return (factor && Object.keys(UNIT_FACTOR).find((u) => Math.abs(UNIT_FACTOR[u] / (factor * scale) - 1) < 1e-6)) || null;
}
