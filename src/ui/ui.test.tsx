import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as RadixTooltip from '@radix-ui/react-tooltip';
import { Dialog, EvidenceStrip, NumberField, Pills, QuantityField, Segmented, VectorField } from './index';
import { usePreferences } from '../state/preferences';
import { useState } from 'react';

describe('ui primitives', () => {
  it('shows all four evidence states with pending validation', () => {
    render(<RadixTooltip.Provider><EvidenceStrip block={{ execution: 'completed', numerical: 'review_required', validation: 'experimental_validation_pending', geometry: 'imported' }} /></RadixTooltip.Provider>);
    expect(screen.getByText('Experimental validation')).toBeInTheDocument();
    expect(screen.getByText('Pending')).toBeInTheDocument();
    expect(screen.getByText('Review required')).toBeInTheDocument();
    expect(screen.queryByText(/^Validated$/)).toBeNull();
  });

  it('edits SI values in display units', async () => {
    usePreferences.setState({ units: { ...usePreferences.getState().units, speed: 'km/h' } });
    function Harness() { const [v, setV] = useState(10); return <><QuantityField label="Speed" quantity="speed" value={v} onChange={setV} /><output>{v}</output></>; }
    render(<Harness />);
    const input = screen.getByLabelText('Speed') as HTMLInputElement;
    expect(Number(input.value)).toBeCloseTo(36);
    await userEvent.clear(input);
    await userEvent.type(input, '72');
    expect(Number(screen.getByRole('status', { hidden: true })?.textContent ?? screen.getByText(/^20/).textContent)).toBeCloseTo(20);
  });

  it('keeps the stored value of what is not being typed', async () => {
    usePreferences.setState({ units: { ...usePreferences.getState().units, length: 'in' } });
    const vector = vi.fn(), number = vi.fn(), centre = [0.1, 0.013, -0.053] as [number, number, number];
    render(<><VectorField label="Centre" length value={centre} onChange={vector} /><NumberField label="Width" quantity="length" value={0.0254} min={0} onChange={number} /></>);
    const x = screen.getByLabelText('Centre · in X') as HTMLInputElement;
    await userEvent.clear(x); await userEvent.type(x, '10');
    expect(vector.mock.lastCall![0]).toEqual([expect.closeTo(0.254, 9), centre[1], centre[2]]);
    const width = screen.getByLabelText('Width · in') as HTMLInputElement;
    expect(Number(width.value)).toBeCloseTo(1, 9);
    await userEvent.clear(width); await userEvent.type(width, '2');
    expect(number.mock.lastCall![0]).toBeCloseTo(0.0508, 9);
  });

  it('gives the focus back to what opened a dialog', async () => {
    function Harness() { const [open, setOpen] = useState(false); return <><button onClick={() => setOpen(true)}>Video</button>{open && <Dialog open onOpenChange={setOpen} title="Video"><input aria-label="Length" /></Dialog>}</>; }
    render(<Harness />);
    await userEvent.click(screen.getByRole('button', { name: 'Video' }));
    expect(screen.getByRole('dialog')).toContainElement(document.activeElement as HTMLElement);
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Video' })).toHaveFocus());
  });

  it('segmented control is a radio group', async () => {
    function Harness() { const [v, setV] = useState<'a' | 'b'>('a'); return <Segmented label="Choice" value={v} onChange={setV} options={[{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }]} />; }
    render(<Harness />);
    await userEvent.click(screen.getByRole('radio', { name: 'B' }));
    expect(screen.getByRole('radio', { name: 'B' })).toHaveAttribute('aria-checked', 'true');
  });

  it.each([['Segmented', Segmented], ['Pills', Pills]] as const)('%s is one Tab stop with arrow, Home and End keys', async (_, Group) => {
    function Harness() { const [v, setV] = useState('b'); return <><Group label="Choice" value={v} onChange={setV} options={['a', 'b', 'c', 'd'].map((o) => ({ value: o, label: o, disabled: o === 'c' }))} /><button>after</button></>; }
    render(<Harness />);
    await userEvent.tab();
    const expectAt = (name: string) => { expect(screen.getByRole('radio', { name })).toHaveFocus(); expect(screen.getByRole('radio', { name })).toHaveAttribute('aria-checked', 'true'); };
    expect(screen.getByRole('radio', { name: 'b' })).toHaveFocus();
    await userEvent.keyboard('{ArrowRight}'); expectAt('d');
    await userEvent.keyboard('{ArrowRight}'); expectAt('a');
    await userEvent.keyboard('{ArrowLeft}'); expectAt('d');
    await userEvent.keyboard('{Home}'); expectAt('a');
    await userEvent.keyboard('{End}'); expectAt('d');
    await userEvent.tab();
    expect(screen.getByRole('button', { name: 'after' })).toHaveFocus();
  });
});
