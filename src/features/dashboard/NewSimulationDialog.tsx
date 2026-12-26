import { useState } from 'react';
import { useLocation } from 'wouter';
import { useQueryClient } from '@tanstack/react-query';
import { Box, FileUp, Sparkles, UploadCloud } from 'lucide-react';
import { post } from '../../api/client';
import { qk, useCapabilities, useGeometries, useSamples } from '../../api/queries';
import type { Geometry } from '../../api/types';
import { formatSize } from '../../lib/units';
import { usePreferences } from '../../state/preferences';
import { Dialog, LoadError, ProgressBar, Segmented, cx, toast } from '../../ui';
import { ImportRow } from '../import/ImportTray';
import { UNIT_CHOICES, importRules, startSetup, useImports } from '../import/importStore';

const FIDELITY: Record<string, string> = { wrapped: ' · wrapped', simplified: ' · simplified', morphed: ' · morphed' };

export function NewSimulationDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const [tab, setTab] = useState<'import' | 'samples' | 'library'>('import');
  const [units, setUnits] = useState<string>('auto');
  const length = usePreferences((s) => s.units.length);
  const [busy, setBusy] = useState('');
  const [drag, setDrag] = useState(false);
  const samples = useSamples();
  const geometries = useGeometries();
  const rules = importRules(useCapabilities().data);
  const tasks = useImports((s) => s.tasks);
  const start = useImports((s) => s.start);
  const client = useQueryClient();
  const [, navigate] = useLocation();

  async function open_(geometry: Geometry, name?: string) {
    const project = await startSetup(geometry, name);
    client.invalidateQueries({ queryKey: qk.geometries });
    onOpenChange(false);
    navigate(`/setup/${project.id}`);
  }

  function upload(files: FileList | null | undefined) { if (files?.length) void start([...files], units); }

  async function sample(id: string, name: string) {
    setBusy(`Creating ${name}…`);
    try { await open_(await post<Geometry>(`/samples/${id}`), name); } catch (e) { toast.error(e); } finally { setBusy(''); }
  }

  return <Dialog open={open} onOpenChange={onOpenChange} title="New simulation" description="Start from your own CAD, a sample model, or a model you imported before. Everything stays on this computer." wide>
    <div className="mb-4"><Segmented label="Source" value={tab} onChange={setTab} options={[
      { value: 'import', label: <span className="flex items-center gap-1.5"><FileUp size={15} />Import CAD</span> },
      { value: 'samples', label: <span className="flex items-center gap-1.5"><Sparkles size={15} />Samples</span> },
      { value: 'library', label: <span className="flex items-center gap-1.5"><Box size={15} />Your models</span> },
    ]} /></div>
    {busy ? <div className="space-y-3 py-10"><ProgressBar value={null} label={busy} /></div> : <>
      {tab === 'import' && <div className="space-y-4">
        {tasks.length > 0 && <div className="space-y-1.5"><ul className="space-y-1.5">{tasks.map((task) => <ImportRow key={task.id} task={task} onOpened={() => onOpenChange(false)} />)}</ul>
          <p className="hint">You can close this window or work on another page; imports continue.</p></div>}
        <label onDragOver={(e) => { e.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)}
          onDrop={(e) => { e.preventDefault(); setDrag(false); upload(e.dataTransfer.files); }}
          className={cx('flex cursor-pointer flex-col items-center justify-center gap-2 rounded-2xl border-2 border-dashed px-6 py-12 text-center transition-colors', drag ? 'border-accent bg-accent-soft' : 'border-line-strong bg-surface-2 hover:border-accent')}
          data-tour="import-dropzone">
          <UploadCloud size={34} className="text-accent" />
          <span className="text-base font-semibold">Drop 3D models here or click to browse</span>
          <span className="hint">{rules.formatText} · up to {rules.limitText} each. Assemblies keep their parts, so you can pick wheels, rotors or the body later.</span>
          <input type="file" multiple className="sr-only" accept={rules.accept} onChange={(e) => { upload(e.target.files); e.target.value = ''; }} />
        </label>
        <div className="flex flex-wrap items-center gap-3">
          <span className="label mb-0">Units of STL, OBJ and PLY files</span>
          <Segmented size="sm" label="Model units" value={units} onChange={setUnits} options={UNIT_CHOICES.map((u) => ({ value: u as string, label: u === 'auto' ? 'Automatic' : u }))} />
          <span className="hint">{units === 'auto' ? 'Automatic reads them in millimetres. ' : ''}STEP and IGES carry their own units; glTF is in metres.</span>
        </div>
      </div>}
      {tab === 'samples' && <div className="grid gap-3 sm:grid-cols-2">
        {samples.isError && <LoadError title="The samples could not be loaded" error={samples.error} onRetry={() => samples.refetch()} />}
        {(samples.data || []).map((s) => <button key={s.id} onClick={() => sample(s.id, s.name)} className="card card-pad text-left transition hover:border-accent hover:shadow-md">
          <div className="flex items-center justify-between gap-2"><span className="font-semibold">{s.name}</span>
            <span className="chip shrink-0">{s.use_case === 'pipe' ? 'Internal flow' : s.use_case === 'propeller' ? 'Rotor' : 'External flow'}</span></div>
          <p className="hint mt-1.5">{s.description}</p>
          {(s.shows?.length || s.minutes) ? <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
            {s.shows?.map((item) => <span key={item} className="rounded-full bg-accent-soft px-2 py-0.5 text-[11px] font-medium text-accent-ink">{item}</span>)}
            {s.minutes && <span className="ml-auto text-[11px] text-muted">typically ≈ {s.minutes} min (estimate)</span>}
          </div> : null}
        </button>)}
      </div>}
      {tab === 'library' && <div className="max-h-[50vh] space-y-1.5 overflow-y-auto scrollbar-thin">
        {geometries.isError && !geometries.data ? <LoadError title="Your models could not be loaded" error={geometries.error} onRetry={() => geometries.refetch()} />
          : geometries.data?.length === 0 && <p className="hint py-8 text-center">Models you import appear here.</p>}
        {(geometries.data || []).map((g) => <button key={g.id} onClick={() => open_(g).catch(toast.error)} className="flex w-full items-center gap-3 rounded-xl border border-line px-3.5 py-2.5 text-left hover:border-accent hover:bg-surface-2">
          <Box size={18} className="text-muted" />
          <span className="min-w-0 flex-1"><span className="block truncate text-sm font-semibold">{g.filename}</span>
            <span className="hint">{formatSize(g.dimensions, length)} · {g.patches.length} surfaces{FIDELITY[g.geometry_fidelity || ''] || ''}{g.parent_id ? ' · prepared revision' : ''}</span></span>
        </button>)}
      </div>}
    </>}
  </Dialog>;
}
