import type { Vec3 } from '../api/types';
import { add, cross, dot, perpendicular, sub, times, unit } from '../lib/vec';
import { perPixel, project, sight, type Ray, type View } from './projection';

/** A position, three directions at right angles, and the full extent along each of them. */
export interface Pose { center: Vec3; axes: [Vec3, Vec3, Vec3]; size: Vec3 }
/** What the handles act on. A cylinder is round about its first direction. */
export interface GizmoTarget {
  shape: 'box' | 'cylinder' | 'model';
  pose: Pose;
  move: boolean;
  turn: boolean;
  /** Extents with their own handle, by direction, with the smallest value and the shown name. */
  sizes: { axis: 0 | 1 | 2; name: string; least?: number }[];
  /** Turns go about this point instead of the centre. */
  pivot?: Vec3;
}
export type Handle = { kind: 'move'; axis: 0 | 1 | 2 } | { kind: 'turn'; axis: 0 | 1 | 2 } | { kind: 'size'; axis: 0 | 1 | 2; name: string; least: number };
/** What the drag has done so far: a distance or an extent in metres, or an angle in degrees. */
export interface Dragged { pose: Pose; amount: number }

export const WORLD: Vec3[] = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
export const SNAP = 5;
export const ARROW = 104;

/** Two directions that make a right-handed frame with a line. */
export function frame(axis: number[], up?: number[]): [Vec3, Vec3, Vec3] {
  const a = unit(axis), raw = up && sub(up, times(a, dot(up, a)));
  const u = raw && Math.hypot(...raw) > 1e-9 ? unit(raw) : perpendicular(a);
  return [a, cross(u, a), u];
}

/** Turn a direction about a line through the origin (Rodrigues). */
export function turn(v: number[], axis: Vec3, degrees: number): Vec3 {
  const a = (degrees * Math.PI) / 180, c = Math.cos(a);
  return add(add(times(v, c), times(cross(axis, v), Math.sin(a))), times(axis, dot(axis, v) * (1 - c)));
}

/** Distance along a line to where it passes closest to the ray; null when they are parallel. */
function along(ray: Ray, origin: Vec3, direction: Vec3): number | null {
  const w = sub(origin, ray.origin), b = dot(direction, ray.direction), denominator = 1 - b * b;
  return denominator < 1e-4 ? null : (b * dot(w, ray.direction) - dot(w, direction)) / denominator;
}

/** The power of ten just below what one pixel covers: a dragged value never shows digits that the
 *  hand could not have chosen. */
export const step = (view: View, at: number[]) => 10 ** Math.floor(Math.log10(Math.max(perPixel(view, at), 1e-9)));
const round = (v: number, to: number) => Number((Math.round(v / to) * to).toPrecision(12)) || 0;

/** Begin dragging a handle at a screen position. The returned function gives the pose for each
 *  later position, always from the pose at the start, so nothing builds up. */
export function drag(view: View, target: GizmoTarget, handle: Handle, x: number, y: number): (x: number, y: number, free: boolean) => Dragged {
  const { pose } = target, start = pose.center, grid = step(view, start);
  if (handle.kind === 'turn') return dragTurn(view, target, WORLD[handle.axis], x, y);
  // Squares sit on the far side of the centre, where no arrow covers them.
  const line = handle.kind === 'move' ? WORLD[handle.axis] : times(pose.axes[handle.axis], -1);
  const grabbed = along(sight(view, x, y), start, line);
  let last: Dragged = { pose, amount: handle.kind === 'move' ? 0 : pose.size[handle.axis] };
  return (toX, toY) => {
    const now = along(sight(view, toX, toY), start, line);
    if (now === null || grabbed === null) return last;
    if (handle.kind === 'move') {
      const center = start.map((v, i) => (i === handle.axis ? round(v + now - grabbed, grid) : v)) as Vec3;
      return last = { pose: { ...pose, center }, amount: center[handle.axis] - start[handle.axis] };
    }
    const extent = Math.max(round(pose.size[handle.axis] + 2 * (now - grabbed), grid), handle.least, grid);
    const size = pose.size.map((v, i) => (i === handle.axis || (target.shape === 'cylinder' && handle.axis > 0 && i > 0) ? extent : v)) as Vec3;
    return last = { pose: { ...pose, size }, amount: extent };
  };
}

function dragTurn(view: View, target: GizmoTarget, axis: Vec3, x: number, y: number) {
  const { pose } = target, start = pose.center, u = perpendicular(axis), v = cross(axis, u);
  const angleAt = (px: number, py: number) => {
    const ray = sight(view, px, py), facing = dot(axis, ray.direction), t = dot(axis, sub(start, ray.origin)) / facing;
    if (!(t > 0)) return null;
    const d = sub(add(ray.origin, times(ray.direction, t)), start);
    return (Math.atan2(dot(d, v), dot(d, u)) * 180) / Math.PI;
  };
  const middle = project(view, start);
  // A ring seen from the side is a line on the screen: there the turn follows the hand along it.
  const flat = Math.abs(dot(axis, unit(sub(start, view.position)))) < 0.2;
  const tip = project(view, add(start, times(axis, perPixel(view, start) * 50)));
  const line = unit([tip.x - middle.x, tip.y - middle.y, 0]), beside = (p: { x: number; y: number }) => (p.x - middle.x) * line[0] + (p.y - middle.y) * line[1];
  // The near half of the ring moves one way across the screen and the far half the other way.
  const toward = sub(view.position, start), near = beside(project(view, add(start, times(unit(sub(toward, times(axis, dot(toward, axis)))), perPixel(view, start) * ringRadius(view, target)))));
  const far = Math.abs(near) > 4 && beside({ x, y }) * near < 0 ? -1 : 1;
  const across = [-line[1] * far, line[0] * far], reach = ringRadius(view, target);
  let last = angleAt(x, y), total = 0;
  return (toX: number, toY: number, free: boolean): Dragged => {
    if (flat) total = (((toX - x) * across[0] + (toY - y) * across[1]) / reach) * (180 / Math.PI);
    else {
      const now = angleAt(toX, toY);
      if (now !== null) { if (last !== null) total += ((now - last + 540) % 360) - 180; last = now; }
    }
    const amount = free ? Number(total.toFixed(1)) : Math.round(total / SNAP) * SNAP || 0;
    const pivot = target.pivot || start;
    return { amount, pose: { size: pose.size, axes: pose.axes.map((a) => turn(a, axis, amount)) as Pose['axes'], center: target.pivot ? add(pivot, turn(sub(start, pivot), axis, amount)) : start } };
  };
}

/** The element itself as polylines, for drawing while it moves. */
export function outline({ shape, pose }: Pick<GizmoTarget, 'shape' | 'pose'>): Vec3[][] {
  const { center, axes, size } = pose, at = (a: number, b: number, c: number) => add(center, add(times(axes[0], a * size[0]), add(times(axes[1], b * size[1]), times(axes[2], c * size[2]))));
  if (shape === 'model') return [];
  if (shape === 'box') return [-0.5, 0.5].flatMap((s) => [
    [at(s, -0.5, -0.5), at(s, 0.5, -0.5), at(s, 0.5, 0.5), at(s, -0.5, 0.5), at(s, -0.5, -0.5)],
    [at(-0.5, s, -0.5), at(0.5, s, -0.5)], [at(-0.5, s, 0.5), at(0.5, s, 0.5)],
  ]);
  const circle = (a: number) => Array.from({ length: 49 }, (_, i) => at(a, Math.cos((i * Math.PI) / 24) / 2, Math.sin((i * Math.PI) / 24) / 2));
  const spokes = [0, 1, 2, 3].map((i) => [at(0, 0, 0), at(0, [0.5, 0, -0.5, 0][i], [0, 0.5, 0, -0.5][i])]);
  if (!size[0]) return [circle(0), ...spokes];
  return [circle(-0.5), circle(0.5), ...[0, 1, 2, 3].map((i) => [-0.5, 0.5].map((a) => at(a, [0.5, 0, -0.5, 0][i], [0, 0.5, 0, -0.5][i])))];
}

/** Radius of the turn rings in pixels: around the model, but always inside the view. */
export function ringRadius(view: View, target: GizmoTarget): number {
  if (target.shape !== 'model') return 72;
  const reach = Math.hypot(...target.pose.size) / 2 / perPixel(view, target.pose.center);
  return Math.max(70, Math.min(reach * 0.85, 0.4 * Math.min(view.width, view.height)));
}

/** A ring about a world axis, cut into the half in front of the centre and the half behind it. */
export function ring(view: View, center: Vec3, axis: Vec3, pixels: number): { front: [number, number][][]; back: [number, number][][] } {
  const r = perPixel(view, center) * pixels, u = perpendicular(axis), v = cross(axis, u), depth = project(view, center).depth;
  const out = { front: [] as [number, number][][], back: [] as [number, number][][] };
  let previous: 'front' | 'back' | null = null;
  for (let i = 0; i <= 64; i++) {
    const a = (i * Math.PI) / 32, p = project(view, add(center, add(times(u, r * Math.cos(a)), times(v, r * Math.sin(a)))));
    const side = p.depth <= depth * (1 + 1e-9) ? 'front' : 'back';
    if (side !== previous) { const joined = previous && out[previous].at(-1)?.at(-1); out[side].push(joined ? [joined] : []); previous = side; }
    out[side].at(-1)!.push([p.x, p.y]);
  }
  return out;
}

/** The handles worth showing: nothing that points at the camera, and no turn that changes nothing. */
export function handles(view: View, target: GizmoTarget): Handle[] {
  const { pose } = target, looking = unit(sub(pose.center, view.position)), out: Handle[] = [];
  const reachable = (axis: Vec3) => Math.abs(dot(axis, looking)) < 0.985;
  if (target.turn) for (const axis of [0, 1, 2] as const) if (target.shape !== 'cylinder' || Math.abs(dot(WORLD[axis], pose.axes[0])) < 0.9999) out.push({ kind: 'turn', axis });
  if (target.move) for (const axis of [0, 1, 2] as const) if (reachable(WORLD[axis])) out.push({ kind: 'move', axis });
  for (const { axis, name, least = 0 } of target.sizes) if (reachable(pose.axes[axis])) out.push({ kind: 'size', axis, name, least });
  return out;
}
