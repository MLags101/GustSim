import { create } from 'zustand';
import { api, isMissing, post, upload } from '../../api/client';
import { JobStopped, followJob, type JobUpdate } from '../../api/jobs';
import { qk, queryClient } from '../../api/queries';
import type { Capabilities, Geometry, Project, Run } from '../../api/types';

/** Imports live here, outside any page: closing the dialog or opening another page does not lose
 *  them, and one that reached the server is picked up again after a reload. A finished import
 *  waits for the user to open it. */
export type ImportStage = 'uploading' | 'waiting' | 'converting' | 'ready' | 'failed' | 'cancelled';
export interface ImportTask {
  id: string; filename: string; units: string; stage: ImportStage;
  /** Percent, or null while it is unknown. */
  progress: number | null;
  /** What is happening now, in the worker's words. */
  label?: string | null;
  /** The API did not answer the last time it was asked; the import itself goes on. */
  unreachable?: boolean;
  /** Cancel was asked for and has not taken effect yet. */
  cancelling?: boolean;
  jobId?: string; geometryId?: string; error?: string; warnings?: string[];
  /** Whether Retry can work: the server or this page still has the file. */
  retryable?: boolean;
}
const FINISHED: ImportStage[] = ['ready', 'failed', 'cancelled'];
export const importActive = (task: ImportTask) => !FINISHED.includes(task.stage);
/** A conversion inside the API request (no CAD worker) cannot be stopped. */
export const importCancellable = (task: ImportTask) => importActive(task) && !task.cancelling && (task.stage !== 'converting' || !!task.jobId);

/** Units of mesh files. Automatic: glTF in metres, STL, OBJ and PLY in millimetres. */
export const UNIT_CHOICES = ['auto', 'mm', 'cm', 'm', 'in'] as const;
/** The units to send with a file. glTF is defined in metres, whatever is chosen for other formats. */
export const unitsForFile = (filename: string, chosen: string) => (/\.(gltf|glb)$/i.test(filename) ? 'm' : chosen);

const FORMATS = ['step', 'stp', 'iges', 'igs', 'stl', 'obj', 'ply', 'gltf', 'glb'];
const LIMIT_MB = 1024;
/** What this server imports, from its capabilities; the values above until it has answered. */
export function importRules(capabilities: Capabilities | undefined) {
  const f = capabilities?.features;
  const formats = f?.formats?.length ? f.formats : FORMATS;
  const names: [string, string[]][] = [['STEP', ['step', 'stp']], ['IGES', ['iges', 'igs']], ['STL', ['stl']], ['OBJ', ['obj']], ['PLY', ['ply']], ['glTF / GLB', ['gltf', 'glb']]];
  const limit = f?.max_upload_mb ?? LIMIT_MB;
  return { formats, accept: formats.map((s) => `.${s}`).join(','), limitMb: limit,
    formatText: names.filter(([, suffixes]) => suffixes.some((s) => formats.includes(s))).map(([name]) => name).join(', '),
    limitText: limit >= 1024 ? `${Number((limit / 1024).toFixed(1))} GB` : `${limit} MB` };
}
/** Why a file cannot be imported, before any of it is sent. */
export function refuseFile(file: Pick<File, 'name' | 'size'>, rules: ReturnType<typeof importRules>): string | null {
  const suffix = /\.([^.]+)$/.exec(file.name)?.[1]?.toLowerCase() || '';
  if (!rules.formats.includes(suffix)) return `This file type is not supported. Use ${rules.formatText}.`;
  if (!file.size) return 'The file is empty';
  if (file.size > rules.limitMb * 1024 * 1024) return `The file is larger than the ${rules.limitText} limit. Export it with a coarser tessellation, or split the assembly.`;
  return null;
}

/** Start a setup from a geometry revision: a project (draft workspace) the setup page edits. */
export async function startSetup(geometry: Pick<Geometry, 'id' | 'filename'>, name?: string): Promise<Project> {
  const project = await post<Project>('/projects', { name: (name || geometry.filename.replace(/\.[^.]+$/, '')).slice(0, 120) || 'New simulation', workspace: { version: 2, geometry_id: geometry.id, spec: null } });
  queryClient.invalidateQueries({ queryKey: qk.projects });
  return project;
}

// Each import has its own entry, so two open tabs never overwrite each other's.
const STORED = 'gustsim.import.';
type StoredTask = Pick<ImportTask, 'id' | 'filename' | 'units' | 'stage' | 'jobId' | 'geometryId' | 'error' | 'warnings' | 'retryable'>;
function remember(task: ImportTask) {
  // An upload cannot continue after a reload; from the job on, the server has everything.
  if (!task.jobId) return;
  const { id, filename, units, stage, jobId, geometryId, error, warnings } = task;
  const entry: StoredTask = { id, filename, units, stage, jobId, geometryId, error, warnings, retryable: !!jobId };
  try { localStorage.setItem(STORED + id, JSON.stringify(entry)); } catch { /* storage is full or blocked: only the reload is lost */ }
}
function forget(id: string) { try { localStorage.removeItem(STORED + id); } catch { /* as above */ } }
function recall(): ImportTask[] {
  const tasks: ImportTask[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (!key?.startsWith(STORED)) continue;
      try {
        const entry = JSON.parse(localStorage.getItem(key)!) as StoredTask;
        if (entry?.id && entry.jobId && entry.filename) tasks.push({ ...entry, progress: null });
      } catch { /* not an entry of this version */ }
    }
  } catch { /* storage is blocked */ }
  return tasks.sort((a, b) => a.id.localeCompare(b.id));
}

/** Files of imports that did not reach the server yet, and the uploads that can be aborted. */
const files = new Map<string, File>();
const uploads = new Map<string, AbortController>();
/** One upload at a time, so several large files do not use up the browser's connections. */
let turn: Promise<unknown> = Promise.resolve();

interface ImportStore {
  tasks: ImportTask[];
  update: (id: string, change: Partial<ImportTask>) => void;
  dismiss: (id: string) => void;
  /** Upload and convert files, one task each. Settles when they do; failures stay on the task. */
  start: (files: File[], units: string) => Promise<void>;
  cancel: (id: string) => Promise<void>;
  retry: (id: string) => Promise<void>;
  /** Pick up the imports of an earlier page load. */
  restore: () => Promise<void>;
}

let counter = 0;
const newId = () => `${Date.now().toString(36)}-${(++counter).toString(36).padStart(3, '0')}-${Math.random().toString(36).slice(2, 7)}`;
const aborted = () => Object.assign(new Error('The upload was cancelled'), { name: 'AbortError' });
/** Wait for a promise, or stop waiting as soon as the signal is aborted. */
const unlessAborted = (promise: Promise<unknown>, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  signal.addEventListener('abort', () => reject(aborted()), { once: true });
  void promise.then(() => resolve());
});
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const readCapabilities = () => queryClient.fetchQuery({ queryKey: qk.capabilities, queryFn: () => api<Capabilities>('/capabilities'), staleTime: 30_000 });

export const useImports = create<ImportStore>((set, get) => {
  const task = (id: string) => get().tasks.find((t) => t.id === id);
  const update = (id: string, change: Partial<ImportTask>) => {
    const before = task(id);
    if (!before) return;
    const next = { ...before, ...change };
    set((s) => ({ tasks: s.tasks.map((t) => (t.id === id ? next : t)) }));
    if (next.stage !== before.stage || next.jobId !== before.jobId) remember(next);
  };
  const stopped = (id: string, error: unknown) => {
    const cancelled = (error instanceof JobStopped && error.cancelled) || (error as Error | null)?.name === 'AbortError';
    const now = task(id);
    // Without the job on the server, only a file this page still holds can be tried again.
    const lost = isMissing(error) && !!now?.jobId;
    if (lost) forget(id);
    update(id, { ...(lost ? { jobId: undefined } : {}), stage: cancelled ? 'cancelled' : 'failed', progress: null, label: null, unreachable: false, cancelling: false, error: cancelled ? undefined : message(error),
      retryable: (!!now?.jobId && !lost) || files.has(id) });
  };
  const ready = (id: string, geometryId: string, warnings: string[] = []) => {
    files.delete(id);
    update(id, { stage: 'ready', progress: 100, label: null, geometryId, warnings, unreachable: false, cancelling: false });
    queryClient.invalidateQueries({ queryKey: qk.geometries });
  };

  /** Follow a task's job until it ends. */
  const follow = async (id: string) => {
    const jobId = task(id)?.jobId;
    if (!jobId) return;
    try {
      const job = await followJob(jobId, (now: JobUpdate) => update(id, { stage: now.running ? 'converting' : 'waiting', label: now.label, progress: now.progress, unreachable: now.unreachable }));
      ready(id, job.result.geometry_id, job.result.warnings);
    } catch (error) { stopped(id, error); }
  };

  const send = async (id: string) => {
    const file = files.get(id)!, controller = new AbortController();
    uploads.set(id, controller);
    update(id, { stage: 'uploading', progress: null, label: 'Waiting for the upload before it', error: undefined, warnings: undefined, jobId: undefined, cancelling: false });
    const before = turn;
    let release = () => {};
    turn = Promise.all([before, new Promise<void>((resolve) => { release = resolve; })]);
    let job: Run | null = null;
    try {
      await unlessAborted(before, controller.signal);
      update(id, { label: 'Uploading' });
      const capabilities = await readCapabilities();
      const refusal = refuseFile(file, importRules(capabilities));
      if (refusal) { files.delete(id); throw new Error(refusal); }
      const form = new FormData();
      form.append('file', file);
      form.append('units', unitsForFile(file.name, task(id)!.units));
      const inWorker = capabilities.features.async_import;
      const onProgress = (fraction: number) => {
        if (fraction < 1) { update(id, { progress: 100 * fraction }); return; }
        // The server has the whole file: from here on, cancelling means cancelling its job.
        uploads.delete(id);
        update(id, inWorker ? { progress: null, label: 'Storing the file' } : { stage: 'converting', progress: null, label: 'Converting the model' });
      };
      const answer = await upload<Run | Geometry>(inWorker ? '/geometry/import-jobs' : '/geometry/import', form, { onProgress, signal: controller.signal });
      if (inWorker) job = answer as Run;
      else ready(id, answer.id, (answer as Geometry).import_report?.warnings);
    } catch (error) { stopped(id, error); } finally {
      uploads.delete(id);
      release();
    }
    if (!job) return;
    files.delete(id);
    const cancelled = task(id)?.cancelling;
    update(id, { jobId: job.id, stage: 'waiting', label: null, progress: null });
    if (cancelled) await post(`/runs/${job.id}/cancel`).catch((error) => update(id, { cancelling: false, error: message(error) }));
    await follow(id);
  };

  return {
    tasks: [], update,
    dismiss: (id) => { files.delete(id); forget(id); set((s) => ({ tasks: s.tasks.filter((t) => t.id !== id) })); },
    start: async (list, units) => {
      const added = list.map((file): ImportTask => ({ id: newId(), filename: file.name, units, stage: 'uploading', progress: null }));
      added.forEach((t, i) => files.set(t.id, list[i]));
      set((s) => ({ tasks: [...s.tasks, ...added] }));
      await Promise.all(added.map((t) => send(t.id)));
    },
    cancel: async (id) => {
      const current = task(id);
      if (!current || !importCancellable(current)) return;
      const uploading = uploads.get(id);
      update(id, { cancelling: true });
      if (uploading) { uploading.abort(); return; }
      if (!current.jobId) return; // the answer to the upload is on its way; its job is cancelled then
      // Finished or failed meanwhile: the job's own state, which is still being followed, is right.
      try { await post(`/runs/${current.jobId}/cancel`); } catch { update(id, { cancelling: false }); }
    },
    retry: async (id) => {
      const current = task(id);
      if (!current || importActive(current)) return;
      if (!current.jobId) { if (files.has(id)) await send(id); return; }
      update(id, { stage: 'waiting', label: null, progress: null, error: undefined });
      try {
        // The server kept the file: a new job reads it again.
        const job = await post<Run>(`/runs/${current.jobId}/retry`);
        update(id, { jobId: job.id });
      } catch (error) { stopped(id, error); return; }
      await follow(id);
    },
    restore: async () => {
      const known = new Set(get().tasks.map((t) => t.id));
      const found = recall().filter((t) => !known.has(t.id));
      set((s) => ({ tasks: [...found, ...s.tasks] }));
      await Promise.all(found.filter(importActive).map((t) => follow(t.id)));
    },
  };
});

/** Leaving during an upload loses it, so the browser asks first. */
export const uploadsInProgress = () => useImports.getState().tasks.some((t) => t.stage === 'uploading');
