import type { Geometry } from '../../api/types';
import { leafParts } from '../setup/parts';

/** A part with surfaces that are not (fully) in the mesh. */
export interface MissingPart { name: string; patches: string[]; /** The largest share of one surface that is missing, 0 to 1. */ share: number; /** Every surface of the part is affected. */ whole: boolean }

/** The surfaces the mesh check reported, grouped by part: thinner than the cells (`lost`), or never
 *  reached by the flow (`covered`). Largest loss first. */
export function missingParts(geometry: Geometry, summary: { lost_surfaces?: Record<string, number>; covered_surfaces?: string[] } | undefined): { lost: MissingPart[]; covered: MissingPart[] } {
  const parts = leafParts(geometry), known = new Set(parts.flatMap((p) => p.patches));
  const all = [...parts, ...geometry.patches.filter((p) => !known.has(p.name)).map((p) => ({ name: p.name, patches: [p.name] }))];
  const collect = (share: Map<string, number>) => all.flatMap(({ name, patches }) => {
    const hit = patches.filter((p) => share.has(p));
    return hit.length ? [{ name, patches: hit, share: Math.max(...hit.map((p) => share.get(p)!)), whole: hit.length === patches.length }] : [];
  }).sort((a, b) => b.share - a.share);
  return { lost: collect(new Map(Object.entries(summary?.lost_surfaces || {}))), covered: collect(new Map((summary?.covered_surfaces || []).map((n) => [n, 1]))) };
}
