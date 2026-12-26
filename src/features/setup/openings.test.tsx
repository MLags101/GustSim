import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { Opening, SceneData } from '../../api/types';
import { evidence } from '../../lib/evidence';
import { model, operation } from '../../test/model';
import { describeRevision } from './fixReport';
import { OpenSurfaceChoice, OpeningsList } from './ModelSection';
import { openingCamera, openingOutline } from './openings';
import { reviseWorkspace } from './revision';

const hole = (loop: number | null, width: number, patch: string, change: Partial<Opening> = {}): Opening => ({ loop, center: [4, 1, 0.5], size_m: 1.5 * width, width_m: width, planar: loop !== null, edges: 4, patches: [patch], ...change });
const open = (openings: Opening[], extra = {}) => model('a', ['c1_face_0', 'c1_face_1', 'c2_surface'], {
  parts: [{ id: 'c1', parent_id: null, name: 'Fuselage', patches: ['c1_face_0', 'c1_face_1'] }, { id: 'c2', parent_id: null, name: 'Pod', patches: ['c2_surface'] }],
  diagnostics: { watertight: false, closed: false, open_edges: 4 * openings.length, opening_count: openings.length, openings, open_loops: [{ id: 7, vertices: [0, 1, 2], center: [4, 1, 0.5], normal: [-1, 0, 0] }], ...extra } } as any);
const scene: SceneData = { center: [2, 1, 0.5], patches: [], points: new Float32Array([2, 0, 0, 2, 1, 0, 2, 0, 1]), triangles: new Uint32Array(0), groups: new Int32Array(0) };
const style = { color: [1, 0, 0] as [number, number, number], width: 2 };

describe('openings', () => {
  it('lists sizes and parts, and caps only flat openings with one rim', async () => {
    const geometry = open([hole(7, 0.308, 'c1_face_1'), hole(null, 0.02, 'c2_surface'), hole(9, 0.01, 'c2_surface', { planar: false }), hole(3, 0.004, 'c2_surface')]);
    const select = vi.fn(), cap = vi.fn();
    render(<OpeningsList geometry={geometry} selected={null} onSelect={select} onCap={cap} busy={false} />);
    expect(screen.getAllByRole('listitem')[0]).toHaveTextContent('Fuselage308 mm wide · 462 mm across');
    expect(screen.getAllByRole('checkbox').map((c) => (c as HTMLInputElement).disabled)).toEqual([false, true, true, false]);
    await userEvent.click(screen.getByRole('button', { name: /308 mm/ }));
    expect(select).toHaveBeenCalledWith(0);
    expect(screen.getByRole('button', { name: /Cap selected/ })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Select all 2 flat ones' }));
    await userEvent.click(screen.getAllByRole('checkbox')[0]);
    await userEvent.click(screen.getByRole('button', { name: 'Cap selected openings (1)' }));
    expect(cap).toHaveBeenCalledWith([3]);
  });
  it('shows the widest 20 of many until asked for all', async () => {
    render(<OpeningsList geometry={open(Array.from({ length: 200 }, (_, i) => hole(i, 0.1, 'c1_face_0')), { opening_count: 950 })} selected={null} onSelect={vi.fn()} onCap={vi.fn()} busy={false} />);
    expect(screen.getAllByRole('listitem')).toHaveLength(20);
    await userEvent.click(screen.getByRole('button', { name: 'Show all 200' }));
    expect(screen.getAllByRole('listitem')).toHaveLength(200);
    expect(screen.getByText('The 200 widest of 950 are listed.')).toBeInTheDocument();
  });
  it('looks at an opening from outside the model', () => {
    const camera = openingCamera(open([]), hole(7, 0.2, 'c1_face_1'));
    expect(camera.focal_point).toEqual([4, 1, 0.5]);
    expect(camera.position[0]).toBeGreaterThan(4); // the rim's normal pointed inwards
    // At the centre of the model there is no outside; any finite direction will do.
    expect(openingCamera(open([]), hole(null, 0.2, 'c1_face_1', { center: [2, 1, 0.5] })).position.every(Number.isFinite)).toBe(true);
  });
  it('draws the rim, or a cross where the opening is not one ring', () => {
    const outline = openingOutline(open([hole(7, 0.2, 'c1_face_1'), hole(null, 0.2, 'c2_surface')]), scene, style)!;
    expect([...outline.lines]).toEqual([4, 0, 1, 2, 0, 2, 3, 4, 2, 5, 6, 2, 7, 8]);
    expect(outline.points[9]).toBeCloseTo(4 - 2 - 0.15); // relative to the scene's centre
    expect(openingOutline(open([]), scene, style)).toBeNull();
    expect(openingOutline(open([hole(7, 0.2, 'c1_face_1')]), scene, style, 5)).toBeNull();
  });
});

describe('the choice for an open model', () => {
  it('offers the ways on, and leaving it open only where the solver template allows it', async () => {
    const change = vi.fn(), props = { busy: false, onChange: change, onFix: vi.fn(), onWrap: vi.fn() };
    const { rerender } = render(<OpenSurfaceChoice value={undefined} allowed {...props} />);
    await userEvent.click(screen.getByRole('button', { name: 'Choose: Allow flow inside open parts' }));
    expect(change).toHaveBeenLastCalledWith('flow_through');
    rerender(<OpenSurfaceChoice value="flow_through" allowed {...props} />);
    expect(screen.getByText('The model stays open')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Undo: Allow flow inside open parts' }));
    expect(change).toHaveBeenLastCalledWith(undefined);
    rerender(<OpenSurfaceChoice value={undefined} allowed={false} {...props} />);
    expect(screen.queryByRole('button', { name: /as it is/ })).toBeNull();
    expect(screen.getByRole('button', { name: /Fix automatically/ })).toBeEnabled();
  });
  it('lasts while the model is open', () => {
    const before = open([hole(7, 0.2, 'c1_face_1')]), w = { version: 2 as const, geometry_id: 'a', overrides: { open_surfaces: 'as_is' as const } };
    const next = (closed: boolean) => reviseWorkspace(w, before, { ...before, id: 'b', parent_id: 'a', diagnostics: { watertight: false, closed } }).workspace.overrides;
    expect(next(false)).toMatchObject({ open_surfaces: 'as_is' });
    expect(next(true)).not.toHaveProperty('open_surfaces');
  });
  it('is part of the evidence of a run', () => {
    const block = { geometry: 'simplified', open_surface: true, execution: 'completed', numerical: 'converged', validation: 'pending', physics_maturity: 'core' as const };
    const items = evidence(block);
    expect(items.map((i) => i.value)).toEqual(expect.arrayContaining(['Simplified surface', 'Open surface, meshed as it is']));
    expect(evidence({ ...block, open_surface: false })).toHaveLength(items.length - 1);
  });
});

describe('the before and after comparison', () => {
  const before = open([hole(7, 0.308, 'c1_face_1'), hole(3, 0.004, 'c2_surface')]);
  const after = (steps: any[], change = {}) => model('b', ['x'], { parent_id: 'a', triangles: 5000, auto_fix: steps, operations: [operation({ auto: true })], diagnostics: { watertight: true, closed: true, open_edges: 0, opening_count: 0 }, ...change } as any);
  it('names what was sewn, rebuilt and not rebuilt', () => {
    const report = describeRevision(before, after([{ step: 'clean', removed_triangles: 12 }, { step: 'sew', component: 'Pod', open_edges: [4, 0] }, { step: 'wrap_component', component: 'Fuselage', open_edges: [4, 0] }, { step: 'wrap_component', component: 'Mast', failed: 'it has no inside' }],
      { wrap: { wrap_resolution_m: 0.0078125 }, diagnostics: { watertight: false, closed: false, open_edges: 6, opening_count: 1 } }));
    expect(report.title).toBe('Improved, but still open');
    expect(report.rows).toContainEqual(['Openings', '2', '1']);
    expect(report.done).toEqual(['Removed 12 empty or repeated triangles.', 'Sewed hairline gaps in 1 part: Pod.', 'Rebuilt 1 part as closed surfaces on a 7.81 mm grid: Fuselage. The other parts keep their exact shape.']);
    expect(report.problems).toEqual(['Mast could not be rebuilt: it has no inside']);
  });
  it('says when the whole model became one skin and which parts are gone', () => {
    const report = describeRevision(before, after([], { operations: [operation({ wrap: true })], wrap: { wrap_resolution_m: 0.01, lost_components: ['Bolt'] } }));
    expect(report.done.join()).toMatch(/Wrapped the whole model in one closed surface on a 10 mm grid/);
    expect(report.problems.join()).toMatch(/Bolt.*cannot be reported/);
  });
  it('names the parts whose flat openings were closed', () => {
    const { done } = describeRevision(before, after([{ step: 'cap', component: 'Tube', openings: 2, open_edges: [8, 0] }, { step: 'cap', component: 'Pod', openings: 1, open_edges: [4, 0] }]));
    expect(done).toEqual(['Closed 2 flat openings in Tube.', 'Closed 1 flat opening in Pod.']);
  });
  it('counts caps', () => {
    expect(describeRevision(before, after([], { auto_fix: undefined, operations: [operation({ cap_loops: [7, 3] })] })).done).toEqual(['Capped 2 openings.']);
  });
});
