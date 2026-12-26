import { useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { COLORMAPS, cssGradient, type ColormapId } from '../lib/colormaps';
import { displayUnit, editable, significant } from '../lib/units';
import { usePreferences } from '../state/preferences';

const TICKS = [0, 0.25, 0.5, 0.75, 1];

/** What typing `value` (SI) as one end of the scale gives, or null when it would turn it around. */
export function rangeWith(range: [number, number], end: 0 | 1, value: number): [number, number] | null {
  const next: [number, number] = end ? [range[0], value] : [value, range[1]];
  return Number.isFinite(value) && next[0] < next[1] ? next : null;
}

function End({ value, label, onChange }: { value: number; label: string; onChange: (value: number) => boolean }) {
  const [draft, setDraft] = useState<string | null>(null);
  const finish = () => { if (draft !== null && draft.trim() !== '' && draft !== editable(value)) onChange(Number(draft)); setDraft(null); };
  if (draft === null) return <button type="button" className="rounded px-0.5 font-medium text-ink-2 underline decoration-dotted decoration-muted underline-offset-2 hover:bg-surface-3 hover:text-ink"
    aria-label={`${label}: ${significant(value, 3)}. Change it`} title={`Change the ${label.toLowerCase()}`} onClick={() => setDraft(editable(value))}>{significant(value, 3)}</button>;
  return <input autoFocus inputMode="decimal" className="w-16 rounded border border-accent bg-surface px-1 text-center text-[11px] text-ink outline-none" aria-label={label} value={draft}
    onFocus={(e) => e.target.select()} onChange={(e) => setDraft(e.target.value)} onBlur={finish}
    onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Enter') finish(); if (e.key === 'Escape') setDraft(null); }} />;
}

/** Colour legend sampled from the same colormap definition the viewer's lookup table uses. Values
 *  are SI and shown in the user's unit. With `onRange` the two ends can be typed over; `onReset`
 *  is there while the range is not the one GustSim picked. */
export function Legend({ colormap, range, label, unit, captions, onRange, onReset }: { colormap: ColormapId; range: [number, number]; label: string; unit?: string | null; captions?: [string, string];
  onRange?: (range: [number, number]) => void; onReset?: () => void }) {
  const units = usePreferences((s) => s.units);
  const shown = displayUnit(unit, units), [low, high] = range, at = (t: number) => (low + t * (high - low)) * shown.factor;
  const change = (end: 0 | 1) => (value: number) => { const next = rangeWith(range, end, value / shown.factor); if (next) onRange!(next); return !!next; };
  return <div className="pointer-events-auto w-56 rounded-xl bg-surface/95 px-3 pb-1.5 pt-2 shadow-[var(--shadow-float)] backdrop-blur" role="group" aria-label={`Colour scale for ${label} from ${significant(at(0))} to ${significant(at(1))} ${shown.label}`}>
    <div className="mb-1 flex h-4 items-center justify-between gap-2"><span className="truncate text-[11px] font-semibold text-ink">{label}{shown.label && <span className="font-normal text-muted"> ({shown.label})</span>}</span>
      {onReset && <button type="button" className="flex items-center gap-0.5 rounded px-1 text-[10px] font-semibold text-accent-ink hover:bg-accent-soft" onClick={onReset} title="Back to the recommended range"><RotateCcw size={10} />Reset</button>}</div>
    <div className="h-1.5 rounded-full" style={{ background: cssGradient(COLORMAPS[colormap]) }} />
    <div className="mt-0.5 flex h-[1.125rem] items-center justify-between text-[10px] tabular-nums text-muted">
      {TICKS.map((t) => (onRange && (t === 0 || t === 1)) ? <End key={t} value={at(t)} label={t ? 'Maximum' : 'Minimum'} onChange={change(t as 0 | 1)} /> : <span key={t}>{significant(at(t), 3)}</span>)}
    </div>
    {captions && <div className="mt-0.5 flex justify-between text-[10px] font-medium text-muted"><span>{captions[0]}</span><span>{captions[1]}</span></div>}
  </div>;
}
