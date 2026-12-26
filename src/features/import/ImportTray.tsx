import { useEffect, useState } from 'react';
import { useLocation } from 'wouter';
import { ArrowRight, Box, CircleAlert, RotateCcw, X } from 'lucide-react';
import { ProgressBar, toast } from '../../ui';
import { importActive, importCancellable, startSetup, uploadsInProgress, useImports, type ImportStage, type ImportTask } from './importStore';

const STAGE_LABEL: Record<ImportStage, string> = {
  uploading: 'Uploading', waiting: 'Waiting for the CAD worker', converting: 'Converting the model', ready: 'Ready to set up', failed: 'Import failed', cancelled: 'Import cancelled',
};
const status = (task: ImportTask) => (task.cancelling ? 'Cancelling…'
  : task.unreachable ? 'The API is not answering; the import continues and this updates when it returns.'
  : `${task.label || STAGE_LABEL[task.stage]}${task.progress === null ? '…' : ` · ${Math.round(task.progress)} %`}`);

/** One import: its progress while it runs, then Open, or why it stopped and a way to try again. */
export function ImportRow({ task, onOpened }: { task: ImportTask; onOpened?: () => void }) {
  const [, navigate] = useLocation();
  const { dismiss, cancel, retry } = useImports.getState();
  const [opening, setOpening] = useState(false);
  const active = importActive(task), failed = task.stage === 'failed', warnings = task.warnings || [];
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
      {failed ? <CircleAlert size={17} className="shrink-0 text-danger" /> : <Box size={17} className="shrink-0 text-muted" />}
      <div className="min-w-0 flex-1"><p className="truncate text-sm font-semibold" title={task.filename}>{task.filename}</p>
        {!active && !failed && <p className="hint">{STAGE_LABEL[task.stage]}</p>}</div>
      {task.stage === 'ready' && <button className="btn-primary btn-sm" disabled={opening} onClick={open}>{opening ? 'Opening…' : 'Open'}<ArrowRight size={13} /></button>}
      {!active && task.stage !== 'ready' && task.retryable && <button className="btn-secondary btn-sm" aria-label={`Try ${task.filename} again`} onClick={() => void retry(task.id)}><RotateCcw size={13} />Retry</button>}
      {active && <button className="btn-ghost btn-sm" disabled={!importCancellable(task)} aria-label={`Cancel the import of ${task.filename}`}
        title={importCancellable(task) || task.cancelling ? undefined : 'Without the CAD worker, a conversion that has started runs to its end'} onClick={() => void cancel(task.id)}>Cancel</button>}
      {!active && <button className="text-muted hover:text-ink" aria-label={`Dismiss ${task.filename}`} onClick={() => dismiss(task.id)}><X size={15} /></button>}
    </div>
    {active && <ProgressBar value={task.progress} label={status(task)} />}
    {task.error && <p className="break-words text-xs text-danger" role="alert">{task.error}</p>}
    {warnings.length > 0 && <ul className="space-y-1 border-t border-line pt-2">{warnings.slice(0, 3).map((w) => <li key={w} className="flex gap-1.5 text-xs text-ink-2"><CircleAlert size={13} className="mt-px shrink-0 text-warning" /><span className="min-w-0 break-words">{w}</span></li>)}
      {warnings.length > 3 && <li className="hint">and {warnings.length - 3} more in the Model step</li>}</ul>}
  </li>;
}

/** Imports in progress or waiting to be opened, on every page. */
export function ImportTray() {
  const tasks = useImports((s) => s.tasks);
  useEffect(() => {
    void useImports.getState().restore();
    const leaving = (event: BeforeUnloadEvent) => { if (uploadsInProgress()) event.preventDefault(); };
    window.addEventListener('beforeunload', leaving);
    return () => window.removeEventListener('beforeunload', leaving);
  }, []);
  if (!tasks.length) return null;
  return <section aria-label="Model imports" className="fixed bottom-4 left-4 z-30 max-h-[50vh] w-[min(22rem,calc(100vw-2rem))] overflow-y-auto rounded-2xl border border-line bg-surface-2/95 p-2 shadow-[var(--shadow-pop)] backdrop-blur scrollbar-thin">
    <h2 className="eyebrow px-1.5 pb-1.5 pt-0.5">Model imports</h2>
    <ul className="space-y-1.5">{tasks.map((task) => <ImportRow key={task.id} task={task} />)}</ul>
  </section>;
}
