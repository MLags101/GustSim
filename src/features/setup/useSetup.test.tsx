import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { model } from '../../test/model';
import { TETRAHEDRON } from '../../test/scene.fixture';
import { defaultIntent, useSetup } from './useSetup';

const geometry = model('g', ['hull']);
/** A small stand-in for the API: it keeps the draft and answers previews with the asked speed. */
function server() {
  const state = { project: { id: 'p', name: 'Draft', updated: 0, workspace: { version: 2, geometry_id: 'g', intent: defaultIntent(geometry), overrides: {} } as any }, launched: [] as any[], saveError: 0, hold: null as Promise<void> | null };
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit = {}) => {
    const body = options.body ? JSON.parse(String(options.body)) : null, path = url.replace('/api', '');
    if (path === '/projects/p' && options.method === 'PUT') { if (state.saveError) return reply({ detail: 'Workspace is too large' }, state.saveError); state.project = { ...state.project, ...body }; return reply(state.project); }
    if (path === '/projects/p') return reply(state.project);
    if (path === '/geometry/g') return reply(geometry);
    if (path === '/geometry/g/scene.bin') return new Response(Uint8Array.from(atob(TETRAHEDRON), (c) => c.charCodeAt(0)));
    if (path === '/presets/preview') {
      if (state.hold) await state.hold;
      return reply({ spec: { geometry_id: 'g', name: 'x', flow: { speed: body.speed }, domain: {}, references: {}, solver: {}, mesh: {}, elements: {}, use_case: { kind: 'aerodynamics', force_patches: ['hull'] } }, report: {}, review: [] });
    }
    if (path === '/validate') return reply({ valid: true, errors: [], findings: [], configuration_id: `c${body.flow.speed}` });
    if (path === '/simulations') { state.launched.push(body); return reply({ id: 's' }); }
    if (path === '/mesh/estimate') return reply({ tiers: [], current: {} });
    if (path === '/health') return reply({ worker: { lanes: {} } });
    return reply({ physics: {}, features: {} });
  }));
  return state;
}

describe('the setup draft', () => {
  let client: QueryClient;
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  beforeEach(() => { client = new QueryClient({ defaultOptions: { queries: { retry: false } } }); });
  afterEach(() => { vi.unstubAllGlobals(); });
  const open = () => renderHook(() => useSetup('p'), { wrapper });

  it('reopens with the last edit, not with the draft that was first loaded', async () => {
    const api = server();
    const first = open();
    await waitFor(() => expect(first.result.current.intent).toBeTruthy());
    act(() => first.result.current.setIntent({ speed: 77 }));
    first.unmount(); // Before the autosave delay has passed.
    const second = open();
    await waitFor(() => expect(second.result.current.intent?.speed).toBe(77));
    await waitFor(() => expect(api.project.workspace.intent.speed).toBe(77));
  });
  it('does not launch or confirm while the checks describe earlier inputs', async () => {
    const api = server();
    const { result } = open();
    await waitFor(() => expect(result.current.settled).toBe(true), { timeout: 4000 });
    let release = () => undefined as void;
    api.hold = new Promise((resolve) => { release = resolve; });
    act(() => result.current.setIntent({ speed: 55 }));
    expect(result.current).toMatchObject({ settled: false, updating: true, confirmable: false });
    await expect(result.current.launch()).rejects.toThrow(/still being checked/);
    await act(() => new Promise((resolve) => { setTimeout(resolve, 900); }));
    // The old report is still on screen, and still not usable.
    expect(result.current.report?.configuration_id).toBe('c20');
    await expect(result.current.launch()).rejects.toThrow(/still being checked/);
    release();
    await waitFor(() => expect(result.current.settled).toBe(true), { timeout: 4000 });
    await act(async () => { await result.current.launch(); });
    expect(api.launched).toHaveLength(1);
    expect(api.launched[0]).toMatchObject({ spec: { flow: { speed: 55 } }, acknowledged: 'c55' });
  });
  it('keeps the other confirmation available while one is being recorded', async () => {
    server();
    const { result } = open();
    await waitFor(() => expect(result.current.settled).toBe(true), { timeout: 4000 });
    act(() => result.current.attest({ dims: true }));
    expect(result.current).toMatchObject({ settled: false, confirmable: true });
    act(() => result.current.attest({ refs: true }));
    expect(result.current.attested).toMatchObject({ dims: true, refs: true });
  });
  it('reports a draft that could not be saved', async () => {
    const api = server();
    api.saveError = 422;
    const { result } = open();
    await waitFor(() => expect(result.current.saveState).toEqual({ status: 'error', error: 'Workspace is too large' }), { timeout: 4000 });
  });
});
