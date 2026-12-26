import type { Geometry, Vec3 } from '../../api/types';
import { angles, apply, rotation, transformMatrix, type Matrix3 } from '../../lib/euler';
import { length, sub } from '../../lib/vec';
import { WORLD, frame, type GizmoTarget, type Pose } from '../../viewer/gizmo';
import type { DesignBoxDraft, DiskElement, ElementsDraft, Intent, PorousElement, ZoneElement } from './useSetup';

/** What can be dragged in the 3D view: the model, the main rotor, or one element of a list. */
export type GizmoId = 'model' | 'rotor' | `${ElementList}:${number}`;
export type ElementList = 'rotating_zones' | 'porous' | 'actuator_disks' | 'design_boxes';
export interface Turned { rotation: Vec3; scale: number }
export interface Scene { geometry: Geometry; intent: Intent; elements: ElementsDraft; transform: Turned; region?: { radius?: number; length?: number; blade_radius?: number } | null }
/** Settings as the setup stores them: the part that a drag changes, or that undo puts back. */
export type Values = Record<string, unknown>;

const element = (id: GizmoId, elements: ElementsDraft) => { const [list, at] = id.split(':') as [ElementList, string]; return { list, index: Number(at), item: elements[list]?.[Number(at)] }; };
const tidy = (v: number[]) => v.map((n) => Number(n.toFixed(6)) || 0) as Vec3;
const box = (center: Vec3, dimensions: Vec3): Pose => ({ center, axes: WORLD as Pose['axes'], size: dimensions });
const round = (center: Vec3, axis: number[], thick: number, radius: number): Pose => ({ center, axes: frame(axis), size: [thick, 2 * radius, 2 * radius] });

export const centreOf = (geometry: Geometry) => geometry.bounds[0].map((v, i) => (v + geometry.bounds[1][i]) / 2) as Vec3;
export const isTurned = (t: Turned) => t.scale !== 1 || t.rotation.some((v) => Math.abs(v) > 1e-9);

/** The element as the handles see it; null when it is not there (any more). */
export function gizmoTarget(id: GizmoId, { geometry, intent, elements, transform, region }: Scene): GizmoTarget | null {
  if (id === 'model') {
    const m = rotation(transform.rotation), column = (i: number) => m.map((row) => row[i]) as Vec3;
    // The backend turns the model about the origin of its coordinates, so the centre moves too.
    return { shape: 'model', move: false, turn: true, sizes: [], pivot: [0, 0, 0], pose: { axes: [column(0), column(1), column(2)], center: apply(transformMatrix(transform.rotation, transform.scale), centreOf(geometry)) as Vec3,
      size: geometry.dimensions.map((d) => d * transform.scale) as Vec3 } };
  }
  if (id === 'rotor') return intent.kind !== 'propeller' ? null
    : { shape: 'cylinder', move: true, turn: true, sizes: [], pose: round(intent.origin, intent.axis, region?.length || 0, region?.radius || length(geometry.dimensions) / 4) };
  const { list, item } = element(id, elements);
  if (!item) return null;
  if (list === 'rotating_zones') {
    const z = item as ZoneElement;
    return { shape: 'cylinder', move: true, turn: true, pose: round(z.origin, z.axis, z.length, z.radius), sizes: [{ axis: 1, name: 'Diameter', least: 2.02 * z.blade_radius }, { axis: 0, name: 'Length' }] };
  }
  if (list === 'actuator_disks') {
    const d = item as DiskElement;
    return { shape: 'cylinder', move: true, turn: true, pose: round(d.center, d.axis, d.thickness_m || 0, d.diameter_m / 2), sizes: [{ axis: 1, name: 'Diameter' }] };
  }
  if (list === 'porous') {
    const p = item as PorousElement;
    return { shape: 'box', move: true, turn: true, pose: { center: p.center, axes: frame(p.axis, p.up), size: [p.thickness_m, p.width_m, p.height_m] },
      sizes: [{ axis: 1, name: 'Width' }, { axis: 2, name: 'Height' }, { axis: 0, name: 'Depth' }] };
  }
  const b = item as DesignBoxDraft;
  return { shape: 'box', move: true, turn: false, pose: box(b.center, b.dimensions), sizes: [{ axis: 0, name: 'Size X' }, { axis: 1, name: 'Size Y' }, { axis: 2, name: 'Size Z' }] };
}

/** The settings for a new pose. Only what the drag changed is written, so a move leaves a typed
 *  axis exactly as it was. */
export function valuesFrom(id: GizmoId, before: GizmoTarget, pose: Pose, scene: Scene): Values {
  const was = before.pose, moved = pose.center.some((v, i) => v !== was.center[i]), out: Values = {};
  const turned = pose.axes.some((a, k) => length(sub(a, was.axes[k])) > 1e-9), sized = (k: number) => pose.size[k] !== was.size[k];
  if (id === 'model') return { rotation: angles([0, 1, 2].map((row) => pose.axes.map((a) => a[row])) as Matrix3, scene.transform.rotation) };
  const { list } = element(id, scene.elements), origin = id === 'rotor' || list === 'rotating_zones';
  if (moved) out[origin ? 'origin' : 'center'] = pose.center;
  if (turned && list !== 'design_boxes') { out.axis = tidy(pose.axes[0]); if (list === 'porous') out.up = tidy(pose.axes[2]); }
  if (id === 'rotor') return Object.keys(out).length ? { ...out, axis_mode: 'manual' } : out;
  if (list === 'rotating_zones') { if (sized(1)) out.radius = pose.size[1] / 2; if (sized(0)) out.length = pose.size[0]; }
  if (list === 'actuator_disks' && sized(1)) out.diameter_m = pose.size[1];
  if (list === 'porous') { if (sized(0)) out.thickness_m = pose.size[0]; if (sized(1)) out.width_m = pose.size[1]; if (sized(2)) out.height_m = pose.size[2]; }
  if (list === 'design_boxes' && [0, 1, 2].some(sized)) out.dimensions = pose.size;
  return out;
}

/** The present values of some settings. */
export function read(id: GizmoId, keys: string[], { intent, elements, transform }: Scene): Values | null {
  const from = (id === 'model' ? transform : id === 'rotor' ? intent : element(id, elements).item) as Values | undefined;
  return from ? Object.fromEntries(keys.map((k) => [k, from[k]])) : null;
}

/** An element list with these values written to one element. */
export function written(id: GizmoId, values: Values, elements: ElementsDraft): Partial<ElementsDraft> {
  const { list, index } = element(id, elements);
  return { [list]: (elements[list] || []).map((x, i) => (i === index ? { ...x, ...values } : x)) };
}

/** One finished drag. It can be undone while the setup still holds what the drag left. */
export interface Change { id: GizmoId; before: Values; after: Values }
export function lastUndoable(history: Change[], scene: Scene): number {
  const same = (c: Change) => JSON.stringify(read(c.id, Object.keys(c.after), scene)) === JSON.stringify(c.after);
  for (let i = history.length - 1; i >= 0; i--) if (same(history[i])) return i;
  return -1;
}

export interface Shapes { boxes: { center: number[]; axis: number[]; up: number[]; size: number[] }[]; cylinders: { center: number[]; axis: number[]; radius: number; length: number }[] }
/** The outlines of every element that this case uses, except the one the handles draw. */
export function elementShapes(elements: ElementsDraft, active: GizmoId | null, matrix: number[] | null, transform: Turned): Shapes {
  const out: Shapes = { boxes: [], cylinders: [] }, m = rotation(transform.rotation), s = matrix ? transform.scale : 1;
  // A turn that is only previewed carries the elements with it, as applying it will.
  const at = (p: number[]) => (matrix ? apply(matrix, p) : p), to = (d: number[]) => (matrix ? m.map((row) => row[0] * d[0] + row[1] * d[1] + row[2] * d[2]) : d);
  for (const list of ['porous', 'design_boxes', 'actuator_disks', 'rotating_zones'] as const) (elements[list] || []).forEach((item, i) => {
    if (active === `${list}:${i}`) return;
    if (list === 'porous') { const p = item as PorousElement; out.boxes.push({ center: at(p.center), axis: to(p.axis), up: to(p.up), size: [p.thickness_m * s, p.width_m * s, p.height_m * s] }); }
    else if (list === 'design_boxes') { const b = item as DesignBoxDraft; out.boxes.push({ center: at(b.center), axis: to([1, 0, 0]), up: to([0, 0, 1]), size: b.dimensions.map((d) => d * s) }); }
    else if (list === 'actuator_disks') { const d = item as DiskElement; out.cylinders.push({ center: at(d.center), axis: to(d.axis), radius: (d.diameter_m * s) / 2, length: (d.thickness_m || 0) * s }); }
    else { const z = item as ZoneElement; out.cylinders.push({ center: at(z.origin), axis: to(z.axis), radius: z.radius * s, length: z.length * s }); }
  });
  return out;
}
