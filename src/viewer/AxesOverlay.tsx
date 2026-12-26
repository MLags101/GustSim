import { add, times } from '../lib/vec';
import { perPixel, project, type View } from './projection';

const COLOURS = ['var(--color-axis-x)', 'var(--color-axis-y)', 'var(--color-axis-z)'];
/** Three labelled axes drawn over the model, always the same size on screen. */
export function AxesOverlay({ view, origin, axes, labels, pixels = 110 }: { view: View; origin: number[]; axes: number[][]; labels: string[]; pixels?: number }) {
  const from = project(view, origin);
  if (from.depth <= 0) return null;
  const reach = perPixel(view, origin) * pixels;
  return <svg className="pointer-events-none absolute inset-0 h-full w-full" aria-hidden>
    {axes.map((axis, i) => {
      const to = project(view, add(origin, times(axis, reach))), dx = to.x - from.x, dy = to.y - from.y, long = Math.hypot(dx, dy);
      if (to.depth <= 0 || long < 4) return null;
      const u = [dx / long, dy / long], base = [to.x - u[0] * 11, to.y - u[1] * 11];
      return <g key={labels[i]} fill={COLOURS[i]} stroke={COLOURS[i]}>
        <line x1={from.x} y1={from.y} x2={base[0]} y2={base[1]} strokeWidth={2} />
        <polygon points={`${to.x},${to.y} ${base[0] - u[1] * 4.5},${base[1] + u[0] * 4.5} ${base[0] + u[1] * 4.5},${base[1] - u[0] * 4.5}`} strokeWidth={0} />
        <text x={to.x + u[0] * 14} y={to.y + u[1] * 14} fontSize={11} fontWeight={700} textAnchor="middle" dominantBaseline="middle" style={{ stroke: 'var(--viewer-bottom)', strokeWidth: 3, paintOrder: 'stroke' }}>{labels[i]}</text>
      </g>;
    })}
  </svg>;
}
