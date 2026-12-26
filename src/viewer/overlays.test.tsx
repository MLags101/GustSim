import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SI } from '../lib/units';
import { usePreferences } from '../state/preferences';
import { dimensionLines } from './DimensionsOverlay';
import { Legend, rangeWith } from './Legend';
import type { View } from './projection';

afterEach(() => { usePreferences.setState({ units: SI }); });

describe('the dimensions of the model', () => {
  const view: View = { position: [6, -9, 5], focal_point: [0, 0, 0], view_up: [0, 0, 1], angle: 30, width: 800, height: 600 }, box = [[-2, -1, -0.5], [2, 1, 0.5]];
  it('stand outside its outline, with the true lengths', () => {
    const lines = dimensionLines(box, view);
    expect(lines.map((l) => [l.axis, l.length])).toEqual([[0, 4], [1, 2], [2, 1]]);
    // Length and width below the middle of the model, the height to its right.
    expect(lines.slice(0, 2).every((l) => (l.from[1] + l.to[1]) / 2 > 300)).toBe(true);
    expect((lines[2].from[0] + lines[2].to[0]) / 2).toBeGreaterThan(400);
  });
  it('leaves out a length that is seen end-on', () => {
    expect(dimensionLines(box, { ...view, position: [0, -30, 0] }).map((l) => l.axis)).toEqual([0, 2]);
  });
});

describe('the ends of the colour scale', () => {
  it('cannot be turned around', () => {
    expect(rangeWith([0, 10], 1, 4)).toEqual([0, 4]);
    expect(rangeWith([0, 10], 0, 10)).toBeNull();
    expect(rangeWith([0, 10], 1, NaN)).toBeNull();
  });
  it('are typed in the shown unit and kept in SI', async () => {
    usePreferences.setState({ units: { ...SI, speed: 'km/h' } });
    const change = vi.fn(), reset = vi.fn();
    render(<Legend colormap="rainbow" range={[0, 20]} label="Velocity" unit="m/s" onRange={change} onReset={reset} />);
    await userEvent.click(screen.getByRole('button', { name: /^Maximum: 72/ }));
    await userEvent.keyboard('36{Enter}');
    expect(change).toHaveBeenCalledExactlyOnceWith([0, expect.closeTo(10, 9)]);
    // Escape, nothing typed and a value below the minimum leave the range as it is.
    for (const keys of ['90{Escape}', '{Enter}', '-5{Enter}']) {
      await userEvent.click(screen.getByRole('button', { name: /^Maximum/ }));
      await userEvent.keyboard(keys);
    }
    expect(change).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: 'Reset' }));
    expect(reset).toHaveBeenCalled();
  });
  it('are only shown when the range is not the reader\'s to choose', () => {
    render(<Legend colormap="rainbow" range={[-1, 1]} label="Pressure (Cp)" unit="1" />);
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText('-1')).toBeInTheDocument();
  });
});
