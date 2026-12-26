import { describe, expect, it } from 'vitest';
import { ApiError } from './client';
import { JobStopped, followJob, type JobUpdate } from './jobs';

const wait = () => Promise.resolve();

describe('following a job', () => {
  it('survives an API restart and reports the worker\'s own progress', async () => {
    const replies: (() => any)[] = [() => ({ status: 'queued', progress: { percent: 0, label: 'Queued' } }), () => { throw new TypeError('Failed to fetch'); }, () => { throw new ApiError(502, 'bad gateway'); },
      () => ({ status: 'running', progress: { percent: 40, label: 'Part 2 of 5: Wing' } }), () => ({ status: 'completed', result: { geometry_id: 'g' } })];
    const seen: JobUpdate[] = [];
    const job = await followJob('j', (now) => seen.push(now), { read: async () => replies.shift()!(), wait });
    expect(job.result.geometry_id).toBe('g');
    expect(seen.map((s) => s.unreachable)).toEqual([false, true, true, false]);
    expect(seen[0].progress).toBeNull();
    expect(seen.at(-1)).toEqual({ running: true, label: 'Part 2 of 5: Wing', progress: 40, unreachable: false });
  });
  it('stops at a refusal, a failure and a cancellation', async () => {
    const end = (read: () => any) => followJob('j', () => undefined, { read: async () => read(), wait }).catch((e) => e);
    expect(await end(() => { throw new ApiError(404, 'Unknown job'); })).toMatchObject({ status: 404 });
    expect(await end(() => ({ status: 'failed', error: 'Not a STEP file' }))).toMatchObject({ message: 'Not a STEP file', cancelled: false });
    const cancelled = await end(() => ({ status: 'cancelled' }));
    expect(cancelled).toBeInstanceOf(JobStopped);
    expect(cancelled.cancelled).toBe(true);
  });
});
