import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ArrayInfo, CameraPreset, Manifest } from '../../api/types';
import { SI } from '../../lib/units';
import { usePreferences } from '../../state/preferences';
import { VideoDialog } from './VideoDialog';
import { axes, colouring, fields, fileName, kinds, obstacle, subjects, videoFrom, withKind, type Video, type VideoView } from './videos';

const array = (name: string, change: Partial<ArrayInfo> = {}): ArrayInfo => ({ name, association: 'point', components: 1, range: [0, 40], unit: 'm/s', ...change }) as ArrayInfo;
const surface = { id: 'surface', kind: 'surface', url: 's', arrays: [array('Cp', { unit: '1', range: [-3, 1], default_range: [-1, 1] }), array('Cp', { association: 'cell', unit: '1' }), array('part_index', { categorical: true }), array('U', { components: 3 })] };
const stack = (axis: string, count = 5) => ({ id: `sections_${axis}`, kind: 'section_stack', axis, arrays: [array('Cpt', { unit: '1' }), array('U_mag', { default_range: [0, 30] })], items: Array.from({ length: count }, (_, index) => ({ index })) });
const lines = (id: string, orientation: string) => ({ id, kind: 'streamlines', orientation, url: 'l', arrays: [array('U_mag'), array('SeedIds')] });
const moving = { id: 'animation_y', kind: 'animation', url: 'a', arrays: [], frames: { array: 'U_mag', range: [0, 25], unit: 'm/s' } };
const presets = { iso: { position: [9, 9, 9], focal_point: [0, 0, 0], view_up: [0, 0, 1] }, front: { position: [-9, 0, 0], focal_point: [0, 0, 0], view_up: [0, 0, 1] } };
const manifest = (...layers: unknown[]) => ({ layers: [surface, ...layers], camera_presets: presets }) as unknown as Manifest;
const steady = manifest(stack('x'), stack('z'), stack('y', 1), lines('lines_1', 'horizontal'), lines('lines_2', 'horizontal'), lines('lines_3', 'vertical'));
const view = (change: Partial<VideoView> = {}): VideoView => ({ kind: 'slice_sweep', axis: 'z', colours: {}, ...change });

describe('what a video can show', () => {
  it('offers only the kinds that the result has, with a reason for the others', () => {
    expect(kinds(steady).map((k) => !k.reason)).toEqual([true, true, false]);
    expect(kinds(manifest(moving)).map((k) => k.reason)).toEqual(['This result has no slices.', undefined, undefined]);
    // One slice does not move.
    expect(axes(steady)).toEqual(['x', 'z']);
  });
  it('names the subjects of a fly-around and of an animation', () => {
    expect(subjects(steady, 'orbit').map((s) => s.label)).toEqual(['Model surface', 'All horizontal streamlines', 'Streamlines · horizontal plane 1', 'Streamlines · horizontal plane 2', 'Streamlines · vertical plane 1']);
    expect(subjects(manifest(moving), 'orbit').map((s) => s.value)).toEqual(['surface']);
    expect(subjects(manifest(moving), 'animation')).toEqual([{ value: 'animation_y', label: 'Section' }]);
  });
  it('lists each scalar field once, without the ones that only mark things', () => {
    expect(fields(steady, { kind: 'orbit', layer: 'surface' }).map((a) => a.name)).toEqual(['Cp']);
    expect(fields(steady, { kind: 'orbit', layer: 'streamlines' }).map((a) => a.name)).toEqual(['U_mag']);
    expect(fields(steady, { kind: 'slice_sweep', axis: 'x' }).map((a) => a.name)).toEqual(['Cpt', 'U_mag']);
    expect(fields(manifest(moving), { kind: 'animation', layer: 'animation_y' })).toMatchObject([{ name: 'U_mag', unit: 'm/s', range: [0, 25] }]);
  });
});

describe('the colours of a video', () => {
  it('keeps the legend of the 3D view for the same field only', () => {
    const now = view({ colours: { section: { field: 'U_mag', range: [5, 12] } } }), request = { kind: 'slice_sweep', axis: 'x' } as const;
    expect(colouring(steady, now, request)).toEqual({ field: 'U_mag', range: [5, 12] });
    expect(colouring(steady, now, request, 'Cpt')).toEqual({ field: 'Cpt', range: [0, 40] });
  });
  it('uses the recommended range before the full one', () => {
    expect(colouring(steady, view(), { kind: 'slice_sweep', axis: 'x' })).toEqual({ field: 'U_mag', range: [0, 30] });
    expect(colouring(steady, view(), { kind: 'orbit', layer: 'surface' })).toEqual({ field: 'Cp', range: [-1, 1] });
  });
});

describe('a new video', () => {
  it('starts from what is on screen', () => {
    expect(videoFrom(steady, view())).toMatchObject({ kind: 'slice_sweep', axis: 'z', field: 'U_mag', seconds: 8, size: '720p' });
    expect(videoFrom(steady, view({ axis: 'y' }))).toMatchObject({ axis: 'x' });
    expect(videoFrom(manifest(), view())).toMatchObject({ kind: 'orbit', layer: 'surface', field: 'Cp' });
  });
  it('drops the settings that another kind cannot use', () => {
    const next = withKind(steady, view({ layer: 'streamlines' }), { ...videoFrom(steady, view()), seconds: 12, size: '1080p' }, 'orbit');
    expect(next).toMatchObject({ kind: 'orbit', layer: 'streamlines', field: 'U_mag', seconds: 12, size: '1080p' });
    expect(next).not.toHaveProperty('axis');
  });
  it('says what is wrong with its settings', () => {
    expect(obstacle({ kind: 'orbit', range: [2, 2] })).toMatch(/above the lowest/);
    expect(obstacle({ kind: 'orbit', seconds: 3 })).toMatch(/4 to 20/);
    expect(obstacle({ kind: 'orbit', seconds: 20, range: [0, 1] })).toBeNull();
  });
  it('gets a file name without characters that systems refuse', () => {
    expect(fileName('Wing: 5°/AoA ', { kind: 'slice_sweep' } as Video)).toBe('Wing-5-AoA-slice-sweep.mp4');
    expect(fileName('機体', { kind: 'orbit' } as Video)).toBe('gustsim-orbit.mp4');
  });
});

describe('the video window', () => {
  const now: CameraPreset = { position: [1, 2, 3], focal_point: [0, 0, 0], view_up: [0, 0, 1] };
  const video = (id: string, change: Partial<Video>): Video => ({ id, kind: 'orbit', status: 'completed', created: 1, url: null, bytes: null, error: null, settings: { kind: 'orbit', field: 'Cp', seconds: 8, size: '720p' }, ...change });
  let sent: any[] = [], list: () => Response;
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const open = (change: Partial<VideoView> = {}) => render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <VideoDialog run={{ id: 'r', spec: { name: 'Wing' } } as any} manifest={steady} view={view(change)} camera={now} onClose={() => {}} /></QueryClientProvider>);
  const make = async () => { await userEvent.click(screen.getByRole('button', { name: 'Make the video' })); await waitFor(() => expect(sent).not.toHaveLength(0)); return sent.pop(); };
  beforeEach(() => {
    sent = []; list = () => answer([]);
    usePreferences.setState({ units: { ...SI, speed: 'km/h' } });
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') { sent.push(String(url).endsWith('/cancel') ? url : JSON.parse(String(init.body))); return answer({ id: 'new', status: 'queued' }); }
      return String(url).includes('/videos') ? list() : String(url).includes('/jobs/') ? answer({ id: 'b', status: 'running', progress: { percent: 40, label: 'Drawing frame 48 of 120' } }) : answer({});
    }));
  });
  afterEach(() => { vi.unstubAllGlobals(); usePreferences.setState({ units: SI }); });

  it('lets the server frame a slice sweep, and starts a fly-around from the 3D view', async () => {
    open();
    expect(await make()).not.toHaveProperty('camera');
    await userEvent.selectOptions(screen.getByLabelText('Camera'), 'As in the 3D view now');
    expect(await make()).toMatchObject({ kind: 'slice_sweep', axis: 'z', camera: now });
    await userEvent.selectOptions(screen.getByLabelText('Camera'), 'Fit automatically');
    await userEvent.click(screen.getByRole('radio', { name: 'Fly-around' }));
    expect(await make()).toMatchObject({ kind: 'orbit', layer: 'surface', camera: now });
    await userEvent.selectOptions(screen.getByLabelText('Camera at the start'), 'Front');
    expect(await make()).toMatchObject({ camera: presets.front });
  });
  it('shows the colour limits in the chosen unit and sends SI', async () => {
    open({ colours: { section: { field: 'U_mag', range: [0, 20] } } });
    const high = screen.getByLabelText('Highest colour · km/h') as HTMLInputElement;
    expect(Number(high.value)).toBeCloseTo(72);
    await userEvent.clear(high); await userEvent.type(high, '36');
    expect((await make()).range).toEqual([0, expect.closeTo(10, 9)]);
    await userEvent.clear(high); await userEvent.type(high, '-1');
    expect(screen.getByRole('alert')).toHaveTextContent('above the lowest');
    expect(screen.getByRole('button', { name: 'Make the video' })).toBeDisabled();
  });
  it('shows each video with its progress, file or problem', async () => {
    list = () => answer([video('a', { url: '/api/runs/r/files/results/videos/a.mp4', bytes: 2_400_000 }), video('b', { status: 'running' }), video('c', { status: 'failed', error: 'The encoder stopped.' })]);
    open();
    const [ready, active, failed] = await within(screen.getByRole('region', { name: 'Videos of this result' })).findAllByRole('listitem');
    expect(within(ready).getByRole('link', { name: '2.4 MB' })).toHaveAttribute('download', 'Wing-orbit.mp4');
    expect(await within(active).findByText('Drawing frame 48 of 120')).toBeInTheDocument();
    expect(within(failed).getByText('The encoder stopped.')).toBeInTheDocument();
    await userEvent.click(within(active).getByRole('button', { name: 'Cancel' }));
    expect(sent).toEqual([expect.stringContaining('/runs/b/cancel')]);
  });
  it('says when the server is too old for videos', async () => {
    list = () => answer({ detail: 'Not Found' }, 404);
    open();
    expect(await screen.findByText(/cannot make videos/)).toBeInTheDocument();
  });
});
