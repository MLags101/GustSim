import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { queryClient } from '../../api/queries';
import { model } from '../../test/model';
import { leakMarkers } from './MeshPreview';
import { ProgressView } from './ProgressView';

vi.mock('../../viewer/ViewerFrame', () => ({ ViewerFrame: ({ outlines }: any) => <div data-testid="view">{outlines ? outlines[0].lines.length / 9 : 0} markers</div> }));
const leak = { component: 'Fuselage', points: 60, in_fluid: 58, example: [0.4, 0.1, -0.2] as [number, number, number] };

function show(status: 'failed' | 'awaiting_review', check: any) {
  const run = { id: 'm', kind: 'mesh', status: status === 'failed' ? 'failed' : 'completed', stage: 'mesh', result: { mesh_available: true, mesh_summary: { findings: check.status === 'pass' ? [] : [{ code: 'mesh_leak', status: check.status, detail: check.detail }], leak_check: check } } };
  vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(JSON.stringify(url.endsWith('/geometry/g') ? model('g', ['hull']) : url.endsWith('/runs/m') ? run : {}))));
  const simulation: any = { id: 's', project_id: 'p', status, stage: status === 'failed' ? 'mesh' : 'review', stages: [{ id: 'm', kind: 'mesh' }], current_run_id: 'm', geometry: { id: 'g' }, error: check.detail };
  render(<QueryClientProvider client={queryClient}><ProgressView simulation={simulation} /></QueryClientProvider>);
}

describe('the leak check', () => {
  beforeEach(() => { queryClient.clear(); vi.stubGlobal('EventSource', class { addEventListener() {} close() {} }); });
  afterEach(() => { vi.unstubAllGlobals(); });
  it('marks each leak with a cross of the asked size', () => {
    const markers = leakMarkers([leak, { ...leak, example: [1.4, 0.1, -0.2] }], 0.2, [1, 0, 0])!;
    expect(markers.center).toEqual(leak.example);
    expect([...markers.points.slice(0, 6)].map((v) => Number(v.toFixed(6)))).toEqual([-0.1, 0, 0, 0.1, 0, 0]);
    expect(markers.points[18]).toBeCloseTo(0.9);
    expect(leakMarkers([], 1, [1, 0, 0])).toBeNull();
  });
  it('explains a mesh run that leaked and points to the setup, not to another attempt', async () => {
    show('failed', { status: 'fail', detail: 'The mesh leaked', components: [leak], checked: 1 });
    expect(await screen.findByText('Flow got inside the model')).toBeInTheDocument();
    expect(await screen.findByText('1 markers')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Fuselage/ })).toHaveTextContent('0.4 m, 0.1 m, -0.2 m');
    expect(screen.getAllByRole('link', { name: 'Edit setup' })).toHaveLength(1);
    expect(screen.getByRole('button', { name: /Retry/ })).toHaveClass('btn-secondary');
  });
  it('shows the result of the check in the mesh review', async () => {
    show('awaiting_review', { status: 'review', detail: 'Flow enters open parts, as you chose: Fuselage', components: [leak], checked: 1 });
    expect(await screen.findByText('Flow inside 1 part')).toBeInTheDocument();
    expect(screen.getByText('Flow enters open parts, as you chose: Fuselage')).toBeInTheDocument();
  });
  it('says so when nothing leaked', async () => {
    show('awaiting_review', { status: 'pass', detail: '', components: [], checked: 2 });
    expect(await screen.findByText('No flow inside the parts')).toBeInTheDocument();
    expect(screen.getByTestId('view')).toHaveTextContent('0 markers');
  });
});
