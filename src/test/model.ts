import type { Geometry } from '../api/types';

/** A geometry record as the API returns it. */
export function model(id: string, names: string[], extra: Partial<Geometry> = {}): Geometry {
  return { id, parent_id: null, filename: `${id}.step`, sha256: '', units: 'm', units_confirmed: true, bounds: [[0, 0, 0], [4, 2, 1]], dimensions: [4, 2, 1], triangles: names.length, vertices: 3,
    patches: names.map((name, i) => ({ name, group: i + 1, triangles: 1 })), operations: [], diagnostics: { watertight: true }, ...extra };
}

/** The operation the backend records for a prepared revision. */
export const operation = (change: Record<string, unknown> = {}) => ({ units: 'm', scale: 1, rotation_deg: [0, 0, 0], translation: [0, 0, 0], component_surfaces: false, ...change });

/** The size of a real imported vehicle assembly: one surface per CAD face. */
export const ASSEMBLY = 20_117;
export const faces = (n = ASSEMBLY) => Array.from({ length: n }, (_, i) => `part_${Math.floor(i / 12)}_face_${i}`);
