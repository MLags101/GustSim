import type { FixStep, Geometry } from '../../api/types';
import { formatFine, formatSize } from '../../lib/units';
import { isClosed } from './parts';

const named = (names: string[], shown = 5) => `${names.slice(0, shown).join(', ')}${names.length > shown ? ` and ${names.length - shown} more` : ''}`;
const parts = (n: number) => `${n} part${n === 1 ? '' : 's'}`;
const openEdges = (g: Geometry) => g.diagnostics.open_edges || 0;
/** Older models record open edges but not the openings they form. */
const openings = (g: Geometry) => g.diagnostics.opening_count ?? (isClosed(g) ? 0 : null);

/** What a new revision changed: numbers before and after, then what was done to which part. */
export function describeRevision(before: Geometry, after: Geometry, unit = 'm') {
  const count = (n: number | null) => (n === null ? '—' : n.toLocaleString());
  const size = (g: Geometry) => formatSize(g.dimensions, unit, 4);
  const rows: [label: string, before: string, after: string][] = [
    ['Triangles', count(before.triangles), count(after.triangles)],
    ['Openings', count(openings(before)), count(openings(after))],
    ['Open edges', count(openEdges(before)), count(openEdges(after))],
    ['Dimensions', size(before), size(after)],
  ];
  const steps: FixStep[] = after.auto_fix || [], done: string[] = [], problems: string[] = [];
  const removed = steps.find((s) => s.step === 'clean')?.removed_triangles || 0;
  if (removed > 0) done.push(`Removed ${removed.toLocaleString()} empty or repeated triangles.`);
  const sewn = steps.filter((s) => s.step === 'sew');
  if (sewn.length) done.push(`Sewed hairline gaps in ${parts(sewn.length)}: ${named(sewn.map((s) => s.component || 'the model'))}.`);
  for (const s of steps) if (s.step === 'cap' && s.openings) done.push(`Closed ${s.openings} flat opening${s.openings === 1 ? '' : 's'} in ${s.component || 'the model'}.`);
  const rebuilt = steps.filter((s) => s.step === 'wrap_component' && !s.failed), grid = after.wrap?.wrap_resolution_m;
  const onGrid = grid ? ` on a ${formatFine(grid, unit)} grid` : '';
  // The recorded request: a revision made from a wrapped one is still labelled wrapped.
  const request = after.operations?.at(-1), whole = request?.wrap === true;
  const capped = request?.cap_loops?.length || 0;
  if (capped) done.push(`Capped ${capped} opening${capped === 1 ? '' : 's'}.`);
  if (request?.component_surfaces) done.push('Each part is now one surface.');
  if (rebuilt.length && !whole) done.push(`Rebuilt ${parts(rebuilt.length)} as closed surfaces${onGrid}: ${named(rebuilt.map((s) => s.component || 'the model'))}. The other parts keep their exact shape.`);
  for (const s of steps) if (s.step === 'wrap_component' && s.failed && !whole) problems.push(`${s.component || 'The model'} could not be rebuilt: ${s.failed}`);
  if (whole) {
    const reason = steps.find((s) => s.step === 'wrap')?.reason;
    done.push(`Wrapped the whole model in one closed surface${onGrid}${reason ? `, because repairs left ${reason}` : ''}. Detail finer than the grid is lost.`);
  }
  if (steps.length && !done.length) done.push('Nothing had to be changed.');
  const lost = whole ? after.wrap?.lost_components || [] : [];
  if (lost.length) problems.push(`Not on the outer surface any more: ${named(lost)}. Loads on ${lost.length === 1 ? 'it' : 'them'} cannot be reported.`);
  const closed = isClosed(after);
  return { rows, done, problems, closed, title: closed ? isClosed(before) ? 'New revision ready' : 'The surface is closed' : 'Improved, but still open' };
}
