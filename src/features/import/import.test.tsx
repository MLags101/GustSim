import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ApiError } from '../../api/client';
import { queryClient } from '../../api/queries';
import { ImportTray } from './ImportTray';
import { followJob, unitsForFile, useImports } from './importStore';

const now = () => Promise.resolve();

describe('model imports', () => {
  beforeEach(() => { useImports.setState({ tasks: [] }); queryClient.clear(); window.location.hash = ''; });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('sends glTF in metres whatever is chosen for mesh files', () => {
    expect(['a.glb', 'A.GLTF', 'a.stl', 'gltf.obj'].map((name) => unitsForFile(name, 'mm'))).toEqual(['m', 'm', 'mm', 'mm']);
  });
  it('keeps following a job through an API restart', async () => {
    const replies: (() => any)[] = [() => ({ status: 'queued' }), () => { throw new TypeError('Failed to fetch'); }, () => { throw new ApiError(502, 'bad gateway'); },
      () => ({ status: 'running', progress: { percent: 40 } }), () => ({ status: 'completed', result: { geometry_id: 'g' } })];
    const seen: any[] = [];
    const job = await followJob('j', (change) => seen.push(change), { read: async () => replies.shift()!(), wait: now });
    expect(job.result.geometry_id).toBe('g');
    expect(seen.map((s) => s.unreachable)).toEqual([false, true, true, false]);
    expect(seen.at(-1)).toMatchObject({ stage: 'converting', progress: 40 });
  });
  it('stops at a refusal or a failed job', async () => {
    await expect(followJob('j', () => undefined, { read: async () => { throw new ApiError(404, 'Unknown job'); }, wait: now })).rejects.toThrow('Unknown job');
    await expect(followJob('j', () => undefined, { read: async () => ({ status: 'failed', error: 'Not a STEP file' }) as any, wait: now })).rejects.toThrow('Not a STEP file');
  });
  it('waits for the user to open a finished import', async () => {
    const sent: [string, any][] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit = {}) => {
      sent.push([url, options.body]);
      const body = url.endsWith('/capabilities') ? { features: { async_import: true } } : url.endsWith('/import-jobs') ? { id: 'j' } : url.endsWith('/jobs/j') ? { status: 'completed', result: { geometry_id: 'g' } } : { id: 'p' };
      return new Response(JSON.stringify(body), { status: 200 });
    }));
    render(<ImportTray />);
    await useImports.getState().start(new File(['x'], 'plane.glb'), 'mm');
    expect(sent.find(([url]) => url.endsWith('/import-jobs'))![1].get('units')).toBe('m');
    expect(sent.some(([url]) => url.endsWith('/projects'))).toBe(false);
    await userEvent.click(await screen.findByRole('button', { name: /Open/ }));
    expect(JSON.parse(sent.find(([url]) => url.endsWith('/projects'))![1])).toMatchObject({ name: 'plane', workspace: { geometry_id: 'g' } });
    expect(useImports.getState().tasks).toEqual([]);
  });
  it('keeps the reason of a failed import on screen', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (url.endsWith('/capabilities') ? new Response(JSON.stringify({ features: { async_import: false } })) : new Response(JSON.stringify({ detail: 'The file has no surfaces' }), { status: 422 }))));
    render(<ImportTray />);
    await useImports.getState().start(new File(['x'], 'plane.stl'), 'mm');
    expect(await screen.findByText('The file has no surfaces')).toBeInTheDocument();
  });
});
