import { describe, expect, it } from 'vitest';
import { model } from '../../test/model';
import { SI } from '../../lib/units';
import { missingParts } from './missingParts';
import { monitored } from './ProgressView';

describe('parts that are missing from the mesh', () => {
  const geometry = model('g', ['w_0', 'w_1', 'mast', 'loose'], { parts: [{ id: 'all', parent_id: null, name: 'Car', patches: [] }, { id: 'w', parent_id: 'all', name: 'Wing', patches: ['w_0', 'w_1'] }, { id: 'm', parent_id: 'all', name: 'Mast', patches: ['mast'] }] } as any);
  it('are named by part, the largest loss first', () => {
    const { lost, covered } = missingParts(geometry, { lost_surfaces: { w_1: 0.4, mast: 1 }, covered_surfaces: ['w_0', 'w_1', 'loose'] });
    expect(lost).toEqual([{ name: 'Mast', patches: ['mast'], share: 1, whole: true }, { name: 'Wing', patches: ['w_1'], share: 0.4, whole: false }]);
    expect(covered.map((p) => [p.name, p.whole])).toEqual([['Wing', true], ['loose', true]]);
  });
  it('are none for a mesh made before the check', () => {
    expect(missingParts(geometry, undefined)).toEqual({ lost: [], covered: [] });
    expect(missingParts(geometry, {})).toEqual({ lost: [], covered: [] });
  });
});

describe('live loads', () => {
  it('convert a torque as a moment, not as a force', () => {
    const units = { ...SI, force: 'lbf', moment: 'lbf·ft' };
    expect(monitored('thrust_n', units)).toMatchObject({ name: 'thrust', unit: 'lbf', factor: expect.closeTo(0.2248, 4) });
    expect(monitored('torque_nm', units)).toMatchObject({ name: 'torque', unit: 'lbf·ft', factor: expect.closeTo(0.7376, 4) });
  });
});
