import { forwardRef, useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Camera, Grid3x3, Maximize2, Ruler } from 'lucide-react';
import type { CameraPreset } from '../api/types';
import { Viewport, type ViewportHandle } from './Viewport';
import { DimensionsOverlay } from './DimensionsOverlay';
import type { View } from './projection';
import { flowCamera, PRESET_LABELS, useViewerTheme, type PresetName } from './theme';
import { Spinner, cx, toast } from '../ui';

type ViewportProps = Omit<React.ComponentProps<typeof Viewport>, 'background' | 'cameraRequest' | 'onView'>;

/** Drawing over the 3D view that follows the camera. It holds the camera itself, so the page is
 *  not rendered again for every frame of an orbit. */
function Following({ sink, first, render }: { sink: RefObject<((view: View) => void) | null>; first: View | null; render: (view: View) => ReactNode }) {
  const [view, setView] = useState(first);
  useEffect(() => { sink.current = setView; return () => { sink.current = null; }; }, [sink]);
  return view && <>{render(view)}</>;
}

function Tool({ label, on, onClick, children }: { label: string; on?: boolean; onClick: () => void; children: ReactNode }) {
  return <button type="button" className={cx('rounded-lg px-2 py-1', on ? 'bg-accent-soft text-accent-ink' : 'text-muted hover:text-ink')} title={label} aria-label={label} aria-pressed={on} onClick={onClick}>{children}</button>;
}

/** Viewer chrome shared by setup, results and compare: dotted canvas, camera presets
 *  relative to the flow, fit, screenshot and slots for legends and annotations. */
export const ViewerFrame = forwardRef<ViewportHandle, ViewportProps & {
  bounds?: number[][] | null; flow?: number[]; lift?: number[]; className?: string; children?: ReactNode; toolbar?: ReactNode;
  screenshotName?: string; onScreenshot?: (dataUrl: string) => Promise<string> | string; loading?: boolean; error?: string | null;
  presets?: Record<string, CameraPreset> | null;
  /** A camera the page asks for (e.g. looking along a slice normal); applied once per nonce. `exact` also
   *  keeps its distance; without a camera the whole model is framed again. */
  cameraOverride?: { camera: CameraPreset | null; exact?: boolean; nonce: number } | null;
  /** Dimension lines of `bounds`: shown at first or not. Leave out to have no such switch. */
  dimensions?: boolean;
  /** Something drawn over the view in screen coordinates (axes, drag handles). */
  overlay?: ((view: View) => ReactNode) | null;
}>(function ViewerFrame({ bounds, flow, lift, className, children, toolbar, screenshotName = 'gustsim-view.png', onScreenshot, loading, error, presets, cameraOverride, dimensions, overlay, layers, geometry, overlays, ...viewport }, ref) {
  const theme = useViewerTheme();
  const inner = useRef<ViewportHandle | null>(null);
  const [request, setRequest] = useState<{ camera?: CameraPreset | null; fit?: boolean; exact?: boolean; nonce: number } | null>(null);
  const [active, setActive] = useState<PresetName>('iso');
  const [measured, setMeasured] = useState(!!dimensions);
  const [edges, setEdges] = useState(false);
  const follow = useRef<((view: View) => void) | null>(null), last = useRef<View | null>(null);
  const showView = useCallback((next: View) => { last.current = next; follow.current?.(next); }, []);
  const lined = !!geometry || !!layers?.some((l) => l.model);
  const box = measured && dimensions !== undefined ? overlays?.bounds || bounds : null;
  useEffect(() => {
    if (cameraOverride?.camera) setRequest({ camera: cameraOverride.camera, exact: cameraOverride.exact, nonce: cameraOverride.nonce });
    else if (cameraOverride) preset('iso');
  }, [cameraOverride?.nonce]);
  const setRef = (handle: ViewportHandle | null) => {
    inner.current = handle;
    if (typeof ref === 'function') ref(handle); else if (ref) (ref as React.MutableRefObject<ViewportHandle | null>).current = handle;
  };
  function preset(name: PresetName) {
    setActive(name);
    const camera = presets?.[name] || (bounds ? flowCamera(name, bounds, flow, lift) : null);
    setRequest({ camera, nonce: Date.now() });
  }
  async function screenshot() {
    try {
      const raw = await inner.current!.capture();
      const image = onScreenshot ? await onScreenshot(raw) : raw;
      const a = document.createElement('a');
      a.href = image; a.download = screenshotName; a.click();
    } catch (e) { toast.error(e); }
  }
  const keys: Record<string, PresetName> = { '1': 'iso', '2': 'front', '3': 'rear', '4': 'left', '5': 'right', '6': 'top', '7': 'bottom' };
  function onKey(event: React.KeyboardEvent) {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const name = keys[event.key];
    if (name) { event.preventDefault(); preset(name); }
    else if (event.key === 'f' || event.key === 'F') { event.preventDefault(); setRequest({ fit: true, nonce: Date.now() }); }
    else if ((event.key === 'd' || event.key === 'D') && dimensions !== undefined) { event.preventDefault(); setMeasured(!measured); }
    else if ((event.key === 'w' || event.key === 'W') && lined) { event.preventDefault(); setEdges(!edges); }
    else if (event.key === 's' || event.key === 'S') { event.preventDefault(); void screenshot(); }
  }
  // A caller that positions the frame (absolute) must not be overridden by the default relative.
  return <div className={cx('dotted-grid overflow-hidden outline-none focus-visible:ring-2 focus-visible:ring-accent', !/\b(absolute|fixed)\b/.test(className || '') && 'relative', className)} tabIndex={0} onKeyDown={onKey}
    aria-keyshortcuts="1 2 3 4 5 6 7 f s d w" aria-label="3D view. When focused: 1 isometric, 2 front, 3 rear, 4 left, 5 right, 6 top, 7 bottom, F fits, S saves a screenshot, D shows the dimensions, W the mesh lines.">
    <Viewport ref={setRef} background={theme.background} cameraRequest={request} initialCamera={presets?.iso || (bounds ? flowCamera('iso', bounds, flow, lift) : null)} {...viewport}
      layers={edges ? layers?.map((l) => (l.model ? { ...l, edges } : l)) : layers} geometry={geometry && edges ? { ...geometry, edges } : geometry}
      overlays={overlays} onView={showView} />
    <div className="pointer-events-none absolute inset-x-3 left-[calc(0.75rem+var(--viewer-left,0px))] top-3 flex flex-wrap items-start justify-between gap-2">
      <div className="pointer-events-auto flex flex-wrap gap-0.5 rounded-xl bg-surface/95 p-1 shadow-[var(--shadow-float)] backdrop-blur" role="toolbar" aria-label="Camera views" data-tour="camera-presets">
        {(Object.keys(PRESET_LABELS) as PresetName[]).map((name) => <button key={name} className={cx('rounded-lg px-2 py-1 text-xs font-semibold', active === name ? 'bg-accent-soft text-accent-ink' : 'text-muted hover:text-ink')} onClick={() => preset(name)}>{PRESET_LABELS[name]}</button>)}
        <Tool label="Fit to view" onClick={() => setRequest({ fit: true, nonce: Date.now() })}><Maximize2 size={14} /></Tool>
        {dimensions !== undefined && <Tool label="Show the dimensions" on={measured} onClick={() => setMeasured(!measured)}><Ruler size={14} /></Tool>}
        {lined && <Tool label="Show the mesh lines" on={edges} onClick={() => setEdges(!edges)}><Grid3x3 size={14} /></Tool>}
        <Tool label="Save a screenshot" onClick={screenshot}><Camera size={14} /></Tool>
      </div>
      {toolbar && <div className="pointer-events-auto">{toolbar}</div>}
    </div>
    {(overlay || box) && <Following sink={follow} first={last.current} render={(view) => <>{box && <DimensionsOverlay view={view} bounds={box} />}{overlay?.(view)}</>} />}
    {children}
    {loading && <div className="pointer-events-none absolute left-1/2 top-3 -translate-x-1/2 rounded-full border border-line bg-surface/95 px-3 py-1 shadow-sm"><Spinner label="Loading view" /></div>}
    {error && <div className="absolute left-1/2 top-14 w-[min(32rem,calc(100%-1.5rem))] -translate-x-1/2 rounded-lg border border-danger/30 bg-danger-soft px-3 py-2 text-sm text-danger shadow-sm" role="alert">{error}</div>}
  </div>;
});
