import { useEffect } from 'react';
import { create } from 'zustand';
import { api, post } from '../../api/client';
import { JobStopped, followJob } from '../../api/jobs';
import { qk, queryClient } from '../../api/queries';
import type { Capabilities, Geometry, Run } from '../../api/types';

/** Making a new geometry revision (fix, wrap, cap, rotate, leave parts out). It runs in the CAD
 *  worker and lives outside the page, so it survives leaving the setup and coming back. */
export interface Preparation {
  id: string; geometryId: string; title: string;
  /** Use the result right away, because the user asked for exactly this change; otherwise it is
   *  offered with a before/after comparison. */
  adopt: boolean;
  stage: 'waiting' | 'running' | 'ready' | 'failed';
  label: string | null; progress: number | null; unreachable: boolean; cancelling: boolean;
  jobId?: string; error?: string; result?: Geometry;
}
export const preparing = (p: Preparation | undefined) => p?.stage === 'waiting' || p?.stage === 'running';

interface PreparationStore {
  /** One per draft and model: a result is only ever offered on the model it was made from. */
  byKey: Record<string, Preparation>;
  start: (key: string, geometryId: string, request: Record<string, unknown>, options: { title: string; adopt?: boolean }) => Promise<void>;
  cancel: (key: string) => Promise<void>;
  clear: (key: string) => void;
}
let counter = 0;
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export const usePreparations = create<PreparationStore>((set, get) => ({
  byKey: {},
  clear: (key) => set((s) => { const { [key]: _, ...rest } = s.byKey; return { byKey: rest }; }),
  start: async (key, geometryId, request, { title, adopt = false }) => {
    if (preparing(get().byKey[key])) return;
    const id = `preparation-${++counter}`;
    const current = () => { const p = get().byKey[key]; return p?.id === id ? p : null; };
    const update = (change: Partial<Preparation>) => { const p = current(); if (p) set((s) => ({ byKey: { ...s.byKey, [key]: { ...p, ...change } } })); };
    set((s) => ({ byKey: { ...s.byKey, [key]: { id, geometryId, title, adopt, stage: 'waiting', label: null, progress: null, unreachable: false, cancelling: false } } }));
    try {
      const capabilities = await queryClient.fetchQuery({ queryKey: qk.capabilities, queryFn: () => api<Capabilities>('/capabilities'), staleTime: 30_000 });
      let result: Geometry;
      if (capabilities.features.async_import) {
        const job = await post<Run>(`/geometry/${geometryId}/prepare-jobs`, request);
        const cancelled = current()?.cancelling;
        update({ jobId: job.id });
        if (cancelled) await post(`/runs/${job.id}/cancel`);
        const done = await followJob(job.id, (now) => update({ stage: now.running ? 'running' : 'waiting', label: now.label, progress: now.progress, unreachable: now.unreachable }));
        result = await queryClient.fetchQuery({ queryKey: qk.geometry(done.result.geometry_id), queryFn: () => api<Geometry>(`/geometry/${done.result.geometry_id}`), staleTime: Infinity });
      } else {
        update({ stage: 'running', label: 'Working (without the CAD worker this cannot be cancelled)' });
        result = await post<Geometry>(`/geometry/${geometryId}/prepare`, request);
      }
      queryClient.invalidateQueries({ queryKey: qk.geometries });
      update({ stage: 'ready', progress: 100, label: null, unreachable: false, cancelling: false, result });
    } catch (error) {
      if (error instanceof JobStopped && error.cancelled) { if (current()) get().clear(key); return; }
      update({ stage: 'failed', progress: null, label: null, unreachable: false, cancelling: false, error: message(error) });
    }
  },
  cancel: async (key) => {
    const p = get().byKey[key];
    if (!p || !preparing(p) || p.cancelling) return;
    const mark = (cancelling: boolean) => set((s) => (s.byKey[key]?.id === p.id ? { byKey: { ...s.byKey, [key]: { ...s.byKey[key], cancelling } } } : s));
    mark(true);
    if (!p.jobId) return; // the job is being created; it is cancelled as soon as it has an id
    try { await post(`/runs/${p.jobId}/cancel`); } catch { mark(false); }
  },
}));

/** The preparation of the model that is open in a draft. `onAdopt` receives a finished revision
 *  the user asked to use directly; one place per page passes it. */
export function usePreparation(projectId: string, geometryId: string, onAdopt?: (next: Geometry) => void) {
  const key = `${projectId}:${geometryId}`;
  const preparation = usePreparations((s) => s.byKey[key]);
  const { start, cancel, clear } = usePreparations.getState();
  useEffect(() => {
    if (!onAdopt || preparation?.stage !== 'ready' || !preparation.adopt) return;
    clear(key);
    onAdopt(preparation.result!);
  }, [preparation]);
  return { preparation, busy: preparing(preparation),
    prepare: (request: Record<string, unknown>, options: { title: string; adopt?: boolean }) => void start(key, geometryId, request, options),
    cancel: () => void cancel(key), clear: () => clear(key) };
}
