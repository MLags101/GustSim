import { describe, expect, it } from 'vitest';
import { ASSEMBLY, faces, model } from '../../test/model';
import { coverage, groupIndex, groupsFor, partRows, withPatches, withoutPatches } from './parts';
import { matchSurfaces } from './SurfaceSelect';

describe('part and surface lookups', () => {
  it('nests parts by their parent and survives a cycle or a missing parent', () => {
    const geometry = model('g', ['a', 'b'], { parts: [
      { id: 'root', parent_id: null, name: 'Car', patches: ['a', 'b'] }, { id: 'axle', parent_id: 'root', name: 'Axle', patches: ['a', 'b'] },
      { id: 'wheel', parent_id: 'axle', name: 'Wheel', patches: ['b'] }, { id: 'x', parent_id: 'y', name: 'X', patches: [] }, { id: 'y', parent_id: 'x', name: 'Y', patches: [] }] });
    expect(partRows(geometry).slice(0, 3).map((p) => p.depth)).toEqual([0, 1, 2]);
    expect(partRows(geometry)[3].depth).toBe(64);
    expect(partRows(model('g', ['a'])).map((p) => [p.name, p.patches])).toEqual([['a', ['a']]]);
  });
  it('maps names to groups and reports partial coverage', () => {
    const index = groupIndex(model('g', ['a', 'b', 'c']));
    expect(groupsFor(index, ['c', 'a', 'gone', 'a'])).toEqual([3, 1]);
    expect(coverage(['a', 'b'], new Set(['a']))).toBe('some');
    expect(coverage(['a', 'b'], new Set(['a', 'b']))).toBe('all');
    expect(coverage([], new Set(['a']))).toBe('none');
    expect(withoutPatches(withPatches(['a'], ['a', 'b']), ['a'])).toEqual(['b']);
  });
  it('stays fast on a 20,117-surface assembly', () => {
    const names = faces(), parts = Array.from({ length: Math.ceil(ASSEMBLY / 12) }, (_, i) => ({ id: `p${i}`, parent_id: i ? `p${Math.floor((i - 1) / 2)}` : null, name: `Part ${i}`, patches: names.slice(i * 12, i * 12 + 12) }));
    const geometry = model('g', names, { parts });
    const start = performance.now();
    // What ten clicks on the model cost. Comparing every name with every other took seconds for one.
    for (let i = 0; i < 10; i++) {
      expect(groupsFor(groupIndex(geometry), names)).toHaveLength(ASSEMBLY);
      const chosen = new Set(names);
      expect(partRows(geometry).filter((p) => coverage(p.patches, chosen) === 'all')).toHaveLength(parts.length);
      expect(withoutPatches(names, names)).toEqual([]);
      expect(withPatches(names, names)).toHaveLength(ASSEMBLY);
    }
    expect(performance.now() - start).toBeLessThan(2000);
  });
  it('searches surfaces by name with a bounded list', () => {
    expect(matchSurfaces(faces(), 'FACE_20116')).toEqual(['part_1676_face_20116']);
    expect(matchSurfaces(faces(), '')).toHaveLength(100);
  });
});
