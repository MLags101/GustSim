import { useMemo, useState } from 'react';
import { Crosshair } from 'lucide-react';
import { Link, useLocation } from 'wouter';
import { useGeometry, useProject, useScene } from '../../api/queries';
import type { CameraPreset, Run, Simulation, Vec3 } from '../../api/types';
import { formatQuantity } from '../../lib/units';
import { usePreferences } from '../../state/preferences';
import { cx } from '../../ui';
import { groupIndex, groupsFor, withoutPatches } from '../setup/parts';
import { usePreparations } from '../setup/preparation';
import { missingParts, type MissingPart } from './missingParts';
import { groupBounds, type Outline } from '../../viewer/sceneGeometry';
import { useViewerTheme } from '../../viewer/theme';
import { ViewerFrame } from '../../viewer/ViewerFrame';

/** Where the leak check found flow inside a part (mesh_summary.leak_check). */
export interface Leak { component: string; points: number; in_fluid: number; example: Vec3 }
export interface LeakCheck { status: 'pass' | 'review' | 'fail'; detail: string; components: Leak[]; checked: number }
export const leakCheck = (run: Run | undefined): LeakCheck | null => run?.result?.mesh_summary?.leak_check || null;

const SECTIONS: { file: string; label: string; look: Vec3; up: Vec3 }[] = [
  { file: 'mesh-preview.vtp', label: 'Section Y', look: [0, -1, 0], up: [0, 0, 1] },
  { file: 'mesh-section-x.vtp', label: 'Section X', look: [-1, 0, 0], up: [0, 0, 1] },
  { file: 'mesh-section-z.vtp', label: 'Section Z', look: [0, 0, 1], up: [0, 1, 0] },
  { file: 'mesh-exterior.vtp', label: 'Outer surface', look: [-0.62, -0.62, 0.48], up: [0, 0, 1] },
];

/** A cross at every leak, `size` metres wide. */
export function leakMarkers(leaks: Leak[], size: number, color: [number, number, number]): Outline | null {
  if (!leaks.length) return null;
  const center = leaks[0].example, points: number[] = [], lines: number[] = [];
  for (const { example } of leaks) for (let axis = 0; axis < 3; axis++) {
    lines.push(2, points.length / 3, points.length / 3 + 1);
    for (const side of [-1, 1]) points.push(...example.map((v, i) => v - center[i] + (i === axis ? side * size / 2 : 0)));
  }
  return { center, points: new Float32Array(points), lines: new Uint32Array(lines), color, width: 4 };
}

/** The mesh in section, with the places where flow got inside a part. */
export function MeshPreview({ simulation, mesh }: { simulation: Simulation; mesh: Run }) {
  const leaks = leakCheck(mesh)?.components || [];
  const summary = mesh.result?.mesh_summary, someMissing = !!summary?.covered_surfaces?.length || Object.keys(summary?.lost_surfaces || {}).length > 0;
  const geometry = useGeometry(leaks.length || someMissing ? simulation.geometry.id : null).data;
  const missing = useMemo(() => (geometry && someMissing ? missingParts(geometry, summary) : null), [geometry, summary]);
  const [picked, setPicked] = useState<string[] | null>(null);
  const scene = useScene(picked ? simulation.geometry.id : null).data, theme = useViewerTheme();
  // Only the picked surfaces are drawn; the mesh around them is see-through, because the ones that
  // are not in the mesh lie inside it.
  const surfaces = useMemo(() => {
    if (!scene || !geometry || !picked) return null;
    const wanted = groupsFor(groupIndex(geometry), picked), keep = new Set(wanted);
    return { scene, highlightGroups: wanted, hiddenGroups: scene.patches.map((p) => p.group).filter((g) => !keep.has(g)), colors: { neutral: theme.neutral, selected: theme.highlight, highlight: theme.highlight } };
  }, [scene, geometry, picked, theme]);
  const units = usePreferences((s) => s.units);
  const [section, setSection] = useState(SECTIONS[0]);
  const [shown, setShown] = useState<{ index: number; camera: CameraPreset; nonce: number } | null>(null);
  const size = geometry ? Math.max(...geometry.dimensions) : 0;
  const outlines = useMemo(() => {
    const markers = size ? leakMarkers(leaks, 0.05 * size, [0.86, 0.15, 0.15]) : null;
    return markers && [markers];
  }, [mesh, size]);
  const close = useMemo(() => {
    const box = surfaces && groupBounds(surfaces.scene, surfaces.highlightGroups);
    if (!box) return null;
    const focal_point = box[0].map((v, i) => (v + box[1][i]) / 2) as Vec3, away = Math.max(2.5 * Math.hypot(...box[0].map((v, i) => box[1][i] - v)), 0.35 * size);
    return { nonce: Date.now(), camera: { focal_point, view_up: [0, 0, 1] as Vec3, position: focal_point.map((v, i) => v + [-0.62, -0.62, 0.48][i] * away) as Vec3 } };
  }, [surfaces, size]);
  function show(index: number, view = section) {
    setPicked(null);
    const at = leaks[index].example;
    setShown({ index, nonce: Date.now(), camera: { focal_point: at, view_up: view.up, position: at.map((v, i) => v + view.look[i] * 1.2 * size) as Vec3 } });
  }
  return <div className="space-y-2">
    {/* With markers the section is see-through, because a leak rarely lies exactly in its plane. */}
    <ViewerFrame className="h-80 rounded-xl border border-line" bounds={null} outlines={outlines} cameraOverride={close ? { ...close, exact: true } : shown && { camera: shown.camera, exact: true, nonce: shown.nonce }} geometry={surfaces} loading={!!picked && !surfaces}
      layers={[{ id: 'mesh', url: `/api/runs/${mesh.id}/files/${section.file}`, edges: true, color: [0.8, 0.85, 0.9], opacity: surfaces ? 0.25 : outlines ? 0.45 : 1 }]} />
    <div className="flex flex-wrap gap-1">{SECTIONS.map((s) =>
      <button key={s.file} className={cx('btn-ghost btn-sm', section === s && 'bg-surface-3')} aria-pressed={section === s} onClick={() => { setSection(s); if (shown) show(shown.index, s); }}>{s.label}</button>)}</div>
    {leaks.length > 0 && <section aria-label="Flow inside parts"><h4 className="text-sm font-semibold">Flow found inside</h4>
      <ul className="mt-1 max-h-48 space-y-0.5 overflow-y-auto scrollbar-thin">{leaks.map((leak, i) => <li key={leak.component}><button disabled={!size} aria-pressed={!picked && shown?.index === i} onClick={() => show(i)}
        className={cx('flex w-full items-center gap-2 rounded-lg px-1.5 py-1 text-left text-sm', !picked && shown?.index === i ? 'bg-accent-soft' : 'hover:bg-surface-3')}>
        <span className="min-w-0 flex-1 truncate" title={leak.component}>{leak.component}</span>
        <span className="shrink-0 text-xs tabular-nums text-muted">at {leak.example.map((v) => formatQuantity('length', v, units.length, 3)).join(', ')}</span>
        <Crosshair size={13} className="shrink-0 text-muted" aria-hidden /></button></li>)}</ul></section>}
    {missing && <MissingParts simulation={simulation} missing={missing} picked={picked} onPick={setPicked} />}
  </div>;
}

/** Parts that the mesh misses: show each in the 3D view, and what to do about it. */
function MissingParts({ simulation, missing: { lost, covered }, picked, onPick }: { simulation: Simulation; missing: { lost: MissingPart[]; covered: MissingPart[] }; picked: string[] | null; onPick: (patches: string[] | null) => void }) {
  const [, navigate] = useLocation();
  const project = useProject(simulation.project_id || undefined).data, geometry = useGeometry(simulation.geometry.id).data;
  const draft: any = project?.workspace, same = !!draft && (draft.geometry_id || draft.spec?.geometry_id) === simulation.geometry.id;
  // Leaving out some faces of a part would open it, so only parts that are covered completely qualify.
  const removable = covered.filter((p) => p.whole).flatMap((p) => p.patches);
  function leaveOut() {
    const key = `${simulation.project_id}:${geometry!.id}`, keep_patches = withoutPatches(geometry!.patches.map((p) => p.name), removable);
    void usePreparations.getState().start(key, geometry!.id, { keep_patches }, { title: 'Leaving parts out', adopt: true });
    navigate(`/setup/${simulation.project_id}`);
  }
  const chosen = (patches: string[]) => picked?.join() === patches.join();
  const list = (title: string, text: string, parts: MissingPart[], detail: (p: MissingPart) => string, action: React.ReactNode) => parts.length > 0 && <section aria-label={title} className="rounded-xl border border-line p-3">
    <div className="flex flex-wrap items-center justify-between gap-2"><h4 className="text-sm font-semibold">{title}</h4>
      {parts.length > 1 && <button className="btn-ghost btn-sm" aria-pressed={chosen(parts.flatMap((p) => p.patches))} onClick={() => { const every = parts.flatMap((p) => p.patches); onPick(chosen(every) ? null : every); }}>Show all in 3D</button>}</div>
    <p className="hint">{text}</p>
    <ul className="mt-1 max-h-48 space-y-0.5 overflow-y-auto scrollbar-thin">{parts.map((p) => <li key={p.patches[0]}><button aria-pressed={chosen(p.patches)} onClick={() => onPick(chosen(p.patches) ? null : p.patches)}
      className={cx('flex w-full items-center gap-2 rounded-lg px-1.5 py-1 text-left text-sm', chosen(p.patches) ? 'bg-accent-soft' : 'hover:bg-surface-3')}>
      <span className="min-w-0 flex-1 truncate" title={p.name}>{p.name}</span><span className="shrink-0 text-xs tabular-nums text-muted">{detail(p)}</span><Crosshair size={13} className="shrink-0 text-muted" aria-hidden /></button></li>)}</ul>
    {action && <div className="mt-2">{action}</div>}
  </section>;
  const setup = simulation.project_id && project;
  return <>
    {list('Partly missing from the mesh', 'Thinner than the surface cells, so their loads are not reliable.', lost, (p) => `up to ${Math.round(p.share * 100)} % missing`,
      setup && <Link href={`/setup/${simulation.project_id}/mesh-resolution`} className="btn-secondary btn-sm">Choose a finer accuracy</Link>)}
    {list('Not reached by the flow', 'Inside other parts, or in gaps narrower than the cells. They carry no load.', covered, (p) => (p.whole ? 'the whole part' : `${p.patches.length} of its surfaces`),
      setup && removable.length > 0 && removable.length < (geometry?.patches.length || 0) && (same && geometry ? <><button className="btn-secondary btn-sm" onClick={leaveOut}>Leave these parts out</button><p className="hint mt-1">Makes a new model revision without the parts that are covered completely, and opens the setup with it. This simulation keeps its model.</p></>
        : <p className="hint">The setup now uses another revision of this model; leave the parts out there.</p>))}
  </>;
}
