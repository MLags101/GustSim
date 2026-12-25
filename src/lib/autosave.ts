/** Debounced saving with one request at a time: a slow save can never overwrite a newer one, and
 *  a failed save stays visible and is tried again. */
export type SaveState = { status: 'saved' | 'saving' | 'error'; error?: string };

export class Autosaver<T> {
  private latest: { value: T } | null = null;
  private busy = false;
  private disposed = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private send: (value: T) => Promise<unknown>, private notify: (state: SaveState) => void,
    private options: { delay?: number; retryDelay?: number; canRetry?: (error: unknown) => boolean } = {}) {}

  set(value: T) {
    this.latest = { value };
    this.notify({ status: 'saving' });
    this.schedule(this.options.delay ?? 800);
  }

  /** Whether something has not reached the server yet. */
  get unsaved() { return this.busy || !!this.latest; }

  flush() {
    clearTimeout(this.timer);
    if (this.busy || !this.latest) return;
    const pending = this.latest;
    this.latest = null;
    this.busy = true;
    this.notify({ status: 'saving' });
    this.send(pending.value).then(() => {
      this.busy = false;
      if (this.latest) this.flush(); else this.notify({ status: 'saved' });
    }, (error) => {
      this.busy = false;
      if (this.latest) { this.flush(); return; }
      this.latest = pending;
      this.notify({ status: 'error', error: error instanceof Error ? error.message : String(error) });
      if (!this.disposed && (this.options.canRetry?.(error) ?? true)) this.schedule(this.options.retryDelay ?? 5000);
    });
  }

  /** Save what is left and stop reporting (the page closed). */
  dispose() { this.disposed = true; this.notify = () => undefined; this.flush(); }

  private schedule(delay: number) { clearTimeout(this.timer); this.timer = setTimeout(() => this.flush(), delay); }
}
