import { describe, expect, it } from 'vitest';
import { model } from '../../test/model';
import { draftFromSpec, pinValues, specDifferences } from './duplicate';
import { applyOverrides, attestationAfter, elementsFor, presetRequest, setupKey } from './useSetup';

const geometry = model('g', ['hull', 'duct']);
const solved = () => ({
  name: 'Run', project_id: null, schema_version: 2, geometry_id: 'g', mode: 'external', fluid: { name: 'water', density: 998.2, speed_of_sound: 1482 },
  flow: { speed: 12, alpha_deg: 5, beta_deg: 0, turbulence: 'laminar' }, domain: { minimum: [-10, -10, -10], maximum: [10, 10, 10], fluid_point: [-9, 0, 0] },
  boundaries: [{ patch: 'hull', kind: 'wall' }, { patch: 'duct', kind: 'wall' }], rotation: { enabled: false }, mesh: { tier: 'regular', base_cells: 40, first_layer_m: 0.001 },
  solver: { iterations: 1500, processes: 8, timeout_minutes: 120, auto_retry: 0 }, references: { area: 3, length: 4, drag_axis: [1, 0, 0], lift_axis: [0, 0, 1], front_axle: null },
  use_case: { kind: 'aerodynamics', confirmed: true, references_confirmed: true, force_patches: ['hull'] }, environment: { ground: 'none', ride_height_m: 0 },
  elements: { openings: [{ patch: 'duct', kind: 'outflow_pressure', value: 5 }], wheels: [] }, convergence: { enabled: true }, time: { mode: 'steady' }, free_surface: null, design: { enabled: false }, compressible: null as any });

describe('a draft from a simulation', () => {
  it('takes the flow, parts and elements from the configuration that ran', () => {
    const { intent, overrides } = draftFromSpec(solved(), geometry)!;
    expect(intent).toMatchObject({ kind: 'aerodynamics', fluid: 'water', turbulence: 'laminar', speed: 12, tier: 'regular', patches: ['hull'], ground: 'none' });
    // A sweep member's angle of attack is part of its direction of travel; lift stays perpendicular.
    expect(Math.atan2(-intent.direction[2], -intent.direction[0]) * 180 / Math.PI).toBeCloseTo(5, 9);
    expect(intent.direction.reduce((sum, v, i) => sum + v * intent.lift_axis[i], 0)).toBeCloseTo(0, 9);
    expect(Math.hypot(...intent.lift_axis)).toBeCloseTo(1, 9);
    expect(overrides).toMatchObject({ early_stop: true, elements: { openings: [{ patch: 'duct' }] } });
  });
  it('keeps a rotor axis as it was and reads a pipe from its boundaries', () => {
    const rotor = { ...solved(), use_case: { kind: 'propeller' }, rotation: { enabled: true, patches: ['hull'], origin: [1, 2, 3], axis: [0, 0, -1], rpm: -6000 } };
    expect(draftFromSpec(rotor, geometry)!.intent).toMatchObject({ kind: 'propeller', origin: [1, 2, 3], axis: [0, 0, -1], rpm: -6000, axis_mode: 'manual', patches: ['hull'] });
    const pipe = { ...solved(), use_case: { kind: 'pipe' }, boundaries: [{ patch: 'hull', kind: 'flow_inlet', flow_rate: 0.2, pressure_pa: 0 }, { patch: 'duct', kind: 'pressure_outlet', pressure_pa: 7 }] };
    expect(draftFromSpec(pipe, geometry)!.intent).toMatchObject({ inlet: 'hull', outlet: 'duct', driving: 'flow', flow_rate: 0.2, outlet_pressure_pa: 7 });
  });
  it('reads the Mach number and atmosphere of a compressible run', () => {
    const spec = { ...solved(), fluid: { name: 'air', speed_of_sound: 300 }, flow: { ...solved().flow, speed: 240 }, compressible: { regime: 'transonic', altitude_m: 11000, pressure_pa: 1, temperature_k: 1 } };
    expect(draftFromSpec(spec, geometry)!.intent).toMatchObject({ regime: 'transonic', mach: 0.8, atmosphere: 'isa', altitude_m: 11000 });
  });
  it('declines a configuration no guided setup describes', () => {
    expect(draftFromSpec({ ...solved(), use_case: null }, geometry)).toBeNull();
    expect(draftFromSpec({ ...solved(), use_case: { kind: 'pipe' } }, geometry)).toBeNull();
  });
  it('pins values the preset would choose differently and names the rest', () => {
    const original = solved(), draft = { ...solved(), name: 'Other', solver: { iterations: 4000, processes: 2, timeout_minutes: 120, auto_retry: 0 }, references: { ...solved().references, area: 2.5 },
      mesh: { tier: 'regular', base_cells: 40, first_layer_m: 0.002 }, boundaries: [...solved().boundaries].reverse(), domain: { ...solved().domain, fluid_point: [-9.05, 0, 0] } };
    expect(pinValues(original, draft)).toEqual({ iterations: 1500, reference_area: 3 });
    expect(specDifferences(original, draft).sort()).toEqual(['domain.fluid_point', 'mesh.first_layer_m', 'references.area', 'solver.iterations']);
    expect(specDifferences(original, solved())).toEqual([]);
  });
});

describe('settings that apply to a case', () => {
  const elements = { wheels: [{ name: 'w' }], porous: [{ name: 'p' }], openings: [{ patch: 'duct' }], rotating_zones: [{ name: 'z' }], design_boxes: [{ name: 'b' }], actuator_disks: [{ name: 'd' }] } as any;
  const sent = (kind: any, ground?: string) => Object.entries(elementsFor(kind, ground, elements)).filter(([, list]) => list.length).map(([key]) => key).sort();
  it('sends only the elements of the chosen case type', () => {
    expect(sent('aerodynamics', 'moving')).toEqual(['actuator_disks', 'design_boxes', 'openings', 'porous', 'wheels']);
    expect(sent('aerodynamics', 'none')).toEqual(['actuator_disks', 'design_boxes', 'openings', 'porous']);
    expect(sent('propeller')).toEqual(['porous', 'rotating_zones']);
    expect(sent('pipe')).toEqual(['openings']);
  });
  it('leaves a sliding mesh, design advice, axles and a waterline behind on a case switch', () => {
    const overrides: any = { elements, time: { mode: 'transient', sliding_mesh: true }, design: { enabled: true }, front_axle: [1, 0, 0] };
    const intent: any = { ...draftFromSpec(solved(), geometry)!.intent, fluid: 'multiphase', waterline_z: 1 };
    const build = (kind: string) => applyOverrides({ ...solved(), use_case: { kind, force_patches: ['hull', 'duct'] }, design: undefined } as any, overrides, undefined, 'k', 'p', 'n', 'basic', { ...intent, kind }) as any;
    expect(build('aerodynamics')).toMatchObject({ time: { sliding_mesh: false }, design: { enabled: true }, references: { front_axle: [1, 0, 0] }, free_surface: { waterline_z: 1 }, use_case: { force_patches: ['hull'] } });
    expect(build('propeller')).toMatchObject({ time: { sliding_mesh: true }, references: { front_axle: null }, use_case: { force_patches: ['hull', 'duct'] } });
    expect(build('pipe').design).toBeUndefined();
    expect(build('propeller').free_surface).toBeUndefined();
    expect(presetRequest('g', { ...intent, kind: 'pipe' }).fluid).toBe('water');
  });
  it('withdraws a confirmation when the confirmed value changes', () => {
    const attestation = { key: 'k', dims: true, refs: true };
    expect(attestationAfter(attestation, { iterations: 5 })).toEqual(attestation);
    expect(attestationAfter(attestation, { fluid_point: [0, 0, 0] })).toMatchObject({ dims: false, refs: true });
    expect(attestationAfter(attestation, { reference_area: 2 })).toMatchObject({ dims: true, refs: false });
  });
  it('identifies a setup regardless of its confirmations', () => {
    const spec: any = solved();
    expect(setupKey(spec)).toBe(setupKey({ ...spec, use_case: { ...spec.use_case, confirmed: false } }));
    expect(setupKey(spec)).not.toBe(setupKey({ ...spec, flow: { ...spec.flow, speed: 13 } }));
  });
});
