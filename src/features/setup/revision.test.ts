import { describe, expect, it } from 'vitest';
import type { Vec3 } from '../../api/types';
import { ASSEMBLY, faces, model, operation } from '../../test/model';
import { fileUnit, revisionTransform, reviseWorkspace, scaleToRead } from './revision';
import { defaultIntent, type SetupWorkspace } from './useSetup';

const body = model('a', ['hull', 'duct', 'tyre', 'rim']);
const child = (names: string[], op: Record<string, unknown>, mapping: Record<string, string[]>) =>
  model('b', names, { parent_id: 'a', operations: [{ import: 'STEP' }, operation(op)], patch_mapping: mapping });
const same = Object.fromEntries(body.patches.map((p) => [p.name, [p.name]]));
const setup = (change: Partial<SetupWorkspace> = {}): SetupWorkspace => ({ version: 2, geometry_id: 'a', intent: { ...defaultIntent(body), ride_height_m: 0.1 },
  attestation: { key: 'k', dims: true, refs: true }, ack: 'x', overrides: {
    fluid_point: [-1, 0, 0], reference_area: 2, reference_length: 4, front_axle: [1, 0, 0],
    elements: { wheels: [{ name: 'wheel1', patches: ['tyre', 'rim'], center: [1, 0, 0], axis: [0, 1, 0], radius: 0.3, rotating: true }],
      porous: [{ name: 'radiator1', center: [0, 1, 0], axis: [1, 0, 0], up: [0, 0, 1], width_m: 0.5, height_m: 0.4, thickness_m: 0.1, curve: [[5, 330], [7, 556]] }],
      openings: [{ patch: 'duct', kind: 'outflow_pressure', value: 5 }], actuator_disks: [{ name: 'motor1', center: [1, 1, 1], axis: [0, 0, 1], diameter_m: 0.5, thrust_n: 3 }],
      design_boxes: [{ name: 'box1', center: [1, 0, 0], dimensions: [3, 2, 1], max_displacement_m: 0.02 }] } }, ...change });

describe('moving a setup to another geometry revision', () => {
  it('scales lengths, areas and positions with the model', () => {
    const { workspace: w, cleared, moved } = reviseWorkspace(setup(), body, child(['hull', 'duct', 'tyre', 'rim'], { scale: 0.001 }, same));
    expect(cleared).toEqual([]);
    expect(moved).toBe(true);
    expect(w).toMatchObject({ geometry_id: 'b', attestation: undefined, ack: '', intent: { origin: [0.002, 0.001, 0.0005], ride_height_m: 0.0001 },
      overrides: { fluid_point: [-0.001, 0, 0], reference_area: 2e-6, reference_length: 0.004, front_axle: [0.001, 0, 0] } });
    const e = w.overrides!.elements!;
    expect(e.wheels![0]).toMatchObject({ center: [0.001, 0, 0], axis: [0, 1, 0], radius: 0.0003 });
    expect(e.porous![0]).toMatchObject({ width_m: 0.0005, thickness_m: 0.0001, curve: [[5, 330], [7, 556]] });
    expect(e.actuator_disks![0]).toMatchObject({ diameter_m: 0.0005, thrust_n: 3 });
    expect(e.design_boxes![0]).toMatchObject({ dimensions: [0.003, 0.002, 0.001], max_displacement_m: 0.00002 });
  });
  it('turns elements with the model but not the travel direction', () => {
    const { workspace: w, cleared } = reviseWorkspace(setup(), body, child(['hull', 'duct', 'tyre', 'rim'], { rotation_deg: [0, 0, 90] }, same));
    const e = w.overrides!.elements!;
    expect(e.wheels![0]).toMatchObject({ center: [0, 1, 0], axis: [-1, 0, 0], radius: 0.3 });
    expect(e.porous![0]).toMatchObject({ center: [-1, 0, 0], axis: [0, 1, 0], up: [0, 0, 1] });
    expect(e.design_boxes![0].dimensions).toEqual([2, 3, 1]);
    expect(w.intent!.direction).toEqual([-1, 0, 0]);
    expect(w.overrides!.reference_area).toBe(2);
    // Around a body the turned point could leave the wind tunnel, so it is chosen again.
    expect(w.overrides!.fluid_point).toBeUndefined();
    expect(cleared).toEqual([expect.stringContaining('the point inside the fluid')]);
  });
  it('keeps a point inside a pipe inside it', () => {
    const w = setup(); w.intent = { ...w.intent!, kind: 'pipe', inlet: 'duct', outlet: 'rim' };
    const next = reviseWorkspace(w, body, child(['hull', 'duct', 'tyre', 'rim'], { rotation_deg: [0, 0, 90] }, same));
    expect(next.workspace.overrides!.fluid_point).toEqual([0, -1, 0]);
    expect(next.workspace.intent).toMatchObject({ inlet: 'duct', outlet: 'rim' });
  });
  it('follows merged surfaces, and never turns one opening into a whole part', () => {
    const w = setup(); w.intent!.patches = ['hull'];
    const { workspace, cleared, widened } = reviseWorkspace(w, body, child(['car', 'wheel'], { component_surfaces: true }, { hull: ['car'], duct: ['car'], tyre: ['wheel'], rim: ['wheel'] }));
    expect(workspace.intent!.patches).toEqual(['car']);
    expect(widened).toBe(true);
    expect(workspace.overrides!.elements!.wheels![0]).toMatchObject({ patches: ['wheel'], center: [1, 0, 0] });
    expect(workspace.overrides!.elements!.openings).toEqual([]);
    expect(cleared).toEqual(['the opening on duct']);
  });
  it('follows parts when a wrapped revision reports an empty mapping', () => {
    const parts = (car: string[], wheel: string[]) => ({ parts: [{ id: 'c', parent_id: null, name: 'Car', patches: car }, { id: 'w', parent_id: null, name: 'Wheel', patches: wheel }] });
    const before = model('a', ['hull', 'duct', 'tyre', 'rim'], parts(['hull', 'duct'], ['tyre', 'rim']));
    const next = model('b', ['c_surface', 'w_surface'], { parent_id: 'a', operations: [operation({ wrap: true })], patch_mapping: { hull: [], duct: [], tyre: [], rim: [] }, ...parts(['c_surface'], ['w_surface']) });
    const w = setup(); w.intent!.patches = ['tyre', 'rim'];
    const { workspace } = reviseWorkspace(w, before, next);
    expect(workspace.intent!.patches).toEqual(['w_surface']);
    expect(workspace.overrides!.elements!.wheels![0].patches).toEqual(['w_surface']);
  });
  it('clears and names what belongs to an unrelated geometry', () => {
    const { workspace: w, cleared } = reviseWorkspace(setup(), body, model('z', ['hull'], { bounds: [[0, 0, 0], [40, 20, 10]] }));
    expect(w.overrides).toMatchObject({ elements: { wheels: [], porous: [], actuator_disks: [], design_boxes: [], openings: [] } });
    expect([w.overrides!.reference_area, w.overrides!.reference_length, w.overrides!.front_axle, w.overrides!.fluid_point]).toEqual([undefined, undefined, undefined, undefined]);
    expect(w.intent!.origin).toEqual([20, 10, 5]);
    for (const name of ['wheel1', 'radiator1', 'motor1', 'box1', 'reference area', 'axle', 'opening on duct', 'point inside', 'ride height']) expect(cleared.join('; ')).toContain(name);
  });
  it('moves the waterline with the height and resets it when up changes', () => {
    const w = setup(); w.intent = { ...w.intent!, fluid: 'multiphase', waterline_z: 0.5 };
    expect(reviseWorkspace(w, body, child(['hull'], { scale: 2, translation: [0, 0, 1] }, same)).workspace.intent!.waterline_z).toBe(2);
    const turned = reviseWorkspace(w, body, child(['hull'], { rotation_deg: [90, 0, 0] }, same));
    expect(turned.workspace.intent!.waterline_z).toBe(0.4);
    expect(turned.cleared.join()).toContain('waterline');
  });
  it('includes the unit factor in the transform', () => {
    expect(revisionTransform(body, child(['hull'], { units: 'mm', scale: 2 }, same))).toEqual({ deg: [0, 0, 0] as Vec3, scale: 0.002, translation: [0, 0, 0] });
  });
  it('remaps a 20,117-surface assembly quickly', () => {
    const names = faces(), before = model('a', names);
    const next = model('b', [...new Set(names.map((n) => n.split('_face')[0]))], { parent_id: 'a', operations: [operation()], patch_mapping: Object.fromEntries(names.map((n) => [n, [n.split('_face')[0]]])) });
    const w: SetupWorkspace = { version: 2, geometry_id: 'a', intent: { ...defaultIntent(before), kind: 'propeller', patches: names.slice(12) } };
    const start = performance.now();
    const result = reviseWorkspace(w, before, next);
    expect(performance.now() - start).toBeLessThan(1000);
    expect(result.workspace.intent!.patches).toHaveLength(Math.ceil(ASSEMBLY / 12) - 1);
    expect(result.widened).toBe(false);
  });
});

describe('the unit of the file', () => {
  const imported = (unit: string | undefined, ...rest: Record<string, unknown>[]) => model('a', ['hull'], { operations: [{ import: 'STL', import_units: unit }, ...rest.map(operation)] });
  it('is read again with a scale, whatever was applied before', () => {
    expect(scaleToRead(imported('mm'), 'm')).toBe(1000);
    expect(scaleToRead(imported('mm'), 'mm')).toBe(1);
    expect(scaleToRead(imported('m', { scale: 0.001 }), 'in')).toBeCloseTo(25.4, 9);
    expect(fileUnit(imported('mm'), 1000)).toBe('m');
    expect(fileUnit(imported('m', { scale: 0.001 }), 1)).toBe('mm');
    expect(fileUnit(imported('mm'), 3)).toBeNull();
  });
  it('is no question for a file that names its own', () => {
    expect(scaleToRead(imported(undefined), 'm')).toBeNull();
    expect(fileUnit(imported(undefined), 1)).toBeNull();
  });
});
