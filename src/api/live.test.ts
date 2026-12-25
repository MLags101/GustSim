import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, isMissing, isTransient } from './client';
import { answers, pollInterval } from './queries';
import { subscribeRunEvents } from './runEvents';

class FakeSource {
  static all: FakeSource[] = [];
  static get open() { return FakeSource.all.filter((s) => s.readyState !== 2); }
  readyState = 1; onmessage: ((m: any) => void) | null = null; onerror: (() => void) | null = null;
  private done: (() => void)[] = [];
  constructor(public url: string) { FakeSource.all.push(this); }
  addEventListener(name: string, fn: () => void) { if (name === 'done') this.done.push(fn); }
  close() { this.readyState = 2; }
  send(id: number, event: unknown) { this.onmessage?.({ data: JSON.stringify(event), lastEventId: String(id) }); }
  finish() { this.done.forEach((fn) => fn()); }
}
let hidden = false;
const show = (visible: boolean) => { hidden = !visible; document.dispatchEvent(new Event('visibilitychange')); };
const listener = () => ({ onLog: vi.fn(), onTyped: vi.fn(), onDone: vi.fn() });

describe('run events', () => {
  let release: (() => void)[] = [];
  const watch = (id: string, l = listener()) => { release.push(subscribeRunEvents(id, l)); return l; };
  beforeEach(() => { vi.useFakeTimers(); FakeSource.all = []; hidden = false; vi.stubGlobal('EventSource', FakeSource); Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden }); });
  afterEach(() => { release.forEach((fn) => fn()); release = []; vi.unstubAllGlobals(); vi.useRealTimers(); delete (document as any).hidden; });

  it('shares one connection per run and closes it with the last watcher', () => {
    const first = listener(), stop = subscribeRunEvents('r', first), second = watch('r');
    expect(FakeSource.all).toHaveLength(1);
    FakeSource.all[0].send(1, { message: 'meshing' });
    vi.advanceTimersByTime(100);
    expect(first.onLog).toHaveBeenLastCalledWith(['meshing']);
    expect(second.onLog).toHaveBeenLastCalledWith(['meshing']);
    stop();
    expect(FakeSource.open).toHaveLength(1);
    release.pop()!();
    expect(FakeSource.open).toHaveLength(0);
  });
  it('gives a late watcher the log and the newest typed events', () => {
    watch('r');
    FakeSource.all[0].send(1, { type: 'convergence', state: 'searching' });
    FakeSource.all[0].send(2, { type: 'convergence', state: 'converged' });
    FakeSource.all[0].send(3, { message: 'solving' });
    vi.advanceTimersByTime(100);
    const late = watch('r');
    expect(late.onLog).toHaveBeenCalledWith(['solving']);
    expect(late.onTyped.mock.calls).toEqual([[{ type: 'convergence', state: 'converged' }]]);
  });
  it('closes while the tab is hidden and catches up without repeating the log', () => {
    const l = watch('r');
    FakeSource.all[0].send(7, { message: 'a' });
    show(false);
    expect(FakeSource.open).toHaveLength(0);
    show(true);
    expect(FakeSource.open.map((s) => s.url)).toEqual(['/api/runs/r/events?after=7']);
    FakeSource.open[0].send(8, { message: 'b' });
    vi.advanceTimersByTime(100);
    expect(l.onLog).toHaveBeenLastCalledWith(['a', 'b']);
  });
  it('does not connect from a tab that is already hidden', () => {
    show(false);
    watch('r');
    expect(FakeSource.all).toHaveLength(0);
    show(true);
    expect(FakeSource.open.map((s) => s.url)).toEqual(['/api/runs/r/events']);
  });
  it('reopens after an HTTP error and stays closed when the run is done', () => {
    const l = watch('r');
    FakeSource.all[0].close(); FakeSource.all[0].onerror!();
    vi.advanceTimersByTime(5000);
    expect(FakeSource.open).toHaveLength(1);
    FakeSource.open[0].send(1, { message: 'last line' });
    FakeSource.open[0].finish();
    expect(l.onLog).toHaveBeenLastCalledWith(['last line']);
    expect(l.onDone).toHaveBeenCalledTimes(1);
    show(false); show(true);
    expect(FakeSource.open).toHaveLength(0);
  });
});

describe('loading states', () => {
  it('asks again after a failure, but not after a 404', () => {
    const offline = new TypeError('Failed to fetch');
    expect(pollInterval({ status: 'error', error: offline }, false)).toBe(5000);
    expect(pollInterval({ status: 'error', error: new ApiError(502, 'bad gateway') }, false)).toBe(5000);
    expect(pollInterval({ status: 'error', error: new ApiError(404, 'gone') }, false)).toBe(false);
    expect(pollInterval({ status: 'success' }, false)).toBe(false);
    expect(pollInterval({ status: 'success' }, 2500)).toBe(2500);
    expect([isMissing(offline), isTransient(offline), isTransient(new ApiError(400, 'no'))]).toEqual([false, true, false]);
  });
  it('tells an answer to the current inputs from the previous one', () => {
    expect(answers({ data: 1, isError: false, isPlaceholderData: false }, true)).toMatchObject({ current: true, failed: false });
    expect(answers({ data: 1, isError: false, isPlaceholderData: true }, true).current).toBe(false);
    expect(answers({ data: 1, isError: false, isPlaceholderData: false }, false).current).toBe(false);
    expect(answers({ data: undefined, isError: true, isPlaceholderData: false }, true)).toMatchObject({ current: false, failed: true });
  });
});
