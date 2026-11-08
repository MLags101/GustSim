/** Display-only effects computed per vertex: flowing streamline dashes and rim-glow
 *  iso-surfaces. Both write RGBA bytes that the viewer shows as direct scalars; neither changes
 *  a field value. Ideas after Slipstream's three.js viewer (MIT, see THIRD_PARTY_NOTICES.md),
 *  re-done on the CPU for vtk.js. */

/** Dash brightness at a point that the flow reaches at integration time `t` (s of the steady
 *  flow), with dashes `wavelength` apart in flow time and the pattern moved on by `flowTime`.
 *  A bright head fades into a tail, so the dashes read as moving downstream. */
export function dashAlpha(t: number, flowTime: number, wavelength: number, floor = 0.08) {
  if (!Number.isFinite(t) || wavelength <= 0) return floor;
  const phase = (((flowTime - t) / wavelength) % 1 + 1) % 1;
  const head = 1 - phase;
  return floor + (1 - floor) * head * head * head;
}

/** Write RGBA bytes for every point: the base colour with the dash brightness as alpha. */
export function writeDashes(times: ArrayLike<number>, base: Uint8Array, flowTime: number, wavelength: number, out: Uint8Array) {
  for (let i = 0; i < times.length; i++) {
    out[4 * i] = base[3 * i]; out[4 * i + 1] = base[3 * i + 1]; out[4 * i + 2] = base[3 * i + 2];
    out[4 * i + 3] = Math.round(255 * dashAlpha(times[i], flowTime, wavelength));
  }
}

/** Dash spacing in flow time: a typical streamline carries `perLine` dashes. */
export function dashWavelength(durations: number[], perLine = 6) {
  const sorted = durations.filter((d) => d > 0).sort((a, b) => a - b);
  const typical = sorted[Math.floor(sorted.length / 2)] || 1;
  return typical / Math.max(1, perLine);
}

/** Rim glow: opacity grows where the surface is seen edge-on, (1 - |n.v|)^power, so a thin
 *  sheet (a shock, a vortex tube) shows its outline and stays see-through face-on. */
export function rimAlpha(normal: ArrayLike<number>, offset: number, view: ArrayLike<number>, power = 2, floor = 0.06) {
  const nx = normal[offset], ny = normal[offset + 1], nz = normal[offset + 2];
  const length = Math.hypot(nx, ny, nz) || 1;
  const facing = Math.abs((nx * view[0] + ny * view[1] + nz * view[2]) / length);
  return floor + (1 - floor) * Math.pow(1 - Math.min(1, facing), power);
}

export function writeGlow(normals: ArrayLike<number>, base: Uint8Array, view: ArrayLike<number>, out: Uint8Array, strength = 1) {
  const count = base.length / 3;
  for (let i = 0; i < count; i++) {
    out[4 * i] = base[3 * i]; out[4 * i + 1] = base[3 * i + 1]; out[4 * i + 2] = base[3 * i + 2];
    out[4 * i + 3] = Math.round(255 * Math.min(1, strength * rimAlpha(normals, 3 * i, view)));
  }
}

/** RGB bytes per value through a colour function, or one colour for every point. */
export function baseColors(count: number, colorOf: ((index: number) => [number, number, number]) | [number, number, number]) {
  const out = new Uint8Array(3 * count);
  for (let i = 0; i < count; i++) {
    const [r, g, b] = typeof colorOf === 'function' ? colorOf(i) : colorOf;
    out[3 * i] = Math.round(255 * r); out[3 * i + 1] = Math.round(255 * g); out[3 * i + 2] = Math.round(255 * b);
  }
  return out;
}
