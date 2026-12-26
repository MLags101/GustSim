import { describe, expect, it } from 'vitest';
import type { Forces, Manifest } from '../../api/types';
import { clicked, partLoads, sumLoads } from './partLoads';

const load = (group: string, name: string, patches: string[], drag: number, change = {}): Forces['parts'][number] => ({ group, name, patches, wind: { drag_n: drag, lift_n: 2 * drag, side_n: 0, pressure_drag_n: 0.75 * drag, viscous_drag_n: 0.25 * drag },
  object: { x: drag, y: 0, z: 2 * drag }, cd_contribution: drag / 100, share_of_drag: drag / 10, ...change });
const forces = (...parts: Forces['parts']) => ({ parts }) as unknown as Forces;
const manifest = { parts: [{ index: 0, id: 'a', name: 'Wheel', patches: ['w1'] }, { index: 1, id: 'b', name: 'Wheel', patches: ['w2'] }, { index: 2, id: 'c', name: 'Hull', patches: ['h1', 'h2'] }, { index: 3, id: 'd', name: 'Mast', patches: ['m'] }] } as unknown as Manifest;

describe('loads of the parts', () => {
  const rows = partLoads(forces(load('part_0', 'Wheel', ['w1'], 1), load('part_1', 'Wheel', ['w2'], 3), load('part_2', 'Hull', ['h1', 'h2'], 6)), manifest);
  it('matches them to the 3D view by surface, since names repeat, and lists parts without loads last', () => {
    expect(rows.map((r) => [r.key, r.indices])).toEqual([['part_2', [2]], ['part_1', [1]], ['part_0', [0]], ['part:3', [3]]]);
    expect(rows[3].loads).toBeNull();
    expect(partLoads(forces(load('front', 'Front', ['w1', 'w2'], 4)), manifest)[0].indices).toEqual([0, 1]);
    expect(partLoads(forces(load('g', 'G', ['w1'], 4)), null)).toMatchObject([{ key: 'g', indices: [] }]);
  });
  it('adds up the selection in either frame', () => {
    expect(sumLoads(rows.slice(1, 3), 'wind').sum).toEqual({ force: { drag: 4, side: 0, lift: 8 }, pressureDrag: 3, frictionDrag: 1, cd: 0.04, share: 0.4, moment: null });
    expect(sumLoads(rows.slice(1, 3), 'object').sum!.force).toEqual({ x: 4, y: 0, z: 8 });
  });
  it('gives no sum for a part without loads, or for surfaces that would count twice', () => {
    expect(sumLoads(rows, 'wind')).toMatchObject({ sum: null, problem: expect.stringContaining('No loads were recorded for Mast') });
    const [a, b] = partLoads(forces(load('all', 'All', ['w1', 'h1'], 9), load('hull', 'Hull', ['h1'], 3)), manifest);
    expect(sumLoads([a, b], 'wind')).toMatchObject({ sum: null, problem: expect.stringMatching(/Hull shares surfaces/) });
  });
  it('gives a value only when every part of the sum has it', () => {
    const moment = (n: number) => ({ moment_nm: { wind: { roll: n, pitch: 2 * n, yaw: 3 * n }, object: { roll: -n, pitch: 0, yaw: 0 } } });
    const sum = (...parts: Forces['parts']) => sumLoads(partLoads(forces(...parts), manifest).filter((r) => r.loads), 'wind').sum!;
    expect(sum(load('a', 'A', ['w1'], 1, moment(1)), load('b', 'B', ['w2'], 1, moment(4))).moment).toEqual({ roll: 5, pitch: 10, yaw: 15 });
    const partly = sum(load('a', 'A', ['w1'], 1, moment(1)), load('b', 'B', ['w2'], 1, { cd_contribution: null }));
    expect(partly.moment).toBeNull();
    expect(partly.cd).toBeNull();
    expect(partly.share).toBeCloseTo(0.2);
  });
});

describe('clicking parts', () => {
  it('takes one part, lets go of it, and adds with a key held', () => {
    expect(clicked([], ['a'], false)).toEqual(['a']);
    expect(clicked(['a', 'b'], ['a'], false)).toEqual(['a']);
    expect(clicked(['a'], ['a'], false)).toEqual([]);
    expect(clicked(['a'], ['b'], true)).toEqual(['a', 'b']);
    expect(clicked(['a', 'b'], ['a'], true)).toEqual(['b']);
    expect(clicked(['a'], ['a', 'b'], true)).toEqual(['a', 'b']);
    // A click next to the model.
    expect(clicked(['a'], [], false)).toEqual([]);
    expect(clicked(['a'], [], true)).toEqual(['a']);
  });
});
