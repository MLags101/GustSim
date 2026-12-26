import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { queryClient } from '../../api/queries';
import { model } from '../../test/model';
import { usePreparation, usePreparations } from './preparation';

const after = model('b', ['hull'], { parent_id: 'a' });
function server(asyncImport = true) {
  const state = { job: { status: 'running', progress: { percent: 30, label: 'Rebuilding Wing' } } as any, posted: [] as [string, any][] };
  vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit = {}) => {
    const path = url.replace('/api', ''), reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (options.method === 'POST') state.posted.push([path, JSON.parse(String(options.body))]);
    if (path === '/capabilities') return reply({ features: { async_import: asyncImport } });
    if (path === '/geometry/a/prepare-jobs') return reply({ id: 'j' });
    if (path === '/geometry/a/prepare' || path === '/geometry/b') return reply(after);
    if (path === '/runs/j/cancel') { state.job = { status: 'cancelled' }; return reply({}); }
    return path === '/jobs/j' ? reply(state.job) : reply({ detail: 'Not found' }, 404);
  }));
  return state;
}
const finished = { status: 'completed', result: { geometry_id: 'b' } };

describe('preparing a geometry revision', () => {
  beforeEach(() => { usePreparations.setState({ byKey: {} }); queryClient.clear(); });
  afterEach(() => { vi.unstubAllGlobals(); });
  const open = (geometryId = 'a', project = 'p') => { const used = vi.fn(); return { used, ...renderHook((id: string) => usePreparation(project, id, used), { initialProps: geometryId }) }; };

  it('shows the worker\'s step and offers the result only on the model and draft it was made from', async () => {
    const api = server(), { result, used, rerender } = open();
    act(() => result.current.prepare({ auto: true }, { title: 'Fixing' }));
    await waitFor(() => expect(result.current.preparation).toMatchObject({ label: 'Rebuilding Wing', progress: 30 }));
    act(() => result.current.prepare({ repair: true }, { title: 'A second click' }));
    api.job = finished;
    await waitFor(() => expect(result.current.preparation?.stage).toBe('ready'), { timeout: 3000 });
    expect(api.posted).toEqual([['/geometry/a/prepare-jobs', { auto: true }]]);
    expect(result.current.preparation).toMatchObject({ title: 'Fixing', result: { id: 'b' } });
    expect(used).not.toHaveBeenCalled();
    expect(open('a', 'other draft').result.current.preparation).toBeUndefined();
    rerender('b');
    expect(result.current.preparation).toBeUndefined();
  });
  it('uses a result directly when that was asked for, and only once', async () => {
    const api = server(); api.job = finished;
    const { result, used } = open();
    act(() => result.current.prepare({ keep_patches: ['hull'] }, { title: 'Leaving parts out', adopt: true }));
    await waitFor(() => expect(used).toHaveBeenCalledTimes(1));
    expect(used.mock.calls[0][0].id).toBe('b');
    expect(result.current.preparation).toBeUndefined();
  });
  it('cancels quietly and explains a failure', async () => {
    const api = server(), { result } = open();
    act(() => result.current.prepare({ wrap: true }, { title: 'Wrapping' }));
    await waitFor(() => expect(result.current.preparation?.jobId).toBe('j'));
    act(() => result.current.cancel());
    await waitFor(() => expect(result.current.preparation).toBeUndefined(), { timeout: 3000 });
    api.job = { status: 'failed', error: 'Wrapping leaked through an opening' };
    act(() => result.current.prepare({ wrap: true }, { title: 'Wrapping' }));
    await waitFor(() => expect(result.current.preparation).toMatchObject({ stage: 'failed', error: 'Wrapping leaked through an opening' }));
  });
  it('works in the request without a CAD worker', async () => {
    const api = server(false), { result } = open();
    act(() => result.current.prepare({ auto: true }, { title: 'Fixing' }));
    await waitFor(() => expect(result.current.preparation).toMatchObject({ stage: 'ready', result: { id: 'b' } }));
    expect(api.posted.map(([path]) => path)).toEqual(['/geometry/a/prepare']);
  });
});
