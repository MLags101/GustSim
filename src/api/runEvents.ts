/** One server-sent event stream per job, shared by every component that watches it. A browser
 *  allows about six connections to the API in total (HTTP/1.1), so the stream also closes while
 *  the tab is hidden and catches up from the last event id when it is shown again. */
const LOG_LINES = 250;
const FLUSH_MS = 60;
const REOPEN_MS = 5000;

interface Listener { onLog: (log: string[]) => void; onTyped: (event: any) => void; onDone: () => void }
interface Stream {
  source: EventSource | null; lastId: string; log: string[]; pending: string[]; done: boolean;
  /** The newest event of each type, for components that start watching later. */
  typed: Map<string, any>; listeners: Set<Listener>;
  flushTimer?: ReturnType<typeof setTimeout>; reopenTimer?: ReturnType<typeof setTimeout>;
}
const streams = new Map<string, Stream>();

function flush(stream: Stream) {
  clearTimeout(stream.flushTimer);
  stream.flushTimer = undefined;
  if (!stream.pending.length) return;
  stream.log = [...stream.log, ...stream.pending].slice(-LOG_LINES);
  stream.pending = [];
  for (const listener of stream.listeners) listener.onLog(stream.log);
}

function close(stream: Stream) {
  clearTimeout(stream.reopenTimer);
  stream.source?.close();
  stream.source = null;
}

function open(runId: string, stream: Stream) {
  if (stream.source || stream.done || !stream.listeners.size || document.hidden) return;
  const source = new EventSource(`/api/runs/${runId}/events${stream.lastId ? `?after=${encodeURIComponent(stream.lastId)}` : ''}`);
  stream.source = source;
  source.onmessage = (message) => {
    if (message.lastEventId) stream.lastId = message.lastEventId;
    try {
      const event = JSON.parse(message.data);
      if (event.type) {
        stream.typed.set(event.type, event);
        for (const listener of stream.listeners) listener.onTyped(event);
      } else if (event.message) {
        stream.pending.push(String(event.message));
        stream.flushTimer ??= setTimeout(() => flush(stream), FLUSH_MS);
      }
    } catch { /* ignore malformed */ }
  };
  source.onerror = () => {
    // The browser reconnects by itself after a dropped connection, but gives up on an HTTP error.
    if (source.readyState !== 2 || stream.source !== source) return;
    close(stream);
    stream.reopenTimer = setTimeout(() => open(runId, stream), REOPEN_MS);
  };
  source.addEventListener('done', () => {
    stream.done = true;
    close(stream);
    flush(stream);
    for (const listener of stream.listeners) listener.onDone();
  });
}

function onVisibility() {
  for (const [runId, stream] of streams) if (document.hidden) close(stream); else open(runId, stream);
}

export function subscribeRunEvents(runId: string, listener: Listener): () => void {
  if (!streams.size) document.addEventListener('visibilitychange', onVisibility);
  let stream = streams.get(runId);
  if (!stream) { stream = { source: null, lastId: '', log: [], pending: [], done: false, typed: new Map(), listeners: new Set() }; streams.set(runId, stream); }
  const shared = stream;
  shared.listeners.add(listener);
  if (shared.log.length) listener.onLog(shared.log);
  for (const event of shared.typed.values()) listener.onTyped(event);
  open(runId, shared);
  return () => {
    shared.listeners.delete(listener);
    if (shared.listeners.size) return;
    close(shared);
    clearTimeout(shared.flushTimer);
    if (streams.get(runId) === shared) streams.delete(runId);
    if (!streams.size) document.removeEventListener('visibilitychange', onVisibility);
  };
}
