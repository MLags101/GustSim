import { describe, expect, it } from 'vitest';
import { TETRAHEDRON } from '../test/scene.fixture';
import { decodeScene } from './scene';

const bytes = () => Uint8Array.from(atob(TETRAHEDRON), (c) => c.charCodeAt(0)).buffer;

describe('the binary scene', () => {
  it('reads what the backend writes', () => {
    const scene = decodeScene(bytes());
    expect(scene.center).toEqual([1001, 1.5, 2]);
    expect([...scene.points].map((v, i) => v + scene.center[i % 3])).toEqual([1000, 0, 0, 1002, 0, 0, 1000, 3, 0, 1000, 0, 4]);
    expect([...scene.triangles]).toEqual([0, 2, 1, 0, 1, 3, 1, 2, 3, 0, 3, 2]);
    expect([...scene.groups]).toEqual([1, 1, 7, 7]);
    expect(scene.patches.map((p) => [p.name, p.group])).toEqual([['Böden', 1], ['side', 7]]);
  });
  it('refuses a response that was cut off', () => {
    const whole = bytes();
    for (const length of [0, 3, 40, whole.byteLength - 4]) expect(() => decodeScene(whole.slice(0, length))).toThrow(/incomplete/);
  });
});
