import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyDetection } from '../features/setup/RotorCard';
import { Autosaver, type SaveState } from './autosave';
import { latestOnly } from './latest';

const settle = () => vi.advanceTimersByTimeAsync(0);

describe('autosave', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  function saver() {
    const sent: string[] = [], states: SaveState[] = [], answers: { ok: () => void; fail: (e: Error) => void }[] = [];
    const instance = new Autosaver<string>((v) => { sent.push(v); return new Promise<void>((ok, fail) => { answers.push({ ok, fail }); }); }, (s) => states.push(s), { delay: 800, retryDelay: 5000 });
    return { instance, sent, states, answers, last: () => states.at(-1) };
  }
  it('sends one request at a time, ending with the newest value', async () => {
    const s = saver();
    s.instance.set('a'); await vi.advanceTimersByTimeAsync(800);
    s.instance.set('b'); s.instance.set('c'); await vi.advanceTimersByTimeAsync(2000);
    expect(s.sent).toEqual(['a']);
    s.answers[0].ok(); await settle();
    expect(s.sent).toEqual(['a', 'c']);
    expect(s.last()).toEqual({ status: 'saving' });
    s.answers[1].ok(); await settle();
    expect(s.last()).toEqual({ status: 'saved' });
    expect(s.instance.unsaved).toBe(false);
  });
  it('shows a failed save and tries again', async () => {
    const s = saver();
    s.instance.set('a'); await vi.advanceTimersByTimeAsync(800);
    s.answers[0].fail(new Error('offline')); await settle();
    expect(s.last()).toEqual({ status: 'error', error: 'offline' });
    expect(s.instance.unsaved).toBe(true);
    await vi.advanceTimersByTimeAsync(5000);
    expect(s.sent).toEqual(['a', 'a']);
  });
  it('saves the last edit when the page closes', () => {
    const s = saver();
    s.instance.set('a');
    s.instance.dispose();
    expect(s.sent).toEqual(['a']);
  });
});

describe('answers that arrive out of order', () => {
  it('accepts only the newest request', () => {
    const guard = latestOnly(), first = guard.begin(), second = guard.begin();
    expect([first(), second()]).toEqual([false, true]);
    guard.cancel();
    expect(second()).toBe(false);
  });
  it('keeps an axis the user set by hand while detection was running', () => {
    const found: any = { axis: [0, 0, 1], origin: [1, 0, 0], handedness: 1 };
    expect(applyDetection({ axis: [1, 0, 0], rpm: 100, axis_mode: 'manual' }, found)).toEqual({});
    expect(applyDetection({ axis: [0, 0, 1], rpm: 100, axis_mode: 'manual' }, found, true)).toEqual({ axis: [0, 0, -1], rpm: -100, origin: [1, 0, 0], axis_mode: 'auto' });
    expect(applyDetection({ axis: [0, 0, -1], rpm: 250, axis_mode: 'auto' }, found).rpm).toBe(-250);
  });
});
