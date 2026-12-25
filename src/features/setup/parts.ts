import type { Geometry } from '../../api/types';

/** Lookups over a model's parts and surfaces. A CAD assembly can carry tens of thousands of
 *  surfaces, so everything here is linear in their number. */
export interface PartRow { id: string; name: string; patches: string[]; depth: number }

export function partRows(geometry: Geometry): PartRow[] {
  const list = geometry.parts?.length ? geometry.parts : geometry.patches.map((p) => ({ id: p.name, parent_id: null, name: p.name, patches: [p.name] }));
  const parents = new Map(list.map((p) => [p.id, p.parent_id || null]));
  return list.map(({ id, name, patches, parent_id }) => {
    let depth = 0;
    for (let parent = parent_id || null; parent && depth < 64; parent = parents.get(parent) || null) depth++;
    return { id, name, patches, depth };
  });
}

export const groupIndex = (geometry: Geometry | undefined) => new Map((geometry?.patches || []).map((p) => [p.name, p.group]));

/** The scene's cell groups of the named surfaces; unknown names are skipped. */
export function groupsFor(index: Map<string, number>, names: Iterable<string>): number[] {
  const out: number[] = [];
  for (const name of new Set(names)) { const group = index.get(name); if (group !== undefined) out.push(group); }
  return out;
}

export const withPatches = (list: string[], patches: string[]) => [...new Set([...list, ...patches])];
export function withoutPatches(list: string[], patches: string[]) {
  const drop = new Set(patches);
  return list.filter((n) => !drop.has(n));
}

/** How much of a part is in the set. A part without surfaces of its own is never checked. */
export function coverage(patches: string[], set: Set<string>): 'all' | 'some' | 'none' {
  let hits = 0;
  for (const name of patches) if (set.has(name)) hits++;
  return !hits ? 'none' : hits === patches.length ? 'all' : 'some';
}
