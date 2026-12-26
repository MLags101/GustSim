import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import type { Vec3 } from '../api/types';
import { formatQuantity } from '../lib/units';
import { add, times } from '../lib/vec';
import { usePreferences } from '../state/preferences';
import { ARROW, WORLD, drag, handles, outline, ring, ringRadius, type Dragged, type GizmoTarget, type Handle, type Pose } from './gizmo';
import { perPixel, project, type View } from './projection';

const COLOURS = ['var(--color-axis-x)', 'var(--color-axis-y)', 'var(--color-axis-z)'];
const path = (points: [number, number][]) => points.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`).join('');
const key = (h: Handle) => `${h.kind}${h.axis}`;
const describe = (h: Handle) => (h.kind === 'move' ? `Move along ${'XYZ'[h.axis]}` : h.kind === 'turn' ? `Turn about ${'XYZ'[h.axis]}` : `Change the ${h.name.toLowerCase()}`);

/** Drag handles over the 3D view: arrows move, rings turn, squares resize. The numeric fields are
 *  the way in for the keyboard, so the handles take no focus. */
export function GizmoOverlay({ view, target, onMove, onEnd, onCancel }: {
  view: View; target: GizmoTarget;
  /** The pose while dragging (the element is drawn here meanwhile), and where it was let go. */
  onMove?: (pose: Pose) => void; onEnd: (pose: Pose) => void; onCancel: () => void;
}) {
  const unit = usePreferences((s) => s.units.length);
  const [active, setActive] = useState<{ handle: Handle; now: Dragged } | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const svg = useRef<SVGSVGElement>(null);
  const stop = useRef<(() => void) | null>(null);
  const report = useRef({ onMove, onEnd, onCancel });
  report.current = { onMove, onEnd, onCancel };
  useEffect(() => () => stop.current?.(), []);

  function begin(event: ReactPointerEvent, handle: Handle) {
    if (event.button !== 0 || stop.current) return;
    event.preventDefault(); event.stopPropagation();
    // The 3D view starts to orbit when it sees a pressed button move over it, so the handles keep the
    // pointer until it is released, also after Escape.
    svg.current!.setPointerCapture?.(event.pointerId);
    const at = (e: { clientX: number; clientY: number }) => { const box = svg.current!.getBoundingClientRect(); return [e.clientX - box.left, e.clientY - box.top] as const; };
    const follow = drag(view, target, handle, ...at(event)), pointer = event.pointerId;
    let now: Dragged | null = null;
    const move = (e: PointerEvent) => {
      if (e.pointerId !== pointer) return;
      now = follow(...at(e), e.shiftKey);
      setActive({ handle, now }); report.current.onMove?.(now.pose);
    };
    const finish = (keep: boolean) => {
      stop.current?.();
      setActive(null);
      if (now && keep) report.current.onEnd(now.pose); else if (now) report.current.onCancel();
    };
    const up = (e: PointerEvent) => { if (e.pointerId === pointer) finish(e.type === 'pointerup'); };
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(false); } };
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up); window.addEventListener('pointercancel', up);
    window.addEventListener('keydown', escape, true);
    stop.current = () => {
      window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', up);
      window.removeEventListener('keydown', escape, true);
      stop.current = null;
    };
  }

  const pose = active?.now.pose || target.pose, shown = { ...target, pose };
  const middle = project(view, pose.center);
  if (middle.depth <= 0) return null;
  const scale = perPixel(view, pose.center), pixels = ringRadius(view, shown);
  const lines = outline(shown).map((line) => line.map((p) => project(view, p))).filter((line) => line.every((p) => p.depth > 0));
  const grab = (h: Handle) => ({ onPointerDown: (e: ReactPointerEvent) => begin(e, h), onPointerEnter: () => setOver(key(h)), onPointerLeave: () => setOver(null),
    style: { pointerEvents: 'all' as const, cursor: h.kind === 'turn' ? 'grab' : 'move', touchAction: 'none' } });
  const list = active ? handles(view, shown).filter((h) => key(h) === key(active.handle)) : handles(view, shown);
  const tip = (h: Handle): Vec3 => (h.kind === 'size' ? add(pose.center, times(pose.axes[h.axis], -Math.max(pose.size[h.axis] / 2, 26 * scale))) : add(pose.center, times(WORLD[h.axis], scale * ARROW)));
  const amount = active && (active.handle.kind === 'turn' ? `${active.now.amount > 0 ? '+' : ''}${active.now.amount}°`
    : active.handle.kind === 'move' ? `${'XYZ'[active.handle.axis]} ${active.now.amount > 0 ? '+' : ''}${formatQuantity('length', active.now.amount, unit, 4)}` : `${active.handle.name} ${formatQuantity('length', active.now.amount, unit, 4)}`);
  return <>
    <svg ref={svg} className="pointer-events-none absolute inset-0 h-full w-full" data-gizmo={target.shape} fill="none" strokeLinecap="round">
      {/* A light edge keeps the outline visible in front of the model. */}
      {([['var(--surface)', 5, 0.75], ['var(--accent)', 2.25, 1]] as const).map(([stroke, strokeWidth, opacity]) => <path key={stroke} {...{ stroke, strokeWidth, opacity }} strokeLinejoin="round" d={lines.map((line) => path(line.map((p) => [p.x, p.y]))).join('')} />)}
      {list.map((h) => {
        const id = key(h), hot = over === id || active?.handle.axis === h.axis, colour = h.kind === 'size' ? 'var(--accent)' : COLOURS[h.axis];
        if (h.kind === 'turn') {
          const { front, back } = ring(view, pose.center, WORLD[h.axis], pixels), whole = [...front, ...back].map(path).join('');
          return <g key={id} stroke={colour} data-handle={id}><title>{describe(h)}</title>
            <path d={back.map(path).join('')} strokeWidth={1.5} opacity={0.35} /><path d={front.map(path).join('')} strokeWidth={hot ? 4.5 : 2.5} />
            <path d={whole} stroke="transparent" strokeWidth={13} {...grab(h)} /></g>;
        }
        const to = project(view, tip(h)), dx = to.x - middle.x, dy = to.y - middle.y, long = Math.hypot(dx, dy) || 1, u = [dx / long, dy / long];
        if (to.depth <= 0) return null;
        if (h.kind === 'size') return <g key={id} data-handle={id}><title>{describe(h)}</title>
          <rect x={to.x - 6} y={to.y - 6} width={12} height={12} rx={2.5} fill={hot ? colour : 'var(--surface)'} stroke={colour} strokeWidth={2} />
          <rect x={to.x - 11} y={to.y - 11} width={22} height={22} fill="transparent" {...grab(h)} /></g>;
        const from = [middle.x + u[0] * 14, middle.y + u[1] * 14], base = [to.x - u[0] * 13, to.y - u[1] * 13];
        return <g key={id} data-handle={id} stroke={colour} fill={colour}><title>{describe(h)}</title>
          <line x1={from[0]} y1={from[1]} x2={base[0]} y2={base[1]} strokeWidth={hot ? 5 : 3} />
          <polygon points={`${to.x},${to.y} ${base[0] - u[1] * 6},${base[1] + u[0] * 6} ${base[0] + u[1] * 6},${base[1] - u[0] * 6}`} strokeWidth={0} />
          <text x={to.x + u[0] * 11} y={to.y + u[1] * 11} fontSize={11} fontWeight={700} textAnchor="middle" dominantBaseline="middle" style={{ stroke: 'var(--viewer-bottom)', strokeWidth: 3, paintOrder: 'stroke' }}>{'XYZ'[h.axis]}</text>
          <line x1={from[0]} y1={from[1]} x2={to.x} y2={to.y} stroke="transparent" strokeWidth={16} {...grab(h)} /></g>;
      })}
      <circle cx={middle.x} cy={middle.y} r={3.5} fill="var(--accent)" />
    </svg>
    {active && <span role="status" className="pointer-events-none absolute whitespace-nowrap rounded-md bg-surface/95 px-2 py-0.5 text-xs font-semibold tabular-nums text-ink shadow-[var(--shadow-float)]" style={{ left: middle.x + 16, top: middle.y + 16 }}>{amount}</span>}
  </>;
}
