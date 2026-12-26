import { ApiError, api, post } from '../../api/client';
import type { Geometry, Run, Simulation, Spec, Vec3 } from '../../api/types';
import { applyOverrides, defaultIntent, presetRequest, type Intent, type Overrides, type SetupWorkspace } from './useSetup';

const tidy = (v: number) => (Math.abs(v) < 1e-12 ? 0 : Number(v.toPrecision(12)));
const negative = (v: number[]) => v.map((x) => -x || 0) as Vec3;
const dot = (a: number[], b: number[]) => a.reduce((sum, v, i) => sum + v * b[i], 0);

/** Guided settings that reproduce a simulation's own configuration. Null when the configuration
 *  did not come from a guided template (pipe, object, rotor) and cannot be expressed as one. */
export function draftFromSpec(spec: any, geometry: Geometry): { intent: Intent; overrides: Overrides } | null {
  const kind = spec?.use_case?.kind;
  if (!['aerodynamics', 'propeller', 'pipe'].includes(kind) || !spec.flow) return null;
  const boundaries: any[] = spec.boundaries || [];
  const inlet = boundaries.find((b) => ['velocity_inlet', 'flow_inlet', 'pressure_inlet'].includes(b.kind));
  const outlet = boundaries.find((b) => b.kind === 'pressure_outlet');
  if (kind === 'pipe' && (!inlet || !outlet)) return null;
  if (kind === 'propeller' && !spec.rotation?.enabled) return null;

  const intent: Intent = { ...defaultIntent({ ...geometry, sample_setup: undefined }), kind, inlet: '', outlet: '',
    fluid: spec.free_surface ? 'multiphase' : spec.fluid?.name === 'water' ? 'water' : 'air', turbulence: spec.flow.turbulence, speed: spec.flow.speed,
    tier: spec.mesh?.tier || 'custom' };
  if (kind === 'aerodynamics') {
    // The flow angles are the authority: batch members change them without touching the axes.
    const a = (spec.flow.alpha_deg || 0) * Math.PI / 180, b = (spec.flow.beta_deg || 0) * Math.PI / 180;
    const flow = [Math.cos(a) * Math.cos(b), Math.sin(b), Math.sin(a) * Math.cos(b)].map(tidy);
    const given: number[] = spec.references?.lift_axis || [0, 0, 1], along = dot(given, flow);
    const lift = Math.abs(along) > 1e-9 ? given.map((v, i) => v - along * flow[i]) : given;
    const length = Math.hypot(...lift) || 1;
    intent.direction = negative(flow);
    intent.lift_axis = (length === 1 ? lift : lift.map((v) => tidy(v / length))) as Vec3;
    intent.patches = [...(spec.use_case.force_patches || [])];
    // Openings are taken out of the measured walls again when the draft is compiled.
    intent.ground = spec.environment?.ground || 'none';
    intent.ride_height_m = spec.environment?.ride_height_m || 0;
    if (spec.free_surface) intent.waterline_z = spec.free_surface.waterline_z;
  } else if (kind === 'propeller') {
    // 'manual' keeps this axis and centre; automatic detection would replace them on opening.
    Object.assign(intent, { patches: [...spec.rotation.patches], origin: spec.rotation.origin, axis: spec.rotation.axis, rpm: spec.rotation.rpm, axis_mode: 'manual' });
  } else {
    Object.assign(intent, { inlet: inlet.patch, outlet: outlet.patch, driving: inlet.kind === 'flow_inlet' ? 'flow' : inlet.kind === 'pressure_inlet' ? 'pressure' : 'speed',
      flow_rate: inlet.flow_rate, inlet_pressure_pa: inlet.pressure_pa, outlet_pressure_pa: outlet.pressure_pa, patches: [...(spec.use_case.force_patches || [])] });
  }
  if (spec.compressible) {
    const c = spec.compressible;
    Object.assign(intent, { regime: c.regime, mach: tidy(spec.flow.speed / spec.fluid.speed_of_sound) },
      c.altitude_m != null ? { atmosphere: 'isa', altitude_m: c.altitude_m } : { atmosphere: 'custom', pressure_pa: c.pressure_pa, temperature_k: c.temperature_k });
  }

  const e = spec.elements || {}, overrides: Overrides = {};
  const elements = Object.fromEntries((['wheels', 'porous', 'openings', 'rotating_zones', 'design_boxes', 'actuator_disks'] as const).filter((k) => e[k]?.length).map((k) => [k, e[k]]));
  if (Object.keys(elements).length) overrides.elements = elements;
  if (spec.references?.front_axle) overrides.front_axle = spec.references.front_axle;
  if (spec.references?.rear_axle) overrides.rear_axle = spec.references.rear_axle;
  if (spec.design?.enabled) overrides.design = { enabled: true, objective: spec.design.objective, iterations: spec.design.iterations, cycles: spec.design.cycles };
  if (spec.time?.mode === 'transient') overrides.time = spec.time;
  if (spec.mesh?.open_surfaces && spec.mesh.open_surfaces !== 'refuse') overrides.open_surfaces = spec.mesh.open_surfaces;
  if (spec.convergence) overrides.early_stop = !!spec.convergence.enabled;
  if (intent.tier === 'custom' && spec.mesh) {
    const { base_cells, surface_level, feature_level, layers, max_cells, body_level } = spec.mesh;
    overrides.mesh = { base_cells, surface_level, feature_level, layers, max_cells, body_level };
  }
  return { intent, overrides };
}

const near = (a: number, b: number, tolerance = 1e-6) => Math.abs(a - b) <= tolerance * Math.max(Math.abs(a), Math.abs(b)) + 1e-12;
// Identity, confirmations and this computer's core count are not part of the physics.
const IGNORED = new Set(['name', 'project_id', 'schema_version', 'use_case.confirmed', 'use_case.references_confirmed', 'use_case.version', 'solver.processes']);

/** Configuration paths whose values differ. Settings one side does not know are skipped below the
 *  first level: older runs predate them, and a draft leaves backend defaults out. */
export function specDifferences(original: any, draft: any, path = ''): string[] {
  if (IGNORED.has(path) || original === undefined || (draft === undefined && path.includes('.'))) return [];
  if (typeof original === 'number' && typeof draft === 'number') return near(original, draft) ? [] : [path];
  if (Array.isArray(original) && Array.isArray(draft)) {
    if (original.every((v) => typeof v === 'string') && draft.every((v) => typeof v === 'string')) {
      const set = new Set(draft);
      return original.length === draft.length && original.every((v) => set.has(v)) ? [] : [path];
    }
    if (path === 'boundaries') {
      const byPatch = new Map(draft.map((b: any) => [b.patch, b]));
      return original.length === draft.length && original.every((b) => byPatch.has(b.patch) && !specDifferences(b, byPatch.get(b.patch), 'boundaries.x').length) ? [] : [path];
    }
    return original.length === draft.length && original.every((v, i) => !specDifferences(v, draft[i], `${path}.${i}`).length) ? [] : [path];
  }
  if (original && draft && typeof original === 'object' && typeof draft === 'object') {
    return Object.keys(original).flatMap((key) => specDifferences(original[key], draft[key], path ? `${path}.${key}` : key));
  }
  return (original ?? null) === (draft ?? null) ? [] : [path];
}

/** Settings the draft can pin where the regenerated setup came out different. */
export function pinValues(original: any, draft: any): Overrides {
  const pins: Overrides = {};
  const { references: r, solver: s, domain: d } = original;
  if (r?.area && !near(r.area, draft.references.area)) pins.reference_area = r.area;
  if (r?.length && !near(r.length, draft.references.length)) pins.reference_length = r.length;
  if (s?.iterations && s.iterations !== draft.solver.iterations) pins.iterations = s.iterations;
  if (s?.timeout_minutes && s.timeout_minutes !== draft.solver.timeout_minutes) pins.timeout_minutes = s.timeout_minutes;
  if (s?.auto_retry !== undefined && s.auto_retry !== draft.solver.auto_retry) pins.auto_retry = s.auto_retry;
  // Launching nudges the automatic point off the mesh planes; only a point placed elsewhere is kept.
  if (d?.fluid_point?.some((v: number, i: number) => Math.abs(v - draft.domain.fluid_point[i]) > 0.01 * (d.maximum[i] - d.minimum[i]))) pins.fluid_point = d.fluid_point;
  return pins;
}

const merge = (a: Overrides, b: Overrides) => ({ ...a, ...b });

/** The workspace of a draft that starts from what a simulation actually ran, with the settings
 *  that could not be carried over listed in `origin`. */
export async function duplicateWorkspace(sim: Simulation): Promise<SetupWorkspace> {
  const origin = (basis: 'spec' | 'draft' | 'model', differs: string[] = []) => ({ simulation_id: sim.id, name: sim.name, basis, differs });
  const own = sim.results_run_id || sim.stages.filter((s) => s.kind === 'solve' || s.kind === 'mesh').at(-1)?.id;
  const run = own ? await api<Run>(`/runs/${own}`) : null;
  if (run?.spec?.geometry_id) {
    const spec = run.spec;
    const geometry = await api<Geometry>(`/geometry/${spec.geometry_id}`);
    const draft = draftFromSpec(spec, geometry);
    if (draft) {
      const { intent } = draft;
      let differs: string[];
      let overrides = draft.overrides;
      try {
        const preview = await post<{ spec: Spec }>('/presets/preview', presetRequest(geometry.id, intent));
        const build = () => applyOverrides(preview.spec, overrides, undefined, '', '', sim.name, intent.tier, intent);
        overrides = merge(overrides, pinValues(spec, build()));
        differs = specDifferences(spec, build());
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        differs = [`the setup could not be rebuilt for comparison (${error.message})`];
      }
      return { version: 2, geometry_id: geometry.id, intent, overrides, origin: origin('spec', differs) };
    }
  }
  // Without a mappable configuration: the draft it was launched from, which may have changed since.
  const source = sim.project_id ? await api<{ workspace?: SetupWorkspace }>(`/projects/${sim.project_id}`).catch(() => null) : null;
  const w = source?.workspace;
  return w?.intent && w.geometry_id === sim.geometry.id
    ? { version: 2, geometry_id: w.geometry_id, intent: w.intent, overrides: w.overrides, origin: origin('draft') }
    : { version: 2, geometry_id: sim.geometry.id, origin: origin('model') };
}
