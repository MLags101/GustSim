import type { CameraPreset, Geometry, Opening, SceneData, Vec3 } from '../../api/types';
import type { Outline } from '../../viewer/sceneGeometry';
import { partOfSurface } from './parts';

export const cappable = (o: Opening) => o.loop !== null && o.planar;
export const openingsOf = (geometry: Geometry | undefined): Opening[] => geometry?.diagnostics.openings || [];

/** The parts around each opening, in the order of the list. */
export function openingOwners(geometry: Geometry): string[] {
  const owner = partOfSurface(geometry);
  return openingsOf(geometry).map((o) => [...new Set(o.patches.map((name) => owner.get(name)?.name ?? name))].join(', ') || geometry.filename);
}

const minus = (a: number[], b: number[]) => a.map((v, i) => v - b[i]);
const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** Look straight at an opening from outside the model, close enough to fill a good part of the view. */
export function openingCamera(geometry: Geometry, opening: Opening): CameraPreset {
  const middle = geometry.bounds[0].map((v, i) => (v + geometry.bounds[1][i]) / 2), outward = minus(opening.center, middle);
  const loop = opening.loop === null ? null : geometry.diagnostics.open_loops?.find((l) => l.id === opening.loop);
  const span = Math.hypot(...geometry.dimensions);
  let direction = loop ? (dot(loop.normal, outward) < 0 ? loop.normal.map((v) => -v) : loop.normal) : outward;
  if (Math.hypot(...direction) < 1e-9 * span || !direction.every(Number.isFinite)) direction = [-1, -1, 0.6];
  const length = Math.hypot(...direction), unit = direction.map((v) => v / length);
  const distance = Math.max(3 * opening.size_m, 0.02 * span);
  return { position: opening.center.map((v, i) => v + unit[i] * distance) as Vec3, focal_point: opening.center, view_up: Math.abs(unit[2]) > 0.95 ? [1, 0, 0] : [0, 0, 1] };
}

/** Rims of the openings as lines over the model: the open edges where the rim is one ring, a small
 *  cross where it is not. `only` picks one opening of the list. */
export function openingOutline(geometry: Geometry, scene: SceneData, style: Pick<Outline, 'color' | 'width'>, only: number | null = null): Outline | null {
  const all = openingsOf(geometry), list = only === null ? all : all[only] ? [all[only]] : [];
  if (!list.length) return null;
  const rings = new Map((geometry.diagnostics.open_loops || []).map((l) => [l.id, l.vertices]));
  const points: number[] = [], lines: number[] = [], count = scene.points.length / 3;
  for (const o of list) {
    const ring = o.loop === null ? null : rings.get(o.loop), start = points.length / 3;
    if (ring?.length && ring.every((v) => v < count)) {
      for (const v of ring) points.push(scene.points[3 * v], scene.points[3 * v + 1], scene.points[3 * v + 2]);
      lines.push(ring.length + 1, ...ring.map((_, i) => start + i), start);
    } else {
      const at = minus(o.center, scene.center), reach = o.size_m / 2;
      for (let axis = 0; axis < 3; axis++) for (const side of [-1, 1]) points.push(...at.map((v, i) => (i === axis ? v + side * reach : v)));
      for (let axis = 0; axis < 3; axis++) lines.push(2, start + 2 * axis, start + 2 * axis + 1);
    }
  }
  return { center: scene.center, points: new Float32Array(points), lines: new Uint32Array(lines), ...style };
}
