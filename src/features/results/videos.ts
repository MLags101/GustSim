import type { ArrayInfo, CameraPreset, Manifest } from '../../api/types';

export type VideoKind = 'slice_sweep' | 'orbit' | 'animation';
/** The body of POST /runs/{id}/videos. Everything is SI; what is left out is chosen by the server. */
export interface VideoRequest {
  kind: VideoKind; layer?: string; axis?: 'x' | 'y' | 'z'; field?: string; range?: [number, number]; seconds?: number;
  camera?: CameraPreset; size?: '720p' | '1080p';
}
export interface Video { id: string; kind: VideoKind; status: string; created: number; url: string | null; bytes: number | null; error: string | null; settings: VideoRequest }

/** What the 3D view shows now: the starting point of a new video. */
export interface VideoView {
  kind: VideoKind; axis?: 'x' | 'y' | 'z'; layer?: string;
  /** Field and legend range of each thing on screen: 'surface', 'section', 'animation' or a layer id. */
  colours: Record<string, { field: string; range: [number, number] | null }>;
}

const sections = (m: Manifest) => m.layers.filter((l) => l.kind === 'section_stack' && l.axis && (l.items?.length || 0) > 1);
const animations = (m: Manifest) => m.layers.filter((l) => l.kind === 'animation' && l.frames);
/** The kinds this result can give, each with the reason when it cannot. */
export function kinds(manifest: Manifest): { value: VideoKind; label: string; reason?: string }[] {
  return [{ value: 'slice_sweep', label: 'Slice sweep', reason: sections(manifest).length ? undefined : 'This result has no slices.' },
    { value: 'orbit', label: 'Fly-around' },
    { value: 'animation', label: 'Animation over time', reason: animations(manifest).length ? undefined : 'Only transient simulations have time steps.' }];
}
export const axes = (manifest: Manifest) => sections(manifest).map((l) => l.axis!);

const NAMES: Record<string, string> = { surface: 'Model surface', streamlines: 'All horizontal streamlines', pressure_cloud: 'Loss clouds', friction_lines: 'Friction lines', free_surface: 'Water surface', animation_object: 'Model surface' };
/** What a fly-around or an animation can show. */
export function subjects(manifest: Manifest, kind: VideoKind): { value: string; label: string }[] {
  if (kind === 'animation') return animations(manifest).map((l) => ({ value: l.id, label: NAMES[l.id] || 'Section' }));
  if (kind === 'slice_sweep') return [];
  const flat = manifest.layers.filter((l) => l.url && l.kind !== 'animation' && l.id !== 'surface'), planes = { horizontal: 0, vertical: 0 };
  return [{ value: 'surface', label: NAMES.surface }, ...(flat.some((l) => l.orientation === 'horizontal') ? [{ value: 'streamlines', label: NAMES.streamlines }] : []),
    ...flat.map((l) => ({ value: l.id, label: NAMES[l.id] || (l.kind === 'streamlines' && l.orientation ? `Streamlines · ${l.orientation} plane ${++planes[l.orientation]}`
      : l.iso?.normalized != null ? `${l.id.startsWith('noise') ? 'Noise' : 'Vortices'} · level ${l.iso.normalized}` : l.id.replaceAll('_', ' ')) }))];
}

/** The fields a video can be coloured by. Point and cell copies of a field appear once. */
export function fields(manifest: Manifest, { kind, layer, axis }: Pick<VideoRequest, 'kind' | 'layer' | 'axis'>): ArrayInfo[] {
  const from = kind === 'slice_sweep' ? sections(manifest).find((l) => l.axis === axis) : kind === 'orbit' && layer === 'streamlines' ? manifest.layers.find((l) => l.orientation === 'horizontal')
    : manifest.layers.find((l) => l.id === (layer || 'surface'));
  if (kind === 'animation') return from?.frames ? [{ name: from.frames.array, association: 'cell', components: 1, range: from.frames.range, unit: from.frames.unit }] : [];
  return (from?.arrays || []).filter((a, i, list) => !a.categorical && a.components === 1 && !['IntegrationTime', 'SeedIds'].includes(a.name) && list.findIndex((b) => b.name === a.name && b.components === 1) === i);
}

/** Field and range for a subject: what its legend shows now, else the field's recommended range. */
export function colouring(manifest: Manifest, view: VideoView, request: VideoRequest, field?: string): { field?: string; range?: [number, number] } {
  const now = view.colours[request.kind === 'slice_sweep' ? 'section' : request.kind === 'animation' ? 'animation' : request.layer || 'surface'];
  const list = fields(manifest, request), info = list.find((a) => a.name === (field ?? now?.field)) || list.find((a) => a.name === 'U_mag') || list[0];
  if (!info) return {};
  return { field: info.name, range: (now?.field === info.name && now.range) || info.default_range || info.range || undefined };
}

/** A new video of what is on screen. */
export function videoFrom(manifest: Manifest, view: VideoView): VideoRequest {
  const kind = kinds(manifest).find((k) => k.value === view.kind && !k.reason) ? view.kind : 'orbit';
  return withKind(manifest, view, { kind, seconds: 8, size: '720p' }, kind);
}
/** The same video as another kind, with settings that kind can use. */
export function withKind(manifest: Manifest, view: VideoView, { seconds, size, camera }: VideoRequest, kind: VideoKind): VideoRequest {
  const next: VideoRequest = { kind, seconds, size, camera };
  if (kind === 'slice_sweep') next.axis = axes(manifest).find((a) => a === view.axis) || axes(manifest)[0];
  else { const list = subjects(manifest, kind); next.layer = (list.find((x) => x.value === view.layer) || list[0])?.value; }
  return { ...next, ...colouring(manifest, view, next) };
}

/** Why this video cannot be made yet. */
export function obstacle({ range, seconds = 8 }: VideoRequest): string | null {
  if (range && !(range[1] > range[0])) return 'The highest colour value must be above the lowest.';
  return seconds >= 4 && seconds <= 20 ? null : 'A video is 4 to 20 seconds long.';
}
export const fileName = (run: string, video: Video) => `${run.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '') || 'gustsim'}-${video.kind.replace('_', '-')}.mp4`;
