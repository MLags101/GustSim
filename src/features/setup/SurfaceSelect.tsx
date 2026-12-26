import { useId, useMemo, useState } from 'react';
import { Field, SelectField } from '../../ui';

const LISTED = 300, SUGGESTED = 100;

/** The first surfaces whose name contains the text. */
export function matchSurfaces(names: string[], text: string, limit = SUGGESTED): string[] {
  const query = text.trim().toLowerCase(), out: string[] = [];
  for (const name of names) if (name.toLowerCase().includes(query)) { out.push(name); if (out.length >= limit) break; }
  return out;
}

/** Choose one surface: a list for ordinary models, search by name when the CAD has thousands.
 *  `labels` gives readable names (part and face); the surface names stay what is stored. */
export function SurfaceSelect({ label, value, names, onChange, placeholder, labels }: { label: string; value: string; names: string[]; onChange: (name: string) => void; placeholder?: string; labels?: Map<string, string> }) {
  const id = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const large = names.length > LISTED;
  const known = useMemo(() => new Set(names), [names]);
  const suggestions = useMemo(() => (large && draft !== null ? matchSurfaces(names, draft) : []), [large, names, draft]);
  if (!large) return <SelectField label={label} value={value} onChange={onChange} options={[...(placeholder ? [{ value: '', label: placeholder }] : []), ...names.map((n) => ({ value: n, label: labels?.get(n) ?? n }))]} />;
  return <Field label={label}>
    <input className="input" list={id} aria-label={label} value={draft ?? value} placeholder={`${placeholder || 'Choose a surface'}: type to search ${names.length.toLocaleString()}`}
      onFocus={() => setDraft('')} onBlur={() => setDraft(null)}
      onChange={(e) => { const text = e.target.value; if (known.has(text)) { onChange(text); setDraft(null); } else setDraft(text); }} />
    <datalist id={id}>{suggestions.map((n) => <option key={n} value={n} label={labels?.get(n)} />)}</datalist>
  </Field>;
}
