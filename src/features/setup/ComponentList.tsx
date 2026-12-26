import { useMemo, useState } from 'react';
import { Eye, EyeOff, Focus, Search, Split } from 'lucide-react';
import type { Geometry } from '../../api/types';
import { cx } from '../../ui';
import { coverage, leafParts, partRows, withPatches, withoutPatches } from './parts';

interface Props {
  geometry: Geometry;
  selected: string[];
  onSelect: (patches: string[]) => void;
  hidden: string[];
  onHide: (patches: string[]) => void;
  selectLabel: string;
  /** Surfaces picked to be left out of the simulation; null while not choosing. */
  leaving: string[] | null;
  onLeaving: (patches: string[] | null) => void;
  onLeaveOut: (patches: string[]) => void;
  /** Show a part's CAD faces as separate surfaces again. */
  onSplit: (part: { id: string; name: string }) => void;
  busy: boolean;
}

/** Parts (CAD components or surfaces) with select, hide and isolate. Selection is by surface
 *  patches; a component selects all of its surfaces. While choosing what to leave out, the same
 *  checkboxes (and clicks in the 3D view) pick those parts instead. */
export function ComponentList({ geometry, selected: measured, onSelect: onMeasure, hidden, onHide, selectLabel: purpose, leaving, onLeaving, onLeaveOut, onSplit, busy }: Props) {
  const choosing = leaving !== null, selected = leaving ?? measured, onSelect = choosing ? onLeaving : onMeasure, selectLabel = choosing ? 'left out' : purpose;
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(150);
  const parts = useMemo(() => partRows(geometry), [geometry]);
  const filtered = useMemo(() => parts.filter((p) => p.name.toLowerCase().includes(query.toLowerCase())), [parts, query]);
  const all = useMemo(() => geometry.patches.map((p) => p.name), [geometry]);
  const chosen = useMemo(() => new Set(selected), [selected]);
  const concealed = useMemo(() => new Set(hidden), [hidden]);
  // A part shown as one surface that has CAD faces underneath.
  const splittable = useMemo(() => new Set(geometry.cad_faces_available ? leafParts(geometry).filter((p) => p.patches.length === 1 && !/_face_\d+$/.test(p.patches[0])).map((p) => p.id) : []), [geometry]);
  return <div className="space-y-2">
    <div className="flex flex-wrap items-center gap-2">
      <div className="relative min-w-0 flex-1"><Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-muted" />
        <input className="input py-1.5 pl-8" placeholder="Find a part" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Find a part" /></div>
      {!choosing && <button className="btn-ghost btn-sm" onClick={() => onSelect(all)}>Select all</button>}
      <button className="btn-ghost btn-sm" onClick={() => onSelect([])}>None</button>
      {hidden.length > 0 && <button className="btn-ghost btn-sm" onClick={() => onHide([])}>Show all</button>}
    </div>
    {choosing ? <div className="space-y-2 rounded-xl border border-danger/40 bg-danger-soft/50 p-3">
      <p className="text-sm">Choose the parts the simulation does not need, such as bolts or parts inside the body. Tick them here or click them in the 3D view.</p>
      <div className="flex flex-wrap items-center gap-2">
        <button className="btn-primary btn-sm" disabled={busy || !selected.length || selected.length >= all.length} onClick={() => onLeaveOut(selected)}>Leave out of the simulation{selected.length ? ` (${selected.length} surface${selected.length === 1 ? '' : 's'})` : ''}</button>
        <button className="btn-ghost btn-sm" onClick={() => onLeaving(null)}>Cancel</button>
        <span className="hint">{selected.length >= all.length ? 'Something has to stay in the simulation.' : 'Makes a new revision; the original is kept.'}</span></div>
    </div> : <div className="flex flex-wrap items-center justify-between gap-2">
      <p className="hint min-w-0 flex-1">{selected.length} of {all.length} surfaces {selectLabel}. Click surfaces in the 3D view to toggle them.</p>
      {parts.length > 1 && <button className="btn-secondary btn-sm" disabled={busy} onClick={() => onLeaving(hidden.length < all.length ? hidden : [])}>Leave parts out…</button>}</div>}
    <ul className="max-h-64 space-y-0.5 overflow-y-auto pr-1 scrollbar-thin">
      {filtered.slice(0, limit).map((p) => {
        const cover = coverage(p.patches, chosen);
        const checked = cover === 'all', partial = cover === 'some';
        const isHidden = coverage(p.patches, concealed) === 'all';
        return <li key={p.id} className="group flex items-center gap-2 rounded-lg px-1.5 py-1 hover:bg-surface-3" style={{ paddingLeft: 6 + p.depth * 14 }}>
          <input type="checkbox" className={choosing ? 'accent-[var(--danger)]' : undefined} aria-label={`${selectLabel} ${p.name}`} checked={checked} ref={(el) => { if (el) el.indeterminate = partial; }}
            onChange={() => onSelect(checked ? withoutPatches(selected, p.patches) : withPatches(selected, p.patches))} />
          <span className={cx('min-w-0 flex-1 truncate text-sm', isHidden && 'text-muted line-through')} title={p.name}>{p.name}</span>
          <span className="text-[11px] text-muted">{p.patches.length > 1 ? `${p.patches.length} surfaces` : ''}</span>
          {splittable.has(p.id) && !choosing && <button className="rounded p-1 text-muted opacity-60 hover:text-ink group-hover:opacity-100" disabled={busy} title="Show separate faces, to choose inlets and outlets" aria-label={`Show separate faces of ${p.name}`}
            onClick={() => onSplit(p)}><Split size={14} /></button>}
          <button className="rounded p-1 text-muted opacity-60 hover:text-ink group-hover:opacity-100" title={isHidden ? 'Show' : 'Hide'} aria-label={`${isHidden ? 'Show' : 'Hide'} ${p.name}`}
            onClick={() => onHide(isHidden ? withoutPatches(hidden, p.patches) : withPatches(hidden, p.patches))}>{isHidden ? <EyeOff size={14} /> : <Eye size={14} />}</button>
          <button className="rounded p-1 text-muted opacity-60 hover:text-ink group-hover:opacity-100" title="Isolate" aria-label={`Isolate ${p.name}`}
            onClick={() => onHide(withoutPatches(all, p.patches))}><Focus size={14} /></button>
        </li>;
      })}
    </ul>
    {filtered.length > limit && <button className="btn-ghost btn-sm w-full" onClick={() => setLimit((v) => v + 150)}>Show more ({filtered.length - limit})</button>}
  </div>;
}
