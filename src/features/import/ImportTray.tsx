import { useState } from 'react';
import { useLocation } from 'wouter';
import { ArrowRight, Box, CircleAlert, X } from 'lucide-react';
import { ProgressBar, toast } from '../../ui';
import { STAGE_LABEL, importActive, startSetup, useImports, type ImportTask } from './importStore';

/** One import: its stage while it runs, then Open or the reason it failed. */
export function ImportRow({ task, onOpened }: { task: ImportTask; onOpened?: () => void }) {
  const [, navigate] = useLocation();
  const dismiss = useImports((s) => s.dismiss);
  const [opening, setOpening] = useState(false);
  async function open() {
    setOpening(true);
    try {
      const project = await startSetup({ id: task.geometryId!, filename: task.filename });
      dismiss(task.id);
      onOpened?.();
      navigate(`/setup/${project.id}`);
    } catch (e) { toast.error(e); setOpening(false); }
  }
  return <li className="space-y-2 rounded-xl border border-line bg-surface px-3.5 py-3">
    <div className="flex items-center gap-2.5">
      {task.stage === 'failed' ? <CircleAlert size={17} className="shrink-0 text-danger" /> : <Box size={17} className="shrink-0 text-muted" />}
      <div className="min-w-0 flex-1"><p className="truncate text-sm font-semibold" title={task.filename}>{task.filename}</p>
        {!importActive(task) && <p className={task.stage === 'failed' ? 'text-xs text-danger' : 'hint'}>{task.error || STAGE_LABEL[task.stage]}</p>}</div>
      {task.stage === 'ready' && <button className="btn-primary btn-sm" disabled={opening} onClick={open}>{opening ? 'Opening…' : 'Open'}<ArrowRight size={13} /></button>}
      {!importActive(task) && <button className="text-muted hover:text-ink" aria-label={`Dismiss ${task.filename}`} onClick={() => dismiss(task.id)}><X size={15} /></button>}
    </div>
    {importActive(task) && <ProgressBar value={task.progress} label={task.unreachable ? 'The API is not answering; the import continues and this updates when it returns.' : `${STAGE_LABEL[task.stage]}…`} />}
  </li>;
}

/** Imports in progress or waiting to be opened, on every page. */
export function ImportTray() {
  const tasks = useImports((s) => s.tasks);
  if (!tasks.length) return null;
  return <section aria-label="Model imports" className="fixed bottom-4 left-4 z-30 max-h-[50vh] w-[min(22rem,calc(100vw-2rem))] overflow-y-auto rounded-2xl border border-line bg-surface-2/95 p-2 shadow-[var(--shadow-pop)] backdrop-blur scrollbar-thin">
    <h2 className="eyebrow px-1.5 pb-1.5 pt-0.5">Model imports</h2>
    <ul className="space-y-1.5" aria-live="polite">{tasks.map((task) => <ImportRow key={task.id} task={task} />)}</ul>
  </section>;
}
