import { afterEach, describe, expect, it, vi } from 'vitest';
import { PARAMETERS, defaultSpeeds, parseValues } from './BatchDialog';
import { axisNumber } from './BatchPage';

describe('batch values', () => {
  afterEach(() => { vi.restoreAllMocks(); });
  it('parses display units into SI and drops duplicates', () => {
    expect(parseValues('36, 72;72  108', 'speed', 'km/h')).toEqual([10, 20, 30]);
    expect(parseValues('0 2.5 5', undefined, undefined)).toEqual([0, 2.5, 5]);
  });
  it('gives charts plain numbers, also above a thousand', () => {
    const speed = PARAMETERS.find((p) => p.quantity === 'speed')!.path;
    expect(axisNumber(speed, 340, { speed: 'km/h' })).toBeCloseTo(1224);
    expect(axisNumber(PARAMETERS.find((p) => !p.quantity)!.path, 5, {})).toBe(5);
  });
  it('starts from speeds it can read back in any locale', () => {
    // Digit grouping and decimal commas would split one speed into two.
    const group = vi.spyOn(Number.prototype, 'toLocaleString').mockImplementation(function (this: number) { return String(this).replace('.', ',').replace(/^(\d)(\d{3})/, '$1.$2'); });
    expect(defaultSpeeds(1000, 'm/s')).toBe('750, 1000, 1250');
    expect(parseValues(defaultSpeeds(500, 'km/h'), 'speed', 'km/h')).toHaveLength(3);
    expect(parseValues(defaultSpeeds(1.5, 'm/s'), 'speed', 'm/s')).toEqual([1.13, 1.5, 1.88]);
    group.mockRestore();
  });
  it('rejects empty or non-numeric entries', () => {
    expect(parseValues('', 'speed', 'm/s')).toBeNull();
    expect(parseValues('10, fast', 'speed', 'm/s')).toBeNull();
  });
  it('offers only parameters that apply to the setup', () => {
    const onGround = { environment: { ground: 'moving' }, rotation: { enabled: false } };
    const paths = PARAMETERS.filter((p) => p.available(onGround)).map((p) => p.path);
    expect(paths).toContain('environment.ride_height_m');
    expect(paths).not.toContain('flow.alpha_deg');
    expect(paths).not.toContain('rotation.rpm');
  });
});
