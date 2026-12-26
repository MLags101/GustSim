import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Clapperboard, Download } from 'lucide-react';
import { api, isMissing, post } from '../../api/client';
import { isActive, useCapabilities } from '../../api/queries';
import type { CameraPreset, Manifest, Run } from '../../api/types';
import { displayUnit } from '../../lib/units';
import { usePreferences } from '../../state/preferences';
import { Dialog, Field, LoadError, Notice, NumberField, ProgressBar, Segmented, SelectField, Spinner, toast } from '../../ui';
import { FIELD_NAMES } from './fieldNames';
import { axes, colouring, fields, fileName, kinds, obstacle, subjects, videoFrom, withKind, type Video, type VideoRequest, type VideoView } from './videos';

const KIND_NAMES: Record<string, string> = { slice_sweep: 'Slice sweep', orbit: 'Fly-around', animation: 'Animation over time' };
const VIEW_NAMES: Record<string, string> = { iso: '3D', front: 'Front', rear: 'Rear', left: 'Left', right: 'Right', top: 'Top', bottom: 'Bottom' };
const key = (runId: string) => ['videos', runId];

function VideoRow({ runId, name, video }: { runId: string; name: string; video: Video }) {
  const client = useQueryClient(), active = isActive(video.status);
  const job = useQuery({ queryKey: ['job', video.id], queryFn: () => api<Run>(`/jobs/${video.id}`), enabled: active, refetchInterval: 1000 }).data;
  const cancel = useMutation({ mutationFn: () => post(`/runs/${video.id}/cancel`), onError: toast.error, onSettled: () => client.invalidateQueries({ queryKey: key(runId) }) });
  const { settings } = video, about = [settings.axis && video.kind === 'slice_sweep' ? `along ${settings.axis.toUpperCase()}` : '', settings.field ? FIELD_NAMES[settings.field] || settings.field : '', settings.seconds ? `${settings.seconds} s` : '', settings.size].filter(Boolean).join(' · ');
  return <li className="space-y-2 rounded-xl border border-line p-3">
    <div className="flex items-center gap-2"><div className="min-w-0 flex-1"><p className="text-sm font-semibold">{KIND_NAMES[video.kind] || video.kind}</p><p className="hint truncate" title={about}>{about}</p></div>
      {active && <button className="btn-ghost btn-sm" disabled={cancel.isPending} onClick={() => cancel.mutate()}>Cancel</button>}
      {video.url && <a className="btn-secondary btn-sm" href={video.url} download={fileName(name, video)}><Download size={13} />{video.bytes ? `${(video.bytes / 1e6).toFixed(1)} MB` : 'Download'}</a>}</div>
    {active && <ProgressBar value={job?.status === 'running' ? job.progress?.percent ?? null : null} label={job?.status === 'running' ? job.progress?.label || 'Working…' : 'Waiting for the results worker…'} />}
    {video.url && <video className="aspect-video w-full rounded-lg bg-surface-3" src={video.url} controls loop muted preload="metadata" aria-label={`${KIND_NAMES[video.kind]} ${about}`} />}
    {video.status === 'failed' && <Notice tone="bad">{video.error || 'This video could not be made.'}</Notice>}
    {video.status === 'cancelled' && <p className="hint">Cancelled.</p>}
  </li>;
}

/** Make a video of what the 3D view shows, and the videos of this result. Mount it when it opens:
 *  its settings start from the view at that moment. */
export function VideoDialog({ run, manifest, view, camera, onClose }: { run: Run; manifest: Manifest; view: VideoView; camera: CameraPreset | null; onClose: () => void }) {
  const client = useQueryClient(), units = usePreferences((s) => s.units), name = run.spec.name || 'Result';
  const [video, setVideo] = useState<VideoRequest>(() => videoFrom(manifest, view));
  // Slices and animations are framed by the server unless a view is asked for; a fly-around starts
  // from what is on screen.
  const [picked, setFrom] = useState<string | null>(null), orbit = video.kind === 'orbit';
  const from = picked === 'auto' && orbit ? 'view' : picked || (orbit ? camera ? 'view' : 'iso' : 'auto');
  const list = useQuery({ queryKey: key(run.id), queryFn: () => api<Video[]>(`/runs/${run.id}/videos`), retry: false,
    refetchInterval: (q) => (q.state.data?.some((v) => isActive(v.status)) ? 1500 : false) });
  const capabilities = useCapabilities().data, tool = capabilities?.physics?.video;
  const colour = (next: VideoRequest, field?: string) => { const { field: _, range: __, ...rest } = next; setVideo({ ...rest, ...colouring(manifest, view, rest, field) }); };
  const make = useMutation({
    mutationFn: () => post<Run>(`/runs/${run.id}/videos`, { ...video, camera: from === 'view' ? camera || undefined : manifest.camera_presets[from] }),
    onSuccess: () => client.invalidateQueries({ queryKey: key(run.id) }), onError: toast.error,
  });
  const available = fields(manifest, video), info = available.find((a) => a.name === video.field), unit = displayUnit(info?.unit, units), problem = obstacle(video);
  const limit = (end: 0 | 1, label: string) => <NumberField label={unit.label ? `${label} · ${unit.label}` : label} value={(video.range?.[end] ?? 0) * unit.factor}
    onChange={(v) => setVideo({ ...video, range: (end ? [video.range?.[0] ?? 0, v / unit.factor] : [v / unit.factor, video.range?.[1] ?? 1]) as [number, number] })} />;
  const shown = subjects(manifest, video.kind);
  if (list.isError && isMissing(list.error)) return <Dialog open onOpenChange={onClose} title="Video"><Notice tone="warn">This version of the GustSim server cannot make videos. Update it with docker compose up --build.</Notice></Dialog>;
  return <Dialog open onOpenChange={onClose} title="Video" description="An MP4 of these results. The settings start from what the 3D view shows; every frame carries the result's status." wide>
    <div className="grid gap-6 md:grid-cols-2">
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (!problem) make.mutate(); }}>
        <Field label="What it shows"><Segmented label="What it shows" size="sm" value={video.kind} onChange={(kind) => setVideo(withKind(manifest, view, video, kind))}
          options={kinds(manifest).map(({ value, label, reason }) => ({ value, label, disabled: !!reason, title: reason }))} /></Field>
        {video.kind === 'slice_sweep' ? <Field label="Slices along"><Segmented label="Slices along" size="sm" value={video.axis || 'x'} onChange={(axis) => colour({ ...video, axis }, video.field)} options={axes(manifest).map((a) => ({ value: a, label: a.toUpperCase() }))} /></Field>
          : shown.length > 0 && <SelectField label="Subject" value={video.layer || ''} onChange={(layer) => colour({ ...video, layer })} options={shown} />}
        {available.length > 1 ? <SelectField label="Coloured by" value={video.field || ''} onChange={(field) => colour(video, field)} options={available.map((a) => ({ value: a.name, label: FIELD_NAMES[a.name] || a.label || a.name }))} /> : null}
        {info && <div className="grid grid-cols-2 gap-3">{limit(0, 'Lowest colour')}{limit(1, 'Highest colour')}</div>}
        <SelectField label={orbit ? 'Camera at the start' : 'Camera'} value={from} onChange={setFrom}
          options={[...(orbit ? [] : [{ value: 'auto', label: 'Fit automatically' }]), ...(camera ? [{ value: 'view', label: 'As in the 3D view now' }] : []), ...Object.keys(VIEW_NAMES).filter((v) => manifest.camera_presets[v]).map((v) => ({ value: v, label: VIEW_NAMES[v] }))]} />
        <div className="grid grid-cols-2 gap-3"><NumberField label="Length · seconds" value={video.seconds || 8} min={4} max={20} step={1} onChange={(seconds) => setVideo({ ...video, seconds })} />
          <Field label="Size"><Segmented label="Size" size="sm" value={video.size || '720p'} onChange={(size) => setVideo({ ...video, size })} options={[{ value: '720p', label: '720p' }, { value: '1080p', label: '1080p' }]} /></Field></div>
        {video.kind === 'orbit' && <p className="hint">The camera flies once around the model. The flow itself is the averaged solution and does not change with time.</p>}
        {video.kind === 'slice_sweep' && <p className="hint">One slice after another through the averaged flow. The movement is through space, not through time.</p>}
        {tool?.available === false && <Notice tone="warn">{tool.reason || 'The results worker has no video encoder.'}</Notice>}
        {capabilities?.lanes?.post?.online === false && <p className="hint">The results worker is offline; the video starts when it is back.</p>}
        {problem && <p className="text-sm text-danger" role="alert">{problem}</p>}
        <button type="submit" className="btn-primary" disabled={!!problem || make.isPending || tool?.available === false}><Clapperboard size={15} />{make.isPending ? 'Starting…' : 'Make the video'}</button>
      </form>
      <section aria-label="Videos of this result" className="space-y-2">
        <h3 className="label mb-0">Videos of this result</h3>
        {list.isLoading ? <Spinner label="Loading" /> : list.isError ? <LoadError title="The videos could not be loaded" error={list.error} onRetry={() => list.refetch()} />
          : !list.data?.length ? <p className="hint">None yet. You can close this window while a video is being made.</p>
          : <ul className="space-y-3">{list.data.map((v) => <VideoRow key={v.id} runId={run.id} name={name} video={v} />)}</ul>}
      </section>
    </div>
  </Dialog>;
}
