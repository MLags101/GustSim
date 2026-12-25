import { create } from 'zustand';
import { api, isTransient, post } from '../../api/client';
import { qk, queryClient } from '../../api/queries';
import type { Capabilities, Geometry, Project, Run } from '../../api/types';

/** Imports live here, outside any page: closing the dialog or opening another page does not lose
 *  them. A finished import waits for the user to open it. */
export type ImportStage = 'uploading' | 'waiting' | 'converting' | 'ready' | 'failed';
export interface ImportTask {
  id: string; filename: string; stage: ImportStage;
  /** Percent, or null while the server reports none. */
  progress: number | null;
  /** The API did not answer the last time it was asked; the import itself goes on. */
  unreachable?: boolean;
  jobId?: string; geometryId?: string; error?: string;
}
export const importActive = (task: ImportTask) => task.stage !== 'ready' && task.stage !== 'failed';

export const STAGE_LABEL: Record<ImportStage, string> = {
  uploading: 'Uploading', waiting: 'Waiting for the CAD worker', converting: 'Converting and splitting the model into parts', ready: 'Ready to set up', failed: 'Import failed',
};

/** The units to send with a file. glTF is defined in metres, whatever is chosen for STL and OBJ. */
export const unitsForFile = (filename: string, chosen: string) => (/\.(gltf|glb)$/i.test(filename) ? 'm' : chosen);

const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/** Follow a job to its end. An API that is briefly unreachable does not end the import, because
 *  the job runs in the worker; a refusal (such as an unknown job) does. */
export async function followJob(id: string, onUpdate: (change: Partial<ImportTask>) => void,
  { read = (job: string) => api<Run>(`/jobs/${job}`), wait = pause }: { read?: (id: string) => Promise<Run>; wait?: (ms: number) => Promise<void> } = {}): Promise<Run> {
  let failures = 0;
  for (;;) {
    let job: Run | null = null;
    try { job = await read(id); } catch (error) { if (!isTransient(error)) throw error; }
    if (job) {
      failures = 0;
      if (job.status === 'completed') return job;
      if (['failed', 'cancelled', 'interrupted'].includes(job.status)) throw new Error(job.error || (job.status === 'cancelled' ? 'The import was cancelled' : 'The import failed'));
      onUpdate({ unreachable: false, stage: job.status === 'running' ? 'converting' : 'waiting', progress: job.status === 'running' ? job.progress?.percent ?? null : null });
    } else {
      failures++;
      onUpdate({ unreachable: true });
    }
    await wait(Math.min(1200 * 2 ** Math.min(failures, 3), 8000));
  }
}

/** Start a setup from a geometry revision: a project (draft workspace) the setup page edits. */
export async function startSetup(geometry: Pick<Geometry, 'id' | 'filename'>, name?: string): Promise<Project> {
  const project = await post<Project>('/projects', { name: (name || geometry.filename.replace(/\.[^.]+$/, '')).slice(0, 120) || 'New simulation', workspace: { version: 2, geometry_id: geometry.id, spec: null } });
  queryClient.invalidateQueries({ queryKey: qk.projects });
  return project;
}

interface ImportStore {
  tasks: ImportTask[];
  update: (id: string, change: Partial<ImportTask>) => void;
  dismiss: (id: string) => void;
  /** Upload and convert a file. Settles when the import does; failures are recorded on the task. */
  start: (file: File, units: string) => Promise<void>;
}

let counter = 0;
export const useImports = create<ImportStore>((set, get) => ({
  tasks: [],
  update: (id, change) => set((s) => ({ tasks: s.tasks.map((t) => (t.id === id ? { ...t, ...change } : t)) })),
  dismiss: (id) => set((s) => ({ tasks: s.tasks.filter((t) => t.id !== id) })),
  start: async (file, units) => {
    const id = `import-${++counter}`;
    set((s) => ({ tasks: [...s.tasks, { id, filename: file.name, stage: 'uploading', progress: null }] }));
    const update = (change: Partial<ImportTask>) => get().update(id, change);
    try {
      const form = new FormData();
      form.append('file', file);
      form.append('units', unitsForFile(file.name, units));
      const capabilities = await queryClient.fetchQuery({ queryKey: qk.capabilities, queryFn: () => api<Capabilities>('/capabilities'), staleTime: 30_000 });
      let geometryId: string;
      if (capabilities.features.async_import) {
        const job = await post<Run>('/geometry/import-jobs', form);
        update({ jobId: job.id, stage: 'waiting' });
        geometryId = (await followJob(job.id, update)).result.geometry_id;
      } else {
        // Without a CAD worker the API converts the file within the request.
        update({ stage: 'converting' });
        geometryId = (await post<Geometry>('/geometry/import', form)).id;
      }
      update({ stage: 'ready', progress: 100, geometryId, unreachable: false });
      queryClient.invalidateQueries({ queryKey: qk.geometries });
    } catch (error) {
      update({ stage: 'failed', progress: null, unreachable: false, error: error instanceof Error ? error.message : String(error) });
    }
  },
}));
