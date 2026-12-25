/** Whether two boxes [x0, x1, y0, y1, z0, z1] differ enough that a camera framed on one no longer
 *  fits the other: more than 2 % of the larger size, in place or in extent. */
export function boundsChanged(before: number[] | null | undefined, after: number[]): boolean {
  if (!before) return false;
  const size = Math.max(...[before, after].flatMap((b) => [b[1] - b[0], b[3] - b[2], b[5] - b[4]]));
  return before.some((v, i) => Math.abs(v - after[i]) > 0.02 * size);
}
