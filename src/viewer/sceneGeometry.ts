import type { SceneData } from '../api/types';

/** Lines drawn over the model (opening rims, leak markers). Points are relative to `center`, as
 *  in SceneData; the arrays go to the GPU as they are, so keep the object while it is unchanged. */
export interface Outline { center: number[]; points: Float32Array; lines: Uint32Array; color: [number, number, number]; width: number }

/** The triangles of the visible surfaces as vtk cells (3, a, b, c), with the group of each. */
export function sceneCells(scene: SceneData, hiddenGroups: readonly number[] = []): { polys: Uint32Array; groups: Int32Array } {
  const { triangles, groups } = scene, count = groups.length;
  const hidden = new Set(hiddenGroups);
  let kept = count;
  if (hidden.size) { kept = 0; for (let i = 0; i < count; i++) if (!hidden.has(groups[i])) kept++; }
  const polys = new Uint32Array(4 * kept), visible = kept === count ? groups : new Int32Array(kept);
  for (let i = 0, cell = 0; i < count; i++) {
    if (kept !== count) { if (hidden.has(groups[i])) continue; visible[cell] = groups[i]; }
    polys[4 * cell] = 3; polys[4 * cell + 1] = triangles[3 * i]; polys[4 * cell + 2] = triangles[3 * i + 1]; polys[4 * cell + 3] = triangles[3 * i + 2];
    cell++;
  }
  return { polys, groups: visible };
}

/** Write the RGB of every triangle: selected before highlighted before neutral. */
export function paintGroups(groups: ArrayLike<number>, selected: Iterable<number>, highlight: Iterable<number>, colors: { neutral: number[]; selected: number[]; highlight: number[] }, out: Uint8Array) {
  const special = new Map<number, number[]>();
  for (const g of highlight) special.set(g, colors.highlight);
  for (const g of selected) special.set(g, colors.selected);
  // Triangles of one surface follow each other, so the lookup runs once per run of equal groups.
  let group = NaN, rgb = colors.neutral;
  for (let i = 0; i < groups.length; i++) {
    if (groups[i] !== group) { group = groups[i]; rgb = special.get(group) || colors.neutral; }
    out[3 * i] = rgb[0]; out[3 * i + 1] = rgb[1]; out[3 * i + 2] = rgb[2];
  }
}

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
/** The preview transform (column-major) applied to points that are stored relative to `center`. */
export function placement(center: number[], matrix?: number[] | null): number[] {
  const out = [...(matrix || IDENTITY)];
  for (let row = 0; row < 3; row++) out[12 + row] += out[row] * center[0] + out[4 + row] * center[1] + out[8 + row] * center[2];
  return out;
}

/** Smallest box around some surfaces; null when they have no triangles. */
export function groupBounds({ points, center, triangles, groups }: SceneData, wanted: Iterable<number>): number[][] | null {
  const set = new Set(wanted), low = [Infinity, Infinity, Infinity], high = [-Infinity, -Infinity, -Infinity];
  for (let cell = 0; cell < groups.length; cell++) if (set.has(groups[cell])) for (let k = 0; k < 3; k++) for (let axis = 0; axis < 3; axis++) {
    const v = points[3 * triangles[3 * cell + k] + axis] + center[axis];
    if (v < low[axis]) low[axis] = v;
    if (v > high[axis]) high[axis] = v;
  }
  return low[0] <= high[0] ? [low, high] : null;
}

/** Smallest box around the model as the preview transform (column-major) shows it. */
export function movedBounds(scene: Pick<SceneData, 'points' | 'center'>, matrix: number[]): number[][] {
  const m = placement(scene.center, matrix), p = scene.points, low = [Infinity, Infinity, Infinity], high = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < p.length; i += 3) for (let row = 0; row < 3; row++) {
    const v = m[row] * p[i] + m[4 + row] * p[i + 1] + m[8 + row] * p[i + 2] + m[12 + row];
    if (v < low[row]) low[row] = v;
    if (v > high[row]) high[row] = v;
  }
  return [low, high];
}
