import { describe, expect, it } from 'vitest';
import type { SceneData } from '../api/types';
import { apply, transformMatrix } from '../lib/euler';
import { groupBounds, movedBounds, paintGroups, placement, sceneCells } from './sceneGeometry';

const scene: SceneData = { center: [10, 20, 30], patches: [], points: new Float32Array(12), triangles: new Uint32Array([0, 1, 2, 0, 1, 3, 1, 2, 3]), groups: new Int32Array([4, 5, 4]) };

describe('the model in the 3D view', () => {
  it('leaves out the triangles of hidden surfaces', () => {
    expect([...sceneCells(scene).polys]).toEqual([3, 0, 1, 2, 3, 0, 1, 3, 3, 1, 2, 3]);
    const shown = sceneCells(scene, [4]);
    expect([[...shown.polys], [...shown.groups]]).toEqual([[3, 0, 1, 3], [5]]);
    expect(sceneCells(scene, [4, 5]).polys).toHaveLength(0);
  });
  it('colours selected before highlighted before other surfaces', () => {
    const out = new Uint8Array(12);
    paintGroups(new Int32Array([1, 2, 3, 1]), [2], [2, 3], { neutral: [1, 1, 1], selected: [2, 2, 2], highlight: [3, 3, 3] }, out);
    expect([...out]).toEqual([1, 1, 1, 2, 2, 2, 3, 3, 3, 1, 1, 1]);
  });
  it('places centred points where the previewed model is', () => {
    const matrix = transformMatrix([20, -30, 40], 1.5, [1, 2, 3]), local = [0.5, -1, 2];
    const world = apply(matrix, [10.5, 19, 32]);
    apply(placement([10, 20, 30], matrix), local).forEach((v, i) => expect(v).toBeCloseTo(world[i], 9));
    expect(apply(placement([10, 20, 30]), local)).toEqual([10.5, 19, 32]);
  });
  it('measures surfaces, and the model as a preview turns it', () => {
    const solid = { ...scene, points: new Float32Array([0, 0, 0, 2, 0, 0, 0, 1, 0, 0, 0, 4]) };
    expect(groupBounds(solid, [4])).toEqual([[10, 20, 30], [12, 21, 34]]);
    expect(groupBounds(solid, [5])).toEqual([[10, 20, 30], [12, 20, 34]]);
    expect(groupBounds(solid, [9])).toBeNull();
    movedBounds(solid, transformMatrix([0, 0, 90], 2)).flat().forEach((v, i) => expect(v).toBeCloseTo([-42, 20, 60, -40, 24, 68][i], 9));
  });
  it('handles two million triangles quickly', () => {
    const n = 2_000_000, big = { ...scene, triangles: new Uint32Array(3 * n), groups: Int32Array.from({ length: n }, (_, i) => Math.floor(i / 7000)) };
    const start = performance.now();
    const cells = sceneCells(big, [3, 4]);
    paintGroups(cells.groups, [1], [2], { neutral: [1, 1, 1], selected: [2, 2, 2], highlight: [3, 3, 3] }, new Uint8Array(3 * n));
    expect(performance.now() - start).toBeLessThan(1500);
    expect(cells.groups).toHaveLength(n - 14000);
  });
});
