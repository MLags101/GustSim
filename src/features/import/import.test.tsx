import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { queryClient } from '../../api/queries';
import { FakeUpload } from '../../test/upload';
import { ImportTray } from './ImportTray';
import { importRules, refuseFile, unitsForFile, useImports } from './importStore';

const file = (name = 'plane.step') => new File(['x'], name);
const tasks = () => useImports.getState().tasks;
const only = () => tasks()[0];
const stored = () => Object.keys(localStorage).filter((k) => k.startsWith('gustsim.import.')).map((k) => JSON.parse(localStorage.getItem(k)!));

/** The JSON side of the API; uploads go through FakeUpload. */
function server(jobs: Record<string, any> = {}, asyncImport = true) {
  const posted: string[] = [], bodies: Record<string, any> = {};
  vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit = {}) => {
    const path = url.replace('/api', '');
    if (options.method === 'POST') { posted.push(path); bodies[path] = JSON.parse(String(options.body)); }
    const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (path === '/capabilities') return reply({ features: { async_import: asyncImport, max_upload_mb: 2048, formats: ['step', 'glb', 'stl'] } });
    if (path === '/projects') return reply({ id: 'p' });
    const cancel = /^\/runs\/(\w+)\/cancel$/.exec(path);
    if (cancel) { jobs[cancel[1]] = { status: 'cancelled' }; return reply({}); }
    if (/\/retry$/.test(path)) { jobs.again ??= { status: 'running', progress: { percent: 5, label: 'Reading' } }; return reply({ id: 'again' }); }
    const job = jobs[path.replace('/jobs/', '')];
    return job ? reply(job) : reply({ detail: 'Unknown job' }, 404);
  }));
  return { posted, bodies, jobs };
}

describe('model imports', () => {
  beforeEach(() => { useImports.setState({ tasks: [] }); queryClient.clear(); localStorage.clear(); window.location.hash = ''; FakeUpload.install(); });
  afterEach(() => { vi.unstubAllGlobals(); });
  const upload = async (n = 1) => { await waitFor(() => expect(FakeUpload.sent).toHaveLength(n)); return FakeUpload.sent[n - 1]; };

  it('sends glTF in metres whatever is chosen for mesh files', () => {
    expect(['a.glb', 'A.GLTF', 'a.stl', 'gltf.obj'].map((name) => unitsForFile(name, 'auto'))).toEqual(['m', 'm', 'auto', 'auto']);
  });
  it('takes formats and the size limit from the server', () => {
    const rules = importRules({ features: { formats: ['step', 'stp', 'ply'], max_upload_mb: 1536 } } as any);
    expect(rules).toMatchObject({ accept: '.step,.stp,.ply', formatText: 'STEP, PLY', limitText: '1.5 GB' });
    expect(refuseFile({ name: 'a.STP', size: 1536 * 1024 * 1024 }, rules)).toBeNull();
    expect(refuseFile({ name: 'a.stp', size: 1536 * 1024 * 1024 + 1 }, rules)).toMatch(/1.5 GB limit/);
    expect(refuseFile({ name: 'a.stl', size: 1 }, rules)).toMatch(/not supported/);
    expect(refuseFile({ name: 'a.ply', size: 0 }, rules)).toMatch(/empty/);
  });
  it('shows the uploaded share, then the worker\'s step, and waits for the user to open the model', async () => {
    const api = server({ j: { status: 'running', progress: { percent: 40, label: 'Part 2 of 5: Wing' } } });
    render(<ImportTray />);
    const done = useImports.getState().start([file('plane.glb')], 'auto');
    const request = await upload();
    expect(request.url).toBe('/api/geometry/import-jobs');
    expect(request.form!.get('units')).toBe('m');
    request.progress(0.37);
    expect(await screen.findByText(/37 %/)).toBeInTheDocument();
    request.answer({ id: 'j' });
    expect(await screen.findByText(/Part 2 of 5: Wing · 40 %/)).toBeInTheDocument();
    api.jobs.j = { status: 'completed', result: { geometry_id: 'g', warnings: ['Bolt was not imported'] } };
    await done;
    expect(await screen.findByText('Bolt was not imported')).toBeInTheDocument();
    expect(api.posted).toEqual([]);
    await userEvent.click(screen.getByRole('button', { name: /Open/ }));
    expect(api.bodies['/projects']).toMatchObject({ name: 'plane', workspace: { geometry_id: 'g' } });
    expect(tasks()).toEqual([]);
    expect(stored()).toEqual([]);
  });
  it('uploads several files one after the other, and one refused file stops nothing', async () => {
    server({ a: { status: 'completed', result: { geometry_id: 'ga' } }, b: { status: 'completed', result: { geometry_id: 'gb' } } });
    const done = useImports.getState().start([file('a.step'), file('notes.txt'), file('b.step')], 'auto');
    (await upload(1)).answer({ id: 'a' });
    (await upload(2)).answer({ id: 'b' });
    await done;
    expect(tasks().map((t) => [t.filename, t.stage])).toEqual([['a.step', 'ready'], ['notes.txt', 'failed'], ['b.step', 'ready']]);
  });
  it('aborts an upload on Cancel and sends the file again on Retry', async () => {
    const api = server({ j: { status: 'completed', result: { geometry_id: 'g' } } });
    const done = useImports.getState().start([file()], 'auto');
    const request = await upload();
    request.progress(0.5);
    await useImports.getState().cancel(only().id);
    await done;
    expect(request.aborted).toBe(true);
    expect(only()).toMatchObject({ stage: 'cancelled', retryable: true });
    expect(api.posted).toEqual([]);
    const again = useImports.getState().retry(only().id);
    (await upload(2)).answer({ id: 'j' });
    await again;
    expect(only()).toMatchObject({ stage: 'ready', geometryId: 'g' });
  });
  it('cancels the job when Cancel comes after the last byte', async () => {
    const api = server({ j: { status: 'queued' } });
    const done = useImports.getState().start([file()], 'auto');
    const request = await upload();
    request.progress(1);
    await useImports.getState().cancel(only().id);
    expect(request.aborted).toBe(false);
    request.answer({ id: 'j' });
    await done;
    expect(api.posted).toEqual(['/runs/j/cancel']);
    expect(only().stage).toBe('cancelled');
  });
  it('keeps the reason of a failed job on screen and retries it without the file', async () => {
    const api = server({ j: { status: 'failed', error: 'Open CASCADE could not read this STEP file' }, again: { status: 'completed', result: { geometry_id: 'g' } } });
    render(<ImportTray />);
    const done = useImports.getState().start([file()], 'auto');
    (await upload()).answer({ id: 'j' });
    await done;
    expect(await screen.findByRole('alert')).toHaveTextContent('Open CASCADE could not read this STEP file');
    await userEvent.click(screen.getByRole('button', { name: /again/ }));
    await waitFor(() => expect(only()).toMatchObject({ stage: 'ready', geometryId: 'g', jobId: 'again' }));
    expect(api.posted).toEqual(['/runs/j/retry']);
    expect(FakeUpload.sent).toHaveLength(1);
  });
  it('keeps a failed upload retryable, with the server\'s reason', async () => {
    server({}, false);
    const done = useImports.getState().start([file('plane.stl')], 'mm');
    (await upload()).answer({ detail: 'The file has no surfaces' }, 422);
    await done;
    expect(only()).toMatchObject({ stage: 'failed', error: 'The file has no surfaces', retryable: true });
    expect(FakeUpload.sent[0].url).toBe('/api/geometry/import');
  });
  it('picks up running imports after a reload', async () => {
    const api = server({ j: { status: 'running', progress: { percent: 10, label: 'Reading' } } });
    void useImports.getState().start([file()], 'auto');
    (await upload()).answer({ id: 'j' });
    await waitFor(() => expect(only().stage).toBe('converting'));
    expect(stored()).toEqual([expect.objectContaining({ jobId: 'j', filename: 'plane.step' })]);
    const entries = { ...localStorage };
    useImports.setState({ tasks: [] }); // a new page load: only the storage is left
    localStorage.clear();
    for (const [k, v] of Object.entries(entries)) localStorage.setItem(k, v as string);
    api.jobs.j = { status: 'completed', result: { geometry_id: 'g' } };
    await useImports.getState().restore();
    expect(tasks()).toEqual([expect.objectContaining({ stage: 'ready', geometryId: 'g', filename: 'plane.step' })]);
    await useImports.getState().restore();
    expect(tasks()).toHaveLength(1);
  });
  it('does not offer Retry for a job the server no longer knows', async () => {
    localStorage.setItem('gustsim.import.x', JSON.stringify({ id: 'x', filename: 'old.step', units: 'auto', stage: 'converting', jobId: 'gone', retryable: true }));
    localStorage.setItem('gustsim.import.y', 'not json');
    server();
    await useImports.getState().restore();
    expect(tasks()).toEqual([expect.objectContaining({ id: 'x', stage: 'failed', retryable: false })]);
    expect(localStorage.getItem('gustsim.import.x')).toBeNull();
  });
});
