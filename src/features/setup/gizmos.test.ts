import { describe, expect, it } from 'vitest';
import type { Vec3 } from '../../api/types';
import { model } from '../../test/model';
import { rotation, transformMatrix } from '../../lib/euler';
import { turn, type Pose } from '../../viewer/gizmo';
import { elementShapes, gizmoTarget, lastUndoable, read, valuesFrom, written, type GizmoId, type Scene } from './gizmos';
import { defaultIntent, type ElementsDraft } from './useSetup';

const geometry = model('a', ['hull']);
const elements: ElementsDraft = {
  rotating_zones: [{ name: 'fan', origin: [1, 0, 0], axis: [0, 0, 2], rpm: 900, radius: 0.5, length: 0.2, blade_radius: 0.4, patches: [] }],
  actuator_disks: [{ name: 'motor', center: [2, 0, 0], axis: [1, 0, 0], diameter_m: 0.6, thrust_n: 5 }],
  porous: [{ name: 'radiator', center: [0, 1, 0], axis: [1, 0, 0], up: [0, 0, 1], width_m: 0.4, height_m: 0.3, thickness_m: 0.05, curve: [[1, 1], [2, 4]] }],
  design_boxes: [{ name: 'nose', center: [0, 0, 1], dimensions: [1, 2, 3], max_displacement_m: 0.01 }],
};
const scene = (change: Partial<Scene> = {}): Scene => ({ geometry, intent: defaultIntent(geometry), elements, transform: { rotation: [0, 0, 0], scale: 1 }, ...change });
const target = (id: GizmoId, s = scene()) => gizmoTarget(id, s)!;

describe('what the handles take hold of', () => {
  it('shows each element with its own size and only the handles it can use', () => {
    expect(target('rotating_zones:0')).toMatchObject({ shape: 'cylinder', turn: true, pose: { center: [1, 0, 0], size: [0.2, 1, 1] } });
    expect(target('rotating_zones:0').pose.axes[0]).toEqual([0, 0, 1]);
    // The zone has to stay around the blades.
    expect(target('rotating_zones:0').sizes[0].least).toBeGreaterThan(0.8);
    expect(target('actuator_disks:0')).toMatchObject({ pose: { size: [0, 0.6, 0.6] }, sizes: [{ name: 'Diameter' }] });
    expect(target('porous:0').pose.size).toEqual([0.05, 0.4, 0.3]);
    expect(target('design_boxes:0')).toMatchObject({ turn: false, pose: { size: [1, 2, 3] } });
  });
  it('has nothing for an element that is gone, or a rotor that the case does not have', () => {
    expect(gizmoTarget('porous:3', scene())).toBeNull();
    expect(gizmoTarget('rotor', scene())).toBeNull();
    expect(gizmoTarget('rotor', scene({ intent: { ...scene().intent, kind: 'propeller' } }))).toMatchObject({ shape: 'cylinder', sizes: [] });
  });
  it('turns the model about the origin of its file, as the backend does', () => {
    const { pose, pivot, move } = target('model', scene({ transform: { rotation: [0, 0, 90], scale: 2 } }));
    expect([pivot, move]).toEqual([[0, 0, 0], false]);
    pose.center.forEach((v, i) => expect(v).toBeCloseTo([-2, 4, 1][i], 9));
    expect(pose.size).toEqual([8, 4, 2]);
  });
});

const turned = (pose: Pose, axis: Vec3, degrees: number): Pose => ({ ...pose, axes: pose.axes.map((a) => turn(a, axis, degrees)) as Pose['axes'] });

describe('what a drag writes', () => {
  it('writes only what it changed', () => {
    const at = target('porous:0'), move = { ...at.pose, center: [0, 2, 0] as Vec3 };
    expect(valuesFrom('porous:0', at, move, scene())).toEqual({ center: [0, 2, 0] });
    expect(valuesFrom('porous:0', at, { ...at.pose, size: [0.05, 0.5, 0.3] }, scene())).toEqual({ width_m: 0.5 });
    const zone = target('rotating_zones:0');
    expect(valuesFrom('rotating_zones:0', zone, { ...zone.pose, size: [0.2, 1.2, 1.2] }, scene())).toEqual({ radius: 0.6 });
    expect(valuesFrom('rotating_zones:0', zone, { ...zone.pose, center: [3, 0, 0] }, scene())).toEqual({ origin: [3, 0, 0] });
    expect(valuesFrom('actuator_disks:0', target('actuator_disks:0'), target('actuator_disks:0').pose, scene())).toEqual({});
  });
  it('turns a radiator with its up direction', () => {
    const at = target('porous:0'), out = valuesFrom('porous:0', at, turned(at.pose, [0, 1, 0], 90), scene());
    expect(out).toEqual({ axis: [0, 0, -1], up: [1, 0, 0] });
  });
  it('makes a dragged rotor a manual one', () => {
    const s = scene({ intent: { ...scene().intent, kind: 'propeller', axis_mode: 'auto' } }), at = target('rotor', s);
    expect(valuesFrom('rotor', at, { ...at.pose, center: [1, 1, 1] }, s)).toEqual({ origin: [1, 1, 1], axis_mode: 'manual' });
    expect(valuesFrom('rotor', at, at.pose, s)).toEqual({});
  });
  it('gives the angles the numeric fields show', () => {
    const s = scene({ transform: { rotation: [10, 0, 0], scale: 1 } }), at = target('model', s);
    const { rotation: angles } = valuesFrom('model', at, turned(at.pose, [0, 0, 1], 35), s) as { rotation: Vec3 };
    [10, 0, 35].forEach((v, i) => expect(angles[i]).toBeCloseTo(v, 6));
  });
});

describe('undo', () => {
  it('takes back the newest drag that nothing has changed since', () => {
    const drags = [{ id: 'porous:0', before: { center: [9, 9, 9] }, after: { center: [0, 1, 0] } }, { id: 'actuator_disks:0', before: { diameter_m: 1 }, after: { diameter_m: 0.7 } }, { id: 'porous:5', before: {}, after: { width_m: 1 } }] as const;
    // The disk was typed over afterwards and element 5 is gone.
    const history = drags.map((d) => ({ ...d, before: { ...d.before }, after: { ...d.after } }));
    expect(lastUndoable(history, scene())).toBe(0);
    expect(lastUndoable(history.slice(1), scene())).toBe(-1);
    const back = written('porous:0', history[0].before, elements);
    expect(back.porous![0]).toMatchObject({ center: [9, 9, 9], width_m: 0.4 });
    expect(read('porous:0', ['center'], scene({ elements: { ...elements, ...back } }))).toEqual({ center: [9, 9, 9] });
  });
});

describe('outlines of the elements', () => {
  it('leaves out the one with the handles', () => {
    expect(elementShapes(elements, null, null, { rotation: [0, 0, 0], scale: 1 })).toMatchObject({ boxes: [{ size: [0.05, 0.4, 0.3] }, { size: [1, 2, 3] }], cylinders: [{ radius: 0.3 }, { radius: 0.5 }] });
    expect(elementShapes(elements, 'porous:0', null, { rotation: [0, 0, 0], scale: 1 }).boxes).toHaveLength(1);
  });
  it('carries them along with a previewed turn', () => {
    const t = { rotation: [0, 0, 90] as Vec3, scale: 2 }, [radiator] = elementShapes(elements, null, transformMatrix(t.rotation, t.scale), t).boxes;
    [-2, 0, 0].forEach((v, i) => expect(radiator.center[i]).toBeCloseTo(v, 9));
    rotation(t.rotation).map((row) => row[0]).forEach((v, i) => expect(radiator.axis[i]).toBeCloseTo(v, 9));
    expect(radiator.size).toEqual([0.1, 0.8, 0.6]);
  });
});
