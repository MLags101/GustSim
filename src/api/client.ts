import { isShare, shareDocument } from '../share/bundle';

/** Fetch wrapper for the local GustSim API. Errors carry the HTTP status and FastAPI detail. */
export class ApiError extends Error {
  status: number;
  detail: unknown;
  constructor(status: number, detail: unknown) {
    super(typeof detail === 'string' ? detail : Array.isArray(detail) ? detail.map((d: any) => d?.msg ?? String(d)).join('; ') : JSON.stringify(detail));
    this.status = status;
    this.detail = detail;
  }
}

/** Nothing exists at this address, as opposed to a request that could not be answered. */
export const isMissing = (error: unknown) => error instanceof ApiError && error.status === 404;
/** Worth asking again: the server was unreachable or busy, not refusing the request. */
export const isTransient = (error: unknown) => !(error instanceof ApiError) || error.status >= 500 || error.status === 408 || error.status === 429;

export async function api<T = any>(path: string, options: RequestInit = {}): Promise<T> {
  if (isShare) {
    // Offline share bundle: answers come from the embedded documents; nothing can change.
    if ((options.method || 'GET').toUpperCase() !== 'GET') throw new ApiError(403, 'This is a read-only shared report');
    const { found, value } = shareDocument(path);
    if (!found) throw new ApiError(404, 'Not included in this shared report');
    return value as T;
  }
  const headers = new Headers(options.headers);
  if (options.body && !(options.body instanceof FormData)) headers.set('Content-Type', 'application/json');
  const response = await fetch(`/api${path}`, { ...options, headers });
  if (!response.ok) {
    const body = await response.json().catch(() => ({ detail: response.statusText }));
    throw new ApiError(response.status, body.detail ?? body);
  }
  if (response.status === 204) return undefined as T;
  return response.json();
}

export const post = <T = any>(path: string, body?: unknown) =>
  api<T>(path, { method: 'POST', body: body instanceof FormData ? body : JSON.stringify(body ?? {}) });
export const put = <T = any>(path: string, body: unknown) => api<T>(path, { method: 'PUT', body: JSON.stringify(body) });
export const patch = <T = any>(path: string, body: unknown) => api<T>(path, { method: 'PATCH', body: JSON.stringify(body) });

/** POST a form with upload progress, which fetch does not report. `onProgress` gets the fraction
 *  sent; 1 means the server has the whole file and is storing it. */
export function upload<T = any>(path: string, form: FormData, { onProgress, signal }: { onProgress?: (fraction: number) => void; signal?: AbortSignal } = {}): Promise<T> {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    const abort = () => request.abort();
    const settle = (finish: () => void) => { signal?.removeEventListener('abort', abort); finish(); };
    request.open('POST', `/api${path}`);
    request.upload.onprogress = (event) => { if (event.lengthComputable && event.total) onProgress?.(event.loaded / event.total); };
    request.upload.onload = () => onProgress?.(1);
    request.onload = () => settle(() => {
      let body: any = null;
      try { body = JSON.parse(request.responseText); } catch { /* a proxy's error page */ }
      if (request.status >= 200 && request.status < 300 && body) resolve(body as T);
      else reject(new ApiError(request.status, body?.detail ?? (request.statusText || 'The server gave no usable answer')));
    });
    request.onerror = () => settle(() => reject(new TypeError('The upload was interrupted: GustSim could not be reached, or the file changed while it was read')));
    const cancelled = () => Object.assign(new Error('The upload was cancelled'), { name: 'AbortError' });
    request.onabort = () => settle(() => reject(cancelled()));
    if (signal?.aborted) { reject(cancelled()); return; }
    signal?.addEventListener('abort', abort);
    request.send(form);
  });
}

/** Download an API artifact through fetch so errors surface instead of an empty tab. */
export async function download(path: string, fallbackName: string) {
  if (isShare) throw new ApiError(403, 'Downloads are not included in a shared report; ask the sender for the files');
  const response = await fetch(`/api${path}`);
  if (!response.ok) {
    const body = await response.json().catch(() => ({ detail: response.statusText }));
    throw new ApiError(response.status, body.detail);
  }
  const disposition = response.headers.get('content-disposition') || '';
  const match = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition);
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = match ? decodeURIComponent(match[1]) : fallbackName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export const fileUrl = (runId: string, relative: string) => `/api/runs/${runId}/files/${relative}`;
