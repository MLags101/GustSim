import { describe, expect, it } from 'vitest';
import { baseColors, dashAlpha, dashWavelength, rimAlpha, writeDashes, writeGlow } from './effects';

describe('flowing dashes', () => {
  it('peaks at the dash head and fades behind it', () => {
    expect(dashAlpha(1, 1, 0.5)).toBeCloseTo(1);
    expect(dashAlpha(0.99, 1, 0.5)).toBeLessThan(dashAlpha(1, 1, 0.5));
    expect(dashAlpha(1.01, 1, 0.5)).toBeLessThan(0.1);
  });
  it('moves downstream as flow time advances', () => {
    // The head sits where integration time equals flow time.
    expect(dashAlpha(2, 2, 0.5)).toBeCloseTo(1);
    expect(dashAlpha(2, 1.75, 0.5)).toBeLessThan(0.3);
  });
  it('writes the base colour with the dash alpha', () => {
    const out = new Uint8Array(8);
    writeDashes([0, 0.25], new Uint8Array([10, 20, 30, 40, 50, 60]), 0, 0.5, out);
    expect(Array.from(out.slice(0, 3))).toEqual([10, 20, 30]);
    expect(out[3]).toBe(255);
  });
  it('spaces dashes from the median streamline duration', () => {
    expect(dashWavelength([1, 2, 3], 4)).toBeCloseTo(0.5);
    expect(dashWavelength([], 4)).toBeCloseTo(0.25);
  });
});

describe('rim glow', () => {
  it('is faint face-on and bright edge-on', () => {
    const view = [0, 0, 1];
    expect(rimAlpha([0, 0, 1], 0, view)).toBeCloseTo(0.06);
    expect(rimAlpha([1, 0, 0], 0, view)).toBeCloseTo(1);
    expect(rimAlpha([0, 0, -2], 0, view)).toBeCloseTo(0.06);
  });
  it('writes RGBA per point', () => {
    const out = new Uint8Array(8);
    writeGlow([0, 0, 1, 1, 0, 0], baseColors(2, [1, 0, 0]), [0, 0, 1], out);
    expect(Array.from(out)).toEqual([255, 0, 0, 15, 255, 0, 0, 255]);
  });
});
