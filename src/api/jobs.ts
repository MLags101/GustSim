import { api, isTransient } from './client';
import type { Run } from './types';

export interface JobUpdate {
  running: boolean;
  /** The worker's current step and percent; the percent is null while the job waits. */
  label: string | null; progress: number | null;
  /** The API did not answer the last time it was asked; the job itself goes on in the worker. */
  unreachable: boolean;
}

/** The job ended without a result. */
export class JobStopped extends Error {
  cancelled: boolean;
  constructor(job: Pick<Run, 'status' | 'error'>) {
    super(job.error || (job.status === 'cancelled' ? 'Cancelled' : 'The job failed without giving a reason'));
    this.cancelled = job.status === 'cancelled';
  }
}

const pause = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/** Follow a job to its end. An API that is briefly unreachable does not end it, because the job
 *  runs in the worker; a refusal (such as an unknown job) does. */
export async function followJob(id: string, onUpdate: (update: JobUpdate) => void,
  { read = (job: string) => api<Run>(`/jobs/${job}`), wait = pause }: { read?: (id: string) => Promise<Run>; wait?: (ms: number) => Promise<void> } = {}): Promise<Run> {
  let failures = 0, last: JobUpdate = { running: false, label: null, progress: null, unreachable: false };
  for (;;) {
    let job: Run | null = null;
    try { job = await read(id); } catch (error) { if (!isTransient(error)) throw error; }
    if (job) {
      failures = 0;
      if (job.status === 'completed') return job;
      if (['failed', 'cancelled', 'interrupted'].includes(job.status)) throw new JobStopped(job);
      const running = job.status === 'running';
      last = { running, label: job.progress?.label ?? null, progress: running ? job.progress?.percent ?? null : null, unreachable: false };
    } else {
      failures++;
      last = { ...last, unreachable: true };
    }
    onUpdate(last);
    await wait(failures ? Math.min(1000 * 2 ** failures, 8000) : 700);
  }
}
