import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { boundsChanged } from '../../viewer/bounds';
import { meshOwner, resultsNote } from '../simulation/status';
import { defaultFlowState, useFlowStore } from './FlowTab';
import { ElementsTab, hasElements } from './OtherTabs';

const simulation = (change: Record<string, unknown>) => ({ id: 's', status: 'completed', stage: 'completed', stages: [], plan: {}, error: null, ...change }) as any;

describe('results of an unfinished simulation', () => {
  it('says that a package failed, and offers to build it again', () => {
    expect(resultsNote(simulation({ status: 'failed', stage: 'package', error: 'pvbatch stopped' }))).toMatchObject({ tone: 'bad', action: 'package', text: expect.stringContaining('pvbatch stopped') });
    expect(resultsNote(simulation({ status: 'postprocessing', stage: 'package' }))).toMatchObject({ tone: 'progress', text: expect.stringContaining('still being built') });
    expect(resultsNote(simulation({ status: 'failed', stage: 'mesh' }))).toMatchObject({ tone: 'bad', action: 'run' });
    expect(resultsNote(simulation({ status: 'awaiting_review', stage: 'review' }))).toMatchObject({ action: 'run' });
    expect(resultsNote(simulation({}))).toBeNull();
  });
  it('finds the batch member that owns a shared mesh', () => {
    expect(meshOwner(simulation({ batch: { mesh_from: 'o' } }))).toBe('o');
    expect(meshOwner(simulation({ batch: { mesh_from: 'o' }, stages: [{ kind: 'mesh' }] }))).toBeNull();
    expect(meshOwner(simulation({ batch: { mesh_from: null } }))).toBeNull();
  });
});

describe('flow view settings', () => {
  it('merges two changes made from the same render', () => {
    const { change } = useFlowStore.getState(), initial = defaultFlowState(null);
    change('r', { sectionIndex: 4 }, initial);
    change('r', { friction: true }, initial);
    expect(useFlowStore.getState().byRun.r).toMatchObject({ sectionIndex: 4, friction: true, volume: 'none' });
  });
  it('frames the camera again only when the model changes size or place', () => {
    const box = [0, 4, 0, 2, 0, 1];
    expect(boundsChanged(null, box)).toBe(false);
    expect(boundsChanged(box, [0, 4.01, 0, 2, 0, 1])).toBe(false);
    expect(boundsChanged(box, box.map((v) => v / 1000))).toBe(true);
    expect(boundsChanged(box, [0, 2, 0, 4, 0, 1])).toBe(true);
  });
});

describe('actuator disk results', () => {
  const run: any = { result: {} };
  const disk = { name: 'motor1', center: [0, 0, 0], axis: [0, 0, 1], diameter_m: 0.5, thrust_n: 12, disk_loading_pa: 61, induced_velocity_m_s: 5, ideal_power_w: 60, basis: 'Commanded thrust; an estimate, not measured' };
  it('shows the elements section for a vehicle that has only disks', () => {
    expect(hasElements({ actuator_disks: [disk] }, run)).toBe(true);
    expect(hasElements({ actuator_disks: [] }, run)).toBe(false);
  });
  it('lists each disk and says where the numbers come from', () => {
    const { rerender } = render(<ElementsTab run={run} data={{ actuator_disks: [disk] }} />);
    expect(screen.getByRole('row', { name: /motor1.*12 N/ })).toBeInTheDocument();
    expect(screen.getByText(/an estimate, not measured/)).toBeInTheDocument();
    expect(screen.queryByText(/Flow through/)).toBeNull();
    rerender(<ElementsTab run={run} data={{ actuator_disks: [{ ...disk, measured_through_flow_m_s: 4.2 }] }} />);
    expect(screen.getByText(/Flow through/)).toBeInTheDocument();
  });
});
