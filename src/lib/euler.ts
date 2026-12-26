/** Rotation matching the backend's geometry.prepare: static-axis XYZ Euler angles in degrees
 *  (trimesh euler_matrix(..., 'sxyz')), i.e. R = Rz · Ry · Rx, applied about the origin. */
export type Matrix3 = [[number, number, number], [number, number, number], [number, number, number]];

export function rotation(deg: number[]): Matrix3 {
  const [x, y, z] = deg.map((d) => (d * Math.PI) / 180);
  const cx = Math.cos(x), sx = Math.sin(x), cy = Math.cos(y), sy = Math.sin(y), cz = Math.cos(z), sz = Math.sin(z);
  return [
    [cz * cy, cz * sy * sx - sz * cx, cz * sy * cx + sz * sx],
    [sz * cy, sz * sy * sx + cz * cx, sz * sy * cx - cz * sx],
    [-sy, cy * sx, cy * cx],
  ];
}

/** 4×4 transform translate · rotate · scale, column-major (vtk.js setUserMatrix / gl-matrix). */
export function transformMatrix(rotationDeg: number[], scale = 1, translation: number[] = [0, 0, 0]): number[] {
  const r = rotation(rotationDeg);
  const m = new Array(16).fill(0);
  for (let row = 0; row < 3; row++) for (let col = 0; col < 3; col++) m[col * 4 + row] = r[row][col] * scale;
  m[12] = translation[0]; m[13] = translation[1]; m[14] = translation[2]; m[15] = 1;
  return m;
}

export function apply(matrix: number[], point: number[]): number[] {
  return [0, 1, 2].map((row) => matrix[row] * point[0] + matrix[4 + row] * point[1] + matrix[8 + row] * point[2] + matrix[12 + row]);
}

/** Axis-aligned bounds of a transformed box. */
export function transformBounds(bounds: number[][], matrix: number[]): number[][] {
  const corners = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => apply(matrix, [bounds[i & 1][0], bounds[(i >> 1) & 1][1], bounds[(i >> 2) & 1][2]]));
  return [0, 1].map((side) => [0, 1, 2].map((axis) => (side ? Math.max : Math.min)(...corners.map((c) => c[axis]))));
}

export const multiply = (a: number[][], b: number[][]) => a.map((row) => [0, 1, 2].map((col) => row[0] * b[0][col] + row[1] * b[1][col] + row[2] * b[2][col])) as Matrix3;

/** The angles whose `rotation` is this matrix. Every turn has several such triples; the one closest
 *  to `near` is returned, so fields next to a drag handle do not jump. */
export function angles(r: Matrix3, near: number[] = [0, 0, 0]): [number, number, number] {
  const deg = 180 / Math.PI, y = Math.asin(Math.max(-1, Math.min(1, -r[2][0]))) * deg;
  let found: number[][];
  if (Math.abs(r[2][0]) > 1 - 1e-12) {
    // Straight up or down, X and Z turn about the same line: X stays, Z takes the turn.
    const both = Math.atan2(-Math.sign(r[2][0]) * r[0][1], r[1][1]) * deg;
    found = [[near[0], y, y > 0 ? near[0] - both : both - near[0]]];
  } else {
    const x = Math.atan2(r[2][1], r[2][2]) * deg, z = Math.atan2(r[1][0], r[0][0]) * deg;
    found = [[x, y, z], [x + 180, 180 - y, z + 180]];
  }
  const closest = found.map((set) => set.map((v, i) => v + 360 * Math.round((near[i] - v) / 360)));
  const far = (set: number[]) => set.reduce((sum, v, i) => sum + Math.abs(v - near[i]), 0);
  return closest.sort((a, b) => far(a) - far(b))[0].map((v) => Number(v.toFixed(4)) || 0) as [number, number, number];
}
