import type { Vec3 } from '../api/types';

export const add = (a: number[], b: number[]) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]] as Vec3;
export const sub = (a: number[], b: number[]) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]] as Vec3;
export const times = (a: number[], s: number) => [a[0] * s, a[1] * s, a[2] * s] as Vec3;
export const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]] as Vec3;
export const length = (a: number[]) => Math.hypot(a[0], a[1], a[2]);
export const unit = (a: number[], fallback: Vec3 = [1, 0, 0]) => { const n = length(a); return n > 1e-12 ? times(a, 1 / n) : fallback; };
/** Any unit vector at a right angle to `a`. */
export function perpendicular(a: number[]): Vec3 {
  const least = a.map(Math.abs).indexOf(Math.min(...a.map(Math.abs)));
  return unit(cross(a, [0, 1, 2].map((i) => (i === least ? 1 : 0))));
}
