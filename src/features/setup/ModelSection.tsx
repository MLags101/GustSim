import { useMemo, useState } from 'react';
import { Check, CircleAlert, Crosshair, Wand2 } from 'lucide-react';
import type { Geometry } from '../../api/types';
import { usePreferences } from '../../state/preferences';
import { formatFine, formatQuantity, formatSize } from '../../lib/units';
import { Badge, Notice, NumberField, ProgressBar, Segmented, cx, toast } from '../../ui';
import { ComponentList } from './ComponentList';
import { describeRevision } from './fixReport';
import { cappable, openingOwners, openingsOf } from './openings';
import { isClosed, needsFix, withoutPatches } from './parts';
import { usePreparation, type Preparation } from './preparation';
import { Step } from './Step';
import type { SetupState } from './useSetup';

/** What the 3D view shows for the Model step. It lives in the page, next to the viewer. */
export interface ModelView {
  hidden: string[]; setHidden: (patches: string[]) => void;
  /** Surfaces picked to be left out of the simulation; null while not choosing. */
  leaving: string[] | null; setLeaving: (patches: string[] | null) => void;
  /** The prepared revision on offer, and whether the 3D view shows it instead of the current model. */
  showResult: boolean; setShowResult: (on: boolean) => void;
  opening: number | null; showOpening: (index: number | null) => void;
}

const useLength = () => usePreferences((s) => s.units.length);
const FIDELITY: Record<string, string> = { wrapped: 'Wrapped approximation', simplified: 'Simplified surface', morphed: 'Morphed shape' };

function GeometryHealth({ geometry }: { geometry: Geometry }) {
  const unit = useLength();
  const d = geometry.diagnostics, openings = openingsOf(geometry), closed = isClosed(geometry), count = d.opening_count ?? openings.length;
  const items: [boolean | 'review', string][] = [
    [closed, closed ? 'Closed surface' : openings.length ? `${count.toLocaleString()} opening${count === 1 ? '' : 's'}, the widest ${formatFine(openings[0].width_m, unit)}` : 'The surface has openings'],
    [d.winding_consistent, d.winding_consistent ? 'Consistent normals' : 'Surface directions contradict each other'],
    [!d.degenerate_faces, d.degenerate_faces ? `${d.degenerate_faces} degenerate triangles` : 'No degenerate triangles'],
    [d.nonmanifold_edges ? 'review' : true, d.nonmanifold_edges ? `${d.nonmanifold_edges.toLocaleString()} edges where parts meet (can be meshed)` : 'Manifold surface'],
  ];
  return <ul className="grid gap-1.5 sm:grid-cols-2">{items.map(([ok, text]) => <li key={text} className="flex items-start gap-2 text-sm">
    {ok === true ? <Check size={15} className="mt-0.5 shrink-0 text-success" /> : <CircleAlert size={15} className={cx('mt-0.5 shrink-0', ok === 'review' ? 'text-warning' : 'text-danger')} />}
    <span className="text-ink-2">{text}</span></li>)}</ul>;
}

/** What the import and earlier preparation did to the surface. */
function SurfaceNotes({ geometry }: { geometry: Geometry }) {
  const warnings = geometry.import_report?.warnings || [];
  const details = [geometry.wrap?.detail, geometry.simplified?.detail].filter((d): d is string => !!d && !warnings.includes(d));
  if (!warnings.length && !details.length) return null;
  const shown = [...warnings, ...details];
  return <Notice tone="warn" title={warnings.length ? 'Notes from the import' : FIDELITY[geometry.geometry_fidelity || ''] || 'About this surface'}>
    <ul className="list-disc space-y-1 break-words pl-4">{shown.slice(0, 4).map((text) => <li key={text}>{text}</li>)}</ul>
    {shown.length > 4 && <details className="mt-1"><summary className="cursor-pointer font-semibold">{shown.length - 4} more</summary><ul className="mt-1 list-disc space-y-1 break-words pl-4">{shown.slice(4).map((text) => <li key={text}>{text}</li>)}</ul></details>}
  </Notice>;
}

function PreparationProgress({ preparation, onCancel }: { preparation: Preparation; onCancel: () => void }) {
  const { progress, label, unreachable, cancelling, stage, jobId } = preparation;
  const now = cancelling ? 'Cancelling…' : unreachable ? 'The API is not answering; the work continues and this updates when it returns.'
    : label ? `${label}${progress === null ? '…' : ` · ${Math.round(progress)} %`}` : 'Starting…';
  return <div className="rounded-xl border border-line bg-surface-2 p-3" role="status">
    <div className="mb-2 flex items-center justify-between gap-2"><span className="text-sm font-semibold">{preparation.title}</span>
      <button className="btn-ghost btn-sm" disabled={cancelling || (stage === 'running' && !jobId)} onClick={onCancel}>Cancel</button></div>
    <ProgressBar value={progress} label={now} />
  </div>;
}

/** The new revision next to the current one: numbers, what was done, and which one to see. */
function Comparison({ before, after, view, onUse, onKeep }: { before: Geometry; after: Geometry; view: ModelView; onUse: () => void; onKeep: () => void }) {
  const unit = useLength(), report = useMemo(() => describeRevision(before, after, unit), [before, after, unit]);
  return <section aria-label="Before and after" className={cx('space-y-3 rounded-xl border p-3.5', report.closed ? 'border-success/40 bg-success-soft/40' : 'border-warning/40 bg-warning-soft/40')}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="flex items-center gap-2 text-sm font-semibold">{report.closed ? <Check size={16} className="text-success" /> : <CircleAlert size={16} className="text-warning" />}{report.title}</h3>
      <Segmented size="sm" label="Shown in the 3D view" value={view.showResult ? 'after' : 'before'} onChange={(v) => view.setShowResult(v === 'after')} options={[{ value: 'before', label: 'Before' }, { value: 'after', label: 'After' }]} />
    </div>
    <table className="w-full text-sm">
      <thead><tr className="text-left text-xs text-muted"><th scope="col"><span className="sr-only">Property</span></th><th className="py-1 text-right font-medium" scope="col">Before</th><th className="py-1 text-right font-medium" scope="col">After</th></tr></thead>
      <tbody>{report.rows.map(([label, was, is]) => <tr key={label} className="border-t border-line"><th scope="row" className="py-1 text-left font-normal text-muted">{label}</th>
        <td className="py-1 pl-2 text-right tabular-nums">{was}</td><td className={cx('py-1 pl-2 text-right tabular-nums', was !== is && 'font-semibold')}>{is}</td></tr>)}</tbody>
    </table>
    {report.done.length > 0 && <ul className="space-y-1 text-sm text-ink-2">{report.done.map((text) => <li key={text} className="flex gap-2"><Check size={14} className="mt-0.5 shrink-0 text-success" /><span className="min-w-0 break-words">{text}</span></li>)}</ul>}
    {report.problems.length > 0 && <ul className="space-y-1 text-sm text-ink-2">{report.problems.map((text) => <li key={text} className="flex gap-2"><CircleAlert size={14} className="mt-0.5 shrink-0 text-warning" /><span className="min-w-0 break-words">{text}</span></li>)}</ul>}
    {after.geometry_fidelity === 'wrapped' && <p className="hint">Results and reports will say that loads were computed on a wrapped approximation.</p>}
    <div className="flex flex-wrap gap-2"><button className="btn-primary btn-sm" onClick={onUse}>Use this revision</button><button className="btn-secondary btn-sm" onClick={onKeep}>Keep the original</button></div>
  </section>;
}

const LISTED = 20;
/** Every hole in the surface, widest first: find it in the 3D view, or cap the flat ones. */
export function OpeningsList({ geometry, selected, onSelect, onCap, busy }: { geometry: Geometry; selected: number | null; onSelect: (index: number | null) => void; onCap: (loops: number[]) => void; busy: boolean }) {
  const openings = openingsOf(geometry), count = geometry.diagnostics.opening_count ?? openings.length;
  const owners = useMemo(() => openingOwners(geometry), [geometry]), unit = useLength();
  const [all, setAll] = useState(false);
  const [chosen, setChosen] = useState<number[]>([]);
  const flat = openings.flatMap((o) => (cappable(o) ? [o.loop!] : []));
  const picked = new Set(chosen);
  if (!openings.length) return null;
  return <section aria-label="Openings" className="rounded-xl border border-line p-3">
    <div className="flex flex-wrap items-center justify-between gap-2"><h3 className="text-sm font-semibold">Openings <span className="font-normal text-muted">{count.toLocaleString()}</span></h3>
      {flat.length > 1 && <button className="btn-ghost btn-sm" onClick={() => setChosen(chosen.length === flat.length ? [] : flat)}>{chosen.length === flat.length ? 'Clear selection' : `Select all ${flat.length} flat ones`}</button>}</div>
    <p className="hint mt-0.5">Widest first. Click one to see it in the 3D view. Flat openings can be capped.</p>
    <ul className="mt-2 max-h-72 space-y-0.5 overflow-y-auto pr-1 scrollbar-thin">{openings.slice(0, all ? undefined : LISTED).map((o, i) => <li key={i} className={cx('flex items-center gap-2 rounded-lg px-1.5', selected === i ? 'bg-accent-soft' : 'hover:bg-surface-3')}>
      <input type="checkbox" disabled={!cappable(o)} checked={cappable(o) && picked.has(o.loop!)} aria-label={`Cap opening ${i + 1} on ${owners[i]}`} title={cappable(o) ? 'Choose to cap' : 'Not flat, so it cannot be capped; Fix automatically can close it'}
        onChange={() => setChosen(picked.has(o.loop!) ? chosen.filter((l) => l !== o.loop) : [...chosen, o.loop!])} />
      <button className="flex min-w-0 flex-1 items-center gap-2 py-1 text-left text-sm" aria-pressed={selected === i} onClick={() => onSelect(selected === i ? null : i)}>
        <span className="min-w-0 flex-1 truncate" title={owners[i]}><span className="mr-1.5 tabular-nums text-muted">{i + 1}</span>{owners[i]}</span>
        <span className="shrink-0 text-right text-xs tabular-nums text-muted"><span className="font-semibold text-ink-2">{formatFine(o.width_m, unit)}</span> wide · {formatFine(o.size_m, unit)} across{cappable(o) ? '' : ' · not flat'}</span>
        <Crosshair size={13} className="shrink-0 text-muted" aria-hidden /></button>
    </li>)}</ul>
    {openings.length > LISTED && <button className="btn-ghost btn-sm mt-1 w-full" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${openings.length}`}</button>}
    {count > openings.length && (all || openings.length <= LISTED) && <p className="hint mt-1">The {openings.length} widest of {count.toLocaleString()} are listed.</p>}
    {flat.length > 0 && <button className="btn-secondary btn-sm mt-2" disabled={busy || !chosen.length} onClick={() => onCap(chosen)}>Cap selected openings{chosen.length ? ` (${chosen.length})` : ''}</button>}
  </section>;
}

/** The ways on for a model whose openings are too wide to mesh. */
export function OpenSurfaceChoice({ value, allowed, busy, onChange, onFix, onWrap }: { value: 'as_is' | 'flow_through' | undefined; allowed: boolean; busy: boolean; onChange: (v: 'as_is' | 'flow_through' | undefined) => void; onFix: () => void; onWrap: () => void }) {
  const row = (title: string, text: string, action: string, onClick: () => void, chosen?: boolean) => <li className={cx('flex items-center gap-3 rounded-lg border p-2.5', chosen ? 'border-accent bg-accent-soft' : 'border-line bg-surface')}>
    <div className="min-w-0 flex-1"><p className="text-sm font-semibold text-ink">{title}</p><p className="hint">{text}</p></div>
    <button className={cx(title.startsWith('Fix') ? 'btn-primary' : 'btn-secondary', 'btn-sm shrink-0')} disabled={busy} aria-pressed={chosen} aria-label={`${action}: ${title}`} onClick={onClick}>{action}</button></li>;
  const keep = (mode: 'as_is' | 'flow_through', title: string, text: string) => row(title, text, value === mode ? 'Undo' : 'Choose', () => onChange(value === mode ? undefined : mode), value === mode);
  return <Notice tone={value ? 'active' : 'warn'} title={value ? 'The model stays open' : 'How should the openings be handled?'}>
    <p>{value ? 'The mesh is checked for leaks before anything is solved.' : 'They are wider than a mesh cell, so air would flow into the model.'}</p>
    <ul className="mt-2 space-y-1.5">
      {row('Fix automatically (recommended)', 'Joins hairline gaps and rebuilds only the parts that are still open.', 'Fix', onFix)}
      {row('Wrap the whole model', 'Covers everything with one closed skin; fine detail is lost.', 'Wrap', onWrap)}
      {allowed && keep('as_is', 'Mesh the surface as it is', 'Sheets become thin walls with air on both sides; a body that fills with air stops the run.')}
      {allowed && keep('flow_through', 'Allow flow inside open parts', 'For models that are open on purpose, such as a duct or an engine bay.')}
    </ul>
    {!allowed && <p className="hint mt-2">Leaving a model open is available for an object in a flow only.</p>}
  </Notice>;
}

export function ModelSection({ s, view }: { s: SetupState; view: ModelView }) {
  const geometry = s.geometry.data!, intent = s.intent!, { leaving, setLeaving } = view;
  const units = usePreferences((u) => u.units);
  const [wrap, setWrap] = useState({ resolution: 256, gaps: 2 });
  function use(next: Geometry) { s.switchRevision(next); toast.success('A new geometry revision is in use; the original is kept.'); }
  const { preparation, busy, prepare, cancel, clear } = usePreparation(s.projectId, geometry.id, use);
  const result = preparation?.stage === 'ready' && !preparation.adopt ? preparation.result : undefined;
  const closed = isClosed(geometry), broken = needsFix(geometry);
  const fix = () => prepare({ auto: true }, { title: 'Fixing the surface' });
  const wrapAll = () => prepare({ repair: true, component_surfaces: true, wrap: true, wrap_resolution: wrap.resolution, wrap_close_gaps: wrap.gaps }, { title: 'Wrapping the model' });
  const finding = s.report?.findings.find((f) => f.code === 'closed_surface');
  const choosing = !closed && (finding?.status === 'fail' || !!s.overrides.open_surfaces);
  const selectLabel = intent.kind === 'propeller' ? 'rotate' : intent.kind === 'pipe' ? 'are walls' : 'measured for forces';
  const all = useMemo(() => geometry.patches.map((p) => p.name), [geometry]);
  return <Step n={1} id="geometry-diagnostics" title="Model" description="Check the surface and choose the parts to measure.">
    <div className="flex flex-wrap items-center gap-x-6 gap-y-1 text-sm">
      <span className="font-semibold">{geometry.filename}</span>
      <span className="text-muted">{formatSize(geometry.dimensions, units.length)}</span>
      <span className="text-muted">{geometry.triangles.toLocaleString()} triangles · {geometry.patches.length.toLocaleString()} surfaces</span>
      {FIDELITY[geometry.geometry_fidelity || ''] && <Badge tone="warn" title={geometry.wrap?.detail || geometry.simplified?.detail}>{FIDELITY[geometry.geometry_fidelity!]}</Badge>}
    </div>
    <GeometryHealth geometry={geometry} />
    <SurfaceNotes geometry={geometry} />
    {s.revision && <Notice tone={s.revision.cleared.length || s.revision.widened ? 'warn' : 'active'} title={s.revision.cleared.length ? 'Some settings did not fit the new revision' : 'The setup follows the new revision'}>
      {s.revision.moved && <p>Positions, axes and sizes in the setup were moved with the model.</p>}
      {s.revision.cleared.length > 0 && <p>Cleared: {s.revision.cleared.slice(0, 12).join(', ')}{s.revision.cleared.length > 12 ? ` and ${s.revision.cleared.length - 12} more` : ''}. Set these again where you need them.</p>}
      {s.revision.widened && <p>Surfaces were merged, so the selection now covers whole merged surfaces. Check the selected parts below.</p>}
      <button className="btn-secondary btn-sm mt-2" onClick={s.dismissRevision}>Got it</button>
    </Notice>}

    {busy && <PreparationProgress preparation={preparation!} onCancel={cancel} />}
    {preparation?.stage === 'failed' && <Notice tone="bad" title={`${preparation.title}: this did not work`}>{preparation.error}<div className="mt-2"><button className="btn-secondary btn-sm" onClick={clear}>Close</button></div></Notice>}
    {result ? <Comparison before={geometry} after={result} view={view} onUse={() => use(result)} onKeep={clear} /> : <>
      {choosing ? <OpenSurfaceChoice value={s.overrides.open_surfaces} allowed={intent.kind === 'aerodynamics'} busy={busy} onChange={(open_surfaces) => s.setOverrides({ open_surfaces })} onFix={fix} onWrap={wrapAll} />
        : <div className="flex flex-wrap items-center gap-3"><button className={broken ? 'btn-primary' : 'btn-ghost btn-sm'} disabled={busy} onClick={fix}><Wand2 size={broken ? 16 : 14} />Fix automatically</button>
          {broken && <span className="hint min-w-0 flex-1">Cleans the surface, joins hairline gaps and rebuilds only the parts that are still open. You compare the result before using it.</span>}</div>}
      {!closed && <OpeningsList key={geometry.id} geometry={geometry} selected={view.opening} onSelect={view.showOpening} busy={busy} onCap={(cap_loops) => prepare({ cap_loops }, { title: `Capping ${cap_loops.length} opening${cap_loops.length === 1 ? '' : 's'}` })} />}
      <details className="rounded-xl border border-line px-3 py-2">
        <summary className="cursor-pointer text-sm font-semibold">More tools</summary>
        <div className="mt-3 space-y-4">
          <div className="grid gap-x-3 gap-y-2 sm:grid-cols-[auto_1fr] sm:items-center">
            <button className="btn-secondary btn-sm" disabled={busy} onClick={() => prepare({ repair: true }, { title: 'Repairing the surface' })}>Repair only</button>
            <span className="hint">Removes empty and repeated triangles and corrects surface directions. Closes nothing.</span>
            <button className="btn-secondary btn-sm" disabled={busy} onClick={() => prepare({ repair: true, component_surfaces: true }, { title: 'Grouping the surfaces' })}>One surface per part</button>
            <span className="hint">Merges the CAD faces of each part, which helps when small faces disappear in the mesh.</span>
          </div>
          <div className="border-t border-line pt-3">
            <h4 className="text-sm font-semibold">Wrap the whole model</h4>
            <p className="hint mb-2 mt-1">Builds one closed skin on a uniform grid. Detail finer than a cell is lost and narrow openings close; results stay labelled as wrapped.</p>
            <div className="grid gap-3 sm:grid-cols-2">
              <NumberField label="Detail · cells across the model" value={wrap.resolution} min={32} max={1024} step={16} onChange={(v) => setWrap({ ...wrap, resolution: v })}
                hint={`About ${formatFine(Math.max(...geometry.dimensions) / Math.max(wrap.resolution, 1), units.length)} per cell`} />
              <NumberField label="Seal gaps up to · cells" value={wrap.gaps} min={0} max={64} step={1} onChange={(v) => setWrap({ ...wrap, gaps: v })} />
            </div>
            <button className="btn-secondary btn-sm mt-2" disabled={busy} onClick={wrapAll}>Preview wrapped surface</button>
          </div>
        </div>
      </details>
    </>}

    <div>
      <h3 className="label">Parts</h3>
      <ComponentList geometry={geometry} selected={intent.patches} onSelect={(patches) => s.setIntent({ patches })} hidden={view.hidden} onHide={view.setHidden} selectLabel={selectLabel}
        leaving={leaving} onLeaving={setLeaving} busy={busy}
        onLeaveOut={(patches) => { setLeaving(null); prepare({ keep_patches: withoutPatches(all, patches) }, { title: 'Leaving parts out', adopt: true }); }}
        onSplit={(part) => prepare({ split_parts: [part.id] }, { title: `Separating the faces of ${part.name}`, adopt: true })} />
    </div>
    {view.opening !== null && openingsOf(geometry)[view.opening] && <p className="sr-only" role="status">Opening {view.opening + 1} is shown in the 3D view, at {openingsOf(geometry)[view.opening].center.map((v) => formatQuantity('length', v, units.length, 3)).join(', ')}.</p>}
  </Step>;
}
