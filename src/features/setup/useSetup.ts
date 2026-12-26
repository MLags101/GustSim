import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, isTransient, post, put } from '../../api/client';
import { qk, useCapabilities, useEstimate, useGeometry, useHealth, useProject, useScene, useValidation } from '../../api/queries';
import type { Geometry, Project, SceneData, Spec, ValidationReport, Vec3 } from '../../api/types';
import { Autosaver, type SaveState } from '../../lib/autosave';
import { configurationKey } from '../../lib/configurationKey';
import type { GizmoId } from './gizmos';
import { reviseWorkspace, type RevisionResult } from './revision';

export type UseCase = 'aerodynamics' | 'propeller' | 'pipe';
export type Tier = 'basic' | 'regular' | 'advanced' | 'custom';
export interface Intent {
  kind: UseCase; fluid: 'air' | 'water' | 'multiphase'; turbulence: 'kOmegaSST' | 'laminar'; speed: number;
  direction: Vec3; lift_axis: Vec3; inlet: string; outlet: string; driving: 'flow' | 'speed' | 'pressure';
  flow_rate: number; inlet_pressure_pa: number; outlet_pressure_pa: number; patches: string[];
  origin: Vec3; axis: Vec3; rpm: number; tier: Tier;
  ground?: 'none' | 'static' | 'moving' | 'slip'; ride_height_m?: number; waterline_z?: number;
  /** 'auto': axis and centre follow detection from the selected rotating parts; 'manual': user-set. */
  axis_mode?: 'auto' | 'manual';
  /** Compressible air (experimental, objects in air): the free stream is a Mach number and an
   *  ISA altitude, or explicit pressure and temperature. */
  regime?: Regime; mach?: number; atmosphere?: 'isa' | 'custom'; altitude_m?: number; pressure_pa?: number; temperature_k?: number;
}
export type Regime = 'incompressible' | 'transonic' | 'supersonic';
export const compressible = (intent: Intent | undefined) =>
  !!intent && (intent.kind === 'aerodynamics' || (intent.kind === 'propeller' && intent.regime === 'transonic'))
  && intent.fluid === 'air' && !!intent.regime && intent.regime !== 'incompressible';
/** Default free-stream Mach: a flight Mach for an object, a small axial inflow for a rotor. */
export const defaultMach = (intent: Intent) => intent.kind === 'propeller' ? 0.1 : intent.regime === 'supersonic' ? 2 : 0.8;
export interface WheelElement { name: string; patches: string[]; center: Vec3; axis: Vec3; radius: number; rotating: boolean }
export interface PorousElement { name: string; center: Vec3; axis: Vec3; up: Vec3; width_m: number; height_m: number; thickness_m: number; curve: [[number, number], [number, number]]; transverse_factor?: number }
export interface OpeningElement { patch: string; kind: 'inflow_velocity' | 'inflow_flow_rate' | 'total_pressure' | 'outflow_flow_rate' | 'outflow_pressure'; value: number }
export interface ZoneElement { name: string; kind?: 'propeller' | 'fan' | 'rim'; origin: Vec3; axis: Vec3; rpm: number; radius: number; length: number; blade_radius: number; patches: string[] }
export interface DiskElement { name: string; center: Vec3; axis: Vec3; diameter_m: number; thrust_n: number; thickness_m?: number | null }
export interface DesignBoxDraft { name: string; center: Vec3; dimensions: Vec3; max_displacement_m: number }
export interface DesignDraft { enabled: boolean; objective: 'drag' | 'lift'; iterations: number; cycles: number }
export interface ElementsDraft { wheels?: WheelElement[]; porous?: PorousElement[]; openings?: OpeningElement[]; rotating_zones?: ZoneElement[]; design_boxes?: DesignBoxDraft[]; actuator_disks?: DiskElement[] }
export interface Overrides {
  fluid_point?: Vec3; reference_area?: number; reference_length?: number;
  iterations?: number; processes?: number; timeout_minutes?: number; auto_retry?: number;
  mesh?: { base_cells?: number; surface_level?: number; feature_level?: number; layers?: number; max_cells?: number; body_level?: number };
  elements?: ElementsDraft; front_axle?: Vec3 | null; rear_axle?: Vec3 | null; design?: DesignDraft;
  time?: TimeDraft;
  /** Mesh a model with openings instead of refusing it (spec.mesh.open_surfaces, objects only). */
  open_surfaces?: 'as_is' | 'flow_through';
  /** Experimental: stop the solve once the forces have converged (spec.convergence.enabled). */
  early_stop?: boolean;
}
/** Transient settings (spec.time). Durations are in domain flow-throughs unless duration_s is set. */
export interface TimeDraft { mode: 'steady' | 'transient'; flow_throughs?: number; frames?: number; average_after_fraction?: number; max_courant?: number; sliding_mesh?: boolean }
export interface Attestation { key: string; dims: boolean; refs: boolean }
export interface SetupWorkspace { version: 2; geometry_id: string; intent?: Intent; overrides?: Overrides; attestation?: Attestation; ack?: string; simulations?: string[];
  /** A duplicated simulation: what the draft was built from, and the settings that differ. */
  origin?: { simulation_id: string; name: string; basis: 'spec' | 'draft' | 'model'; differs: string[] };
}

export function patchCentroids(scene: SceneData | undefined): Record<string, Vec3> {
  if (!scene) return {};
  const sums = new Map<number, [number, number, number, number]>();
  scene.groups.forEach((group, cell) => {
    let entry = sums.get(group);
    if (!entry) sums.set(group, entry = [0, 0, 0, 0]);
    for (let k = 0; k < 3; k++) {
      const p = scene.triangles[3 * cell + k] * 3;
      for (let axis = 0; axis < 3; axis++) entry[axis] += scene.points[p + axis] + scene.center[axis];
      entry[3] += 1;
    }
  });
  return Object.fromEntries(scene.patches.map((p) => {
    const s = sums.get(p.group) || [0, 0, 0, 1];
    return [p.name, [s[0] / s[3], s[1] / s[3], s[2] / s[3]] as Vec3];
  }));
}

export function defaultIntent(geometry: Geometry, scene?: SceneData): Intent {
  const names = geometry.patches.map((p) => p.name);
  const center = geometry.bounds[0].map((v, i) => (v + geometry.bounds[1][i]) / 2) as Vec3;
  const pipe = geometry.sample === 'pipe';
  let inlet = '', outlet = '';
  if (pipe || names.length <= 4) {
    const centroids = patchCentroids(scene);
    const axis = geometry.dimensions.indexOf(Math.max(...geometry.dimensions));
    const sorted = names.filter((n) => centroids[n]).sort((a, b) => centroids[a][axis] - centroids[b][axis]);
    if (sorted.length >= 3) { inlet = sorted[0]; outlet = sorted[sorted.length - 1]; }
  }
  const base: Intent = {
    kind: pipe ? 'pipe' : 'aerodynamics', fluid: 'air', turbulence: 'kOmegaSST', speed: pipe ? 1 : 20,
    direction: [-1, 0, 0], lift_axis: [0, 0, 1], inlet, outlet, driving: 'speed', flow_rate: 0.001,
    inlet_pressure_pa: 100, outlet_pressure_pa: 0, patches: names, origin: center, axis: [1, 0, 0], rpm: 2000, tier: 'basic',
  };
  // A demo model starts from its own ready setup (still fully editable).
  return { ...base, ...((geometry.sample_setup?.intent || {}) as Partial<Intent>) };
}

export function presetRequest(geometryId: string, intent: Intent) {
  return { geometry_id: geometryId, kind: intent.kind, turbulence: intent.turbulence, speed: intent.speed,
    direction: intent.direction, lift_axis: intent.lift_axis, inlet: intent.inlet, outlet: intent.outlet, driving: intent.driving,
    flow_rate: intent.flow_rate, inlet_pressure_pa: intent.inlet_pressure_pa, outlet_pressure_pa: intent.outlet_pressure_pa,
    patches: intent.patches, origin: intent.origin, axis: intent.axis, rpm: intent.rpm, tier: intent.tier === 'custom' ? 'custom' : intent.tier,
    // A free surface belongs to an object in a flow; its preset starts from air.
    fluid: intent.fluid === 'multiphase' ? (intent.kind === 'aerodynamics' ? 'air' : 'water') : intent.fluid,
    ground: intent.kind === 'aerodynamics' ? intent.ground || 'none' : 'none', ride_height_m: intent.ride_height_m || 0,
    ...(compressible(intent) ? { regime: intent.regime, mach: intent.mach ?? defaultMach(intent),
      ...(intent.atmosphere === 'custom' ? { pressure_pa: intent.pressure_pa ?? 101325, temperature_k: intent.temperature_k ?? 288.15 }
        : { altitude_m: intent.altitude_m ?? 0 }) } : {}) };
}

/** The elements that apply to a case. The draft keeps the others, so switching the case type and
 *  back loses nothing, but they are not sent: the backend refuses them (wheels need a ground). */
export function elementsFor(kind: UseCase | undefined, ground: string | undefined, e: ElementsDraft) {
  const object = kind === 'aerodynamics';
  return { wheels: (object && ground && ground !== 'none' && e.wheels) || [], porous: (kind !== 'pipe' && e.porous) || [], openings: (kind !== 'propeller' && e.openings) || [],
    rotating_zones: (kind === 'propeller' && e.rotating_zones) || [], design_boxes: (object && e.design_boxes) || [], actuator_disks: (object && e.actuator_disks) || [] };
}

/** What was confirmed stops being confirmed when the user changes it. */
export function attestationAfter(attestation: Attestation | undefined, change: Partial<Overrides>): Attestation | undefined {
  if (!attestation) return attestation;
  return { ...attestation, dims: attestation.dims && !('fluid_point' in change), refs: attestation.refs && !('reference_area' in change || 'reference_length' in change) };
}

export function applyOverrides(base: Spec, overrides: Overrides, attestation: Attestation | undefined, previewKey: string, projectId: string, name: string, tier: Tier, intent?: Intent, processes?: number, earlyStopDefault?: boolean): Spec {
  const spec: any = JSON.parse(JSON.stringify(base));
  spec.project_id = projectId;
  spec.name = name || spec.name;
  if (overrides.fluid_point) spec.domain.fluid_point = overrides.fluid_point;
  if (overrides.reference_area) spec.references.area = overrides.reference_area;
  if (overrides.reference_length) spec.references.length = overrides.reference_length;
  if (overrides.iterations) spec.solver.iterations = overrides.iterations;
  // An explicit choice wins; otherwise use the cores the compute worker reports (hardware.py).
  if (overrides.processes) spec.solver.processes = overrides.processes;
  else if (processes) spec.solver.processes = processes;
  if (overrides.timeout_minutes) spec.solver.timeout_minutes = overrides.timeout_minutes;
  const kind: UseCase | undefined = spec.use_case?.kind;
  // The sliding mesh is the rotor's: a setting left over from another case type is not sent.
  if (overrides.time?.mode === 'transient') spec.time = { ...(spec.time || {}), ...overrides.time, sliding_mesh: kind === 'propeller' && overrides.time.sliding_mesh !== false };
  if (intent?.fluid === 'multiphase' && kind === 'aerodynamics') spec.free_surface = { ...(spec.free_surface || {}), waterline_z: intent.waterline_z ?? 0 };
  else delete spec.free_surface;
  if (overrides.auto_retry !== undefined) spec.solver.auto_retry = overrides.auto_retry;
  // Early stopping: the user's choice, else on by default once the capability is core.
  // The time-marching supersonic solver marches a fixed number of flow-throughs: no early stop.
  const earlyStop = spec.compressible?.regime === 'supersonic' ? false : overrides.early_stop ?? earlyStopDefault;
  if (earlyStop !== undefined) spec.convergence = { ...(spec.convergence || {}), enabled: earlyStop };
  if (overrides.open_surfaces && kind === 'aerodynamics') spec.mesh.open_surfaces = overrides.open_surfaces;
  if (tier === 'custom' && overrides.mesh) Object.assign(spec.mesh, overrides.mesh, { tier: 'custom' });
  const e = elementsFor(kind, spec.environment?.ground, overrides.elements || {});
  spec.elements = { ...spec.elements, ...e };
  if (overrides.design?.enabled && kind === 'aerodynamics') spec.design = { ...(spec.design || {}), enabled: true, objective: overrides.design.objective, iterations: overrides.design.iterations, cycles: overrides.design.cycles };
  if (e.openings.length && spec.use_case) {
    const open = new Set(e.openings.map((o) => o.patch));
    spec.use_case.force_patches = spec.use_case.force_patches.filter((p: string) => !open.has(p));
  }
  if (overrides.front_axle && kind === 'aerodynamics') spec.references.front_axle = overrides.front_axle;
  if (overrides.rear_axle && kind === 'aerodynamics') spec.references.rear_axle = overrides.rear_axle;
  const valid = attestation?.key === previewKey;
  if (spec.use_case) {
    spec.use_case.confirmed = valid && !!attestation?.dims;
    spec.use_case.references_confirmed = valid && !!attestation?.refs;
  }
  return spec as Spec;
}

/** The setup's identity without the user's confirmations. */
export function setupKey(spec: Spec | null): string {
  if (!spec?.use_case) return configurationKey(spec);
  return configurationKey({ ...spec, use_case: { ...spec.use_case, confirmed: undefined, references_confirmed: undefined } });
}

const NO_OVERRIDES: Overrides = {};
const message = (error: unknown) => (error ? error instanceof Error ? error.message : String(error) : null);

export function useSetup(projectId: string) {
  const client = useQueryClient();
  const project = useProject(projectId);
  const [workspace, setWorkspace] = useState<SetupWorkspace | null>(null);
  const [name, setName] = useState('');
  const loaded = useRef(false);
  /** The newest workspace, for work that finishes after later edits (preparation, detection). */
  const latest = useRef(workspace);
  latest.current = workspace;

  useEffect(() => {
    if (!project.data || loaded.current) return;
    loaded.current = true;
    const w = project.data.workspace as SetupWorkspace | undefined;
    setName(project.data.name);
    if (w?.geometry_id) setWorkspace({ ...w, version: 2 });
    else if ((w as any)?.spec?.geometry_id) setWorkspace({ version: 2, geometry_id: (w as any).spec.geometry_id });
  }, [project.data]);

  const geometry = useGeometry(workspace?.geometry_id);
  const scene = useScene(workspace?.geometry_id);

  // Initialise the intent once geometry and its scene are known.
  useEffect(() => {
    if (!workspace || workspace.intent || !geometry.data || !scene.data) return;
    setWorkspace((w) => (w ? { ...w, intent: defaultIntent(geometry.data!, scene.data),
      overrides: w.overrides || ((geometry.data!.sample_setup?.overrides || {}) as Overrides) } : w));
  }, [workspace, geometry.data, scene.data]);

  // Autosave the draft (debounced, one request at a time). Leaving the page puts the newest
  // draft in the cache, so reopening never starts from an older one.
  const [saveState, setSaveState] = useState<SaveState>({ status: 'saved' });
  const saver = useRef<Autosaver<{ name: string; workspace: SetupWorkspace }> | null>(null);
  const newest = useRef<{ name: string; workspace: SetupWorkspace } | null>(null);
  useEffect(() => {
    const autosaver = new Autosaver<{ name: string; workspace: SetupWorkspace }>(
      (body) => put(`/projects/${projectId}`, body).then(() => client.invalidateQueries({ queryKey: qk.projects })), setSaveState, { canRetry: isTransient });
    saver.current = autosaver;
    const leaving = (event: BeforeUnloadEvent) => { if (autosaver.unsaved) { autosaver.flush(); event.preventDefault(); } };
    window.addEventListener('beforeunload', leaving);
    return () => {
      window.removeEventListener('beforeunload', leaving);
      if (newest.current) client.setQueryData<Project>(qk.project(projectId), (old) => (old ? { ...old, ...newest.current } as Project : old));
      autosaver.dispose();
      saver.current = null;
    };
  }, [projectId, client]);
  useEffect(() => {
    if (!workspace || !loaded.current) return;
    newest.current = { name: name || 'New simulation', workspace };
    saver.current?.set(newest.current);
  }, [workspace, name, projectId, client]);

  const intent = workspace?.intent;
  const overrides = workspace?.overrides || NO_OVERRIDES;
  const request = useMemo(() => (workspace && intent ? presetRequest(workspace.geometry_id, intent) : null), [workspace?.geometry_id, intent]);
  const previewKey = request ? JSON.stringify(request) : '';
  const [debouncedKey, setDebouncedKey] = useState(previewKey);
  useEffect(() => { const t = setTimeout(() => setDebouncedKey(previewKey), 350); return () => clearTimeout(t); }, [previewKey]);
  const preview = useQuery({
    queryKey: ['preview', debouncedKey], enabled: !!request && debouncedKey === previewKey,
    queryFn: () => post<{ spec: Spec; report: any; review: string[] }>('/presets/preview', request), retry: false,
    placeholderData: (previous) => previous, staleTime: Infinity,
  });
  const previewCurrent = debouncedKey === previewKey && preview.data !== undefined && !preview.isPlaceholderData;
  const previewError = debouncedKey === previewKey ? message(preview.error) : null;
  /** The server could not be asked, as opposed to a setup that still needs input. */
  const previewUnavailable = !!previewError && !(preview.error instanceof ApiError && preview.error.status < 500);

  const health = useHealth();
  const recommendedProcesses = health.data?.worker.lanes?.compute?.capabilities?.hardware?.recommended_processes;
  const capabilities = useCapabilities();
  const earlyStopMaturity = capabilities.data?.physics?.early_stop?.maturity;
  const earlyStopDefault = earlyStopMaturity === 'core' ? true : undefined;
  const spec = useMemo(() => (preview.data?.spec && intent
    ? applyOverrides(preview.data.spec, overrides, workspace?.attestation, previewKey, projectId, name, intent.tier, intent, recommendedProcesses, earlyStopDefault)
    : null), [preview.data, overrides, workspace?.attestation, previewKey, projectId, name, intent?.tier, recommendedProcesses, earlyStopDefault]);
  const specKey = configurationKey(spec);
  const validation = useValidation(spec, specKey);
  const estimate = useEstimate(spec, specKey);
  const report: ValidationReport | undefined = validation.data;
  const validationError = validation.failed ? message(validation.error) : null;
  /** Preview and checks both describe exactly the inputs on screen. Launching needs this. */
  const settled = previewCurrent && validation.current && !!spec && !!report;
  const updating = !!request && !previewError && !validationError && !settled;
  // Ticking a confirmation re-runs the checks but changes nothing that is being confirmed, so the
  // other confirmations stay available meanwhile.
  const contentKey = useMemo(() => setupKey(spec), [spec]);
  const checkedKey = useRef('');
  if (settled) checkedKey.current = contentKey;
  const confirmable = previewCurrent && !!spec && checkedKey.current === contentKey;
  const attested = workspace?.attestation?.key === previewKey ? workspace.attestation : { key: previewKey, dims: false, refs: false };
  const reviewNeeded = !!report?.findings.some((f) => f.status === 'review');
  const acknowledged = !reviewNeeded || (!!report?.configuration_id && workspace?.ack === report.configuration_id);

  /** Click-to-place in the 3D view: the next click on the model sets this element's position or surface. */
  const [placing, place] = useState<'rotor_origin' | 'inlet' | 'outlet' | null>(null);
  /** The element with drag handles in the 3D view. Only one of the two uses the pointer at a time. */
  const [gizmo, showGizmo] = useState<GizmoId | null>(null);
  function setPlacing(next: typeof placing) { place(next); if (next) showGizmo(null); }
  function setGizmo(next: GizmoId | null) { showGizmo(next); if (next) place(null); }
  function update(change: Partial<SetupWorkspace>) { setWorkspace((w) => (w ? { ...w, ...change } : w)); }
  // setIntent and setElements accept a function of the current value, for changes that arrive after an await.
  function setIntent(change: Partial<Intent> | ((current: Intent) => Partial<Intent>)) {
    setWorkspace((w) => (w && w.intent ? { ...w, intent: { ...w.intent, ...(typeof change === 'function' ? change(w.intent) : change) } } : w));
  }
  function setOverrides(change: Partial<Overrides>) { setWorkspace((w) => (w ? { ...w, overrides: { ...(w.overrides || {}), ...change }, attestation: attestationAfter(w.attestation, change) } : w)); }
  function setElements(change: Partial<ElementsDraft> | ((current: ElementsDraft) => Partial<ElementsDraft>)) {
    setWorkspace((w) => {
      if (!w) return w;
      const current = w.overrides?.elements || {};
      return { ...w, overrides: { ...(w.overrides || {}), elements: { ...current, ...(typeof change === 'function' ? change(current) : change) } } };
    });
  }
  function attest(change: Partial<Attestation>) { setWorkspace((w) => (w ? { ...w, attestation: { ...attested, ...change, key: previewKey } } : w)); }
  function acknowledge(on: boolean) { update({ ack: on && report?.configuration_id ? report.configuration_id : '' }); }

  /** Switch to another geometry revision (prepared, transformed): the setup follows the model, and
   *  what cannot follow is cleared and reported in `revision`. */
  const [revision, setRevision] = useState<Pick<RevisionResult, 'cleared' | 'moved' | 'widened'> | null>(null);
  function switchRevision(next: Geometry) {
    const w = latest.current;
    if (!w) return;
    const { workspace: revised, ...result } = reviseWorkspace(w, client.getQueryData<Geometry>(qk.geometry(w.geometry_id)), next);
    client.setQueryData(qk.geometry(next.id), next);
    setWorkspace(revised);
    setRevision(result.cleared.length || result.moved || result.widened ? result : null);
    client.invalidateQueries({ queryKey: qk.geometries });
  }

  /** The checked setup, or an error while the checks describe earlier inputs. */
  function checked() {
    if (!settled) throw new Error(validationError || previewError || 'The setup is still being checked');
    return { spec: spec!, report: report! };
  }

  async function launch(): Promise<{ id: string }> {
    const { spec, report } = checked();
    const body = { spec, name: name || spec.name, project_id: projectId, acknowledged: report.configuration_id };
    const simulation = await post<{ id: string }>('/simulations', body);
    setWorkspace((w) => (w ? { ...w, simulations: [...(w.simulations || []), simulation.id] } : w));
    client.invalidateQueries({ queryKey: ['simulations'] });
    return simulation;
  }

  /** Several simulations from this setup: a sweep (one parameter) or a grid. Members that would
   *  mesh identically (speed, RPM) share one mesh. */
  async function launchBatch(name: string, parameters: { path: string; values: (number | string)[] }[]): Promise<{ id: string }> {
    const { spec } = checked();
    const body = { name, base: spec, kind: parameters.length === 1 ? 'sweep' : 'grid', parameters, tags: [],
      auto_review: true, acknowledge_review: reviewNeeded && acknowledged };
    const batch = await post<{ id: string }>(`/batches?project_id=${encodeURIComponent(projectId)}`, body);
    client.invalidateQueries({ queryKey: ['simulations'] });
    client.invalidateQueries({ queryKey: ['batches'] });
    return batch;
  }

  /** A mesh-independence study: the base mesh refined level by level until the load settles. */
  async function launchMeshStudy(name: string, settings: { ratio: number; max_levels: number; tolerance: number }): Promise<{ id: string }> {
    const { spec } = checked();
    const body = { name, base: spec, kind: 'mesh_study', mesh_study: settings, tags: [], auto_review: true, acknowledge_review: reviewNeeded && acknowledged };
    const batch = await post<{ id: string }>(`/batches?project_id=${encodeURIComponent(projectId)}`, body);
    client.invalidateQueries({ queryKey: ['simulations'] });
    client.invalidateQueries({ queryKey: ['batches'] });
    return batch;
  }

  /** Forward-flight trim: iterate the attitude and disk thrusts until they hold the weight. */
  async function launchTrim(name: string, settings: { weight_n: number; cg: Vec3; max_iterations: number }): Promise<{ id: string }> {
    const { spec } = checked();
    const body = { name, base: spec, kind: 'trim', trim: settings, tags: [], auto_review: true, acknowledge_review: reviewNeeded && acknowledged };
    const batch = await post<{ id: string }>(`/batches?project_id=${encodeURIComponent(projectId)}`, body);
    client.invalidateQueries({ queryKey: ['simulations'] });
    client.invalidateQueries({ queryKey: ['batches'] });
    return batch;
  }

  async function caseOnly() {
    const { spec } = checked();
    return post(`/runs?kind=case`, spec);
  }

  return { projectId, placing, setPlacing, gizmo, setGizmo, earlyStopMaturity, project, workspace, name, setName, geometry, scene, intent, overrides, preview, previewError, previewUnavailable, previewCurrent, previewKey, spec, specKey,
    saveState, saveNow: () => saver.current?.flush(), settled, updating, confirmable, validationError, revision, dismissRevision: () => setRevision(null),
    currentGeometryId: () => latest.current?.geometry_id, setElements,
    validation, report, estimate, attested, reviewNeeded, acknowledged, update, setIntent, setOverrides, attest, acknowledge, switchRevision, launch, launchBatch, launchMeshStudy, launchTrim, caseOnly };
}
export type SetupState = ReturnType<typeof useSetup>;
