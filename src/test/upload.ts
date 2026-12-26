import { vi } from 'vitest';

/** Stands in for XMLHttpRequest, which the upload uses because fetch reports no progress. Each
 *  request waits until the test sends progress or an answer. */
export class FakeUpload {
  static sent: FakeUpload[] = [];
  static install() { FakeUpload.sent = []; vi.stubGlobal('XMLHttpRequest', FakeUpload); }
  upload: { onprogress?: (e: unknown) => void; onload?: () => void } = {};
  url = ''; form: FormData | null = null; aborted = false; status = 0; statusText = ''; responseText = '';
  onload?: () => void; onerror?: () => void; onabort?: () => void;
  open(_: string, url: string) { this.url = url; }
  send(form: FormData) { this.form = form; FakeUpload.sent.push(this); }
  abort() { this.aborted = true; this.onabort?.(); }
  progress(fraction: number) { this.upload.onprogress?.({ lengthComputable: true, loaded: fraction * 100, total: 100 }); }
  answer(body: unknown, status = 200) { this.upload.onload?.(); this.status = status; this.responseText = JSON.stringify(body); this.onload?.(); }
}
