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

/** Components that are not assemblies: the parts that own surfaces themselves. */
export function leafParts(geometry: Geometry): { id: string; name: string; patches: string[] }[] {
  const parents = new Set((geometry.parts || []).map((p) => p.parent_id));
  return (geometry.parts || []).filter((p) => !parents.has(p.id));
}

/** Surface name → the part it belongs to. */
export function partOfSurface(geometry: Geometry): Map<string, { id: string; name: string; patches: string[] }> {
  return new Map(leafParts(geometry).flatMap((part) => part.patches.map((name) => [name, part] as const)));
}

/** Readable surface names: the part, and its CAD face when the part shows several. */
export function surfaceLabels(geometry: Geometry): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of leafParts(geometry)) part.patches.forEach((name, i) => {
    out.set(name, part.patches.length === 1 ? part.name : `${part.name} · face ${/_face_(\d+)$/.exec(name)?.[1] ?? i + 1}`);
  });
  return out;
}

/** Whether every surface is closed. Parts that share an edge are closed but not watertight;
 *  models imported before that distinction only record watertight. */
export const isClosed = (geometry: Geometry) => Boolean(geometry.diagnostics.closed ?? geometry.diagnostics.watertight);
/** Defects that stop meshing and that "Fix automatically" addresses. */
export const needsFix = (geometry: Geometry) => !isClosed(geometry) || geometry.diagnostics.winding_consistent === false || !!geometry.diagnostics.degenerate_faces;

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
