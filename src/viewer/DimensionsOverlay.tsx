import { formatQuantity } from '../lib/units';
import { usePreferences } from '../state/preferences';
import { cx } from '../ui';
import { project, type View } from './projection';

type Point = [number, number];
export interface DimensionLine { axis: 0 | 1 | 2; length: number; from: Point; to: Point }
const GAP = 18;

/** Where to draw the length, width and height of a box: along edges on its outline as seen from
 *  the camera, so the model never covers them. Lengths first at the bottom, the height at the right. */
export function dimensionLines(bounds: number[][], view: View): DimensionLine[] {
  const corner = (side: number[]) => side.map((s, i) => bounds[s][i]);
  const middle = project(view, bounds[0].map((v, i) => (v + bounds[1][i]) / 2));
  const out: DimensionLine[] = [];
  for (const axis of [0, 1, 2] as const) {
    const [j, k] = [0, 1, 2].filter((i) => i !== axis);
    // The face at `side` along `i` is seen when the camera is beyond it.
    const seen = (i: number, side: number) => (side ? view.position[i] > bounds[1][i] : view.position[i] < bounds[0][i]);
    let best: { from: Point; to: Point; score: number } | null = null;
    for (const a of [0, 1]) for (const b of [0, 1]) {
      const side = [0, 0, 0]; side[j] = a; side[k] = b;
      const start = project(view, corner(side)); side[axis] = 1;
      const end = project(view, corner(side));
      if (start.depth <= 0 || end.depth <= 0) continue;
      const outline = seen(j, a) !== seen(k, b);
      const score = (outline ? 1e6 : 0) + (axis === 2 ? start.x + end.x : start.y + end.y);
      if (!best || score > best.score) best = { from: [start.x, start.y], to: [end.x, end.y], score };
    }
    if (!best) continue;
    const { from, to } = best, dx = to[0] - from[0], dy = to[1] - from[1], long = Math.hypot(dx, dy);
    // Seen end-on, the length has no line to stand next to.
    if (long < 24) continue;
    let n: Point = [-dy / long, dx / long];
    if (n[0] * ((from[0] + to[0]) / 2 - middle.x) + n[1] * ((from[1] + to[1]) / 2 - middle.y) < 0) n = [-n[0], -n[1]];
    const move = ([x, y]: Point): Point => [x + n[0] * GAP, y + n[1] * GAP];
    out.push({ axis, length: bounds[1][axis] - bounds[0][axis], from: move(from), to: move(to) });
  }
  return out;
}

export function DimensionsOverlay({ view, bounds }: { view: View; bounds: number[][] }) {
  const unit = usePreferences((s) => s.units.length);
  const lines = dimensionLines(bounds, view);
  return <>
    <svg className="pointer-events-none absolute inset-0 h-full w-full" aria-hidden stroke="var(--muted)" strokeWidth={1.25}>{lines.map(({ axis, from, to }) => {
      const long = Math.hypot(to[0] - from[0], to[1] - from[1]), n = [((from[1] - to[1]) / long) * 5, ((to[0] - from[0]) / long) * 5];
      return <g key={axis}><line x1={from[0]} y1={from[1]} x2={to[0]} y2={to[1]} />{[from, to].map(([x, y], i) => <line key={i} x1={x - n[0]} y1={y - n[1]} x2={x + n[0]} y2={y + n[1]} />)}</g>;
    })}</svg>
    {lines.map(({ axis, length, from, to }) => <span key={axis} className="pointer-events-none absolute flex -translate-x-1/2 -translate-y-1/2 gap-1 whitespace-nowrap rounded-md bg-surface/95 px-1.5 py-0.5 text-[11px] font-semibold tabular-nums text-ink shadow-[var(--shadow-float)]" style={{ left: (from[0] + to[0]) / 2, top: (from[1] + to[1]) / 2 }}>
      <span className={cx('font-bold', ['text-axis-x', 'text-axis-y', 'text-axis-z'][axis])}>{'XYZ'[axis]}</span>{formatQuantity('length', length, unit, 4)}</span>)}
  </>;
}
