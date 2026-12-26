import { describe, expect, it } from 'vitest';
import type { Vec3 } from '../api/types';
import { angles, multiply, rotation } from '../lib/euler';
import { add, cross, dot, length, times } from '../lib/vec';
import { WORLD, drag, frame, handles, ring, ringRadius, turn, type GizmoTarget, type Handle, type Pose } from './gizmo';
import { perPixel, project, sight, type View } from './projection';

const view: View = { position: [4, -6, 3], focal_point: [0, 0, 0], view_up: [0, 0, 1], angle: 30, width: 800, height: 600 };
const box = (change: Partial<GizmoTarget> = {}, pose: Partial<Pose> = {}): GizmoTarget => ({ shape: 'box', move: true, turn: true, sizes: [{ axis: 1, name: 'Width' }], pose: { center: [0.1, 0.2, 0.3], axes: WORLD as Pose['axes'], size: [0.2, 1, 0.5], ...pose }, ...change });
const at = (p: number[], v = view) => { const { x, y } = project(v, p); return [x, y] as const; };

describe('projection', () => {
  it('goes to the screen and back', () => {
    const p: Vec3 = [0.4, -0.7, 0.9], { x, y, depth } = project(view, p), ray = sight(view, x, y);
    const t = dot(ray.direction, p.map((n, i) => n - ray.origin[i]));
    expect(length(add(ray.origin, times(ray.direction, t)).map((n, i) => n - p[i]))).toBeLessThan(1e-9);
    // One pixel sideways is perPixel metres at that distance.
    const right = sight(view, x + 1, y), forward = sight(view, 400, 300).direction, reach = depth / dot(right.direction, forward), here = depth / dot(ray.direction, forward);
    expect(length(times(right.direction, reach).map((n, i) => n - ray.direction[i] * here))).toBeCloseTo(perPixel(view, p), 9);
  });
});

describe('dragging', () => {
  it('moves along one axis by what the pointer covers, in round numbers', () => {
    const target = box(), start = target.pose.center, grabbed = add(start, [0.5, 0, 0]);
    const to = drag(view, target, { kind: 'move', axis: 0 }, ...at(grabbed));
    const { pose, amount } = to(...at(add(grabbed, [0.25, 0, 0])), false);
    expect(pose.center[0]).toBeCloseTo(0.35, 2);
    expect(pose.center.slice(1)).toEqual([0.2, 0.3]);
    expect(String(pose.center[0]).length).toBeLessThan(7);
    expect(amount).toBeCloseTo(0.25, 2);
    expect(to(...at(grabbed), false).pose.center).toEqual(start);
  });

  it('turns as the pointer goes round, in steps of 5 degrees unless it is free', () => {
    for (const axis of [0, 1, 2] as const) {
      const target = box({}, { center: [0, 0, 0] }), w = WORLD[axis], r = perPixel(view, [0, 0, 0]) * 72;
      // Begin on the near half, away from the edge of the ring as seen.
      const near = view.position.map((n, i) => n - w[i] * dot(view.position, w)), from = times(near, r / length(near));
      const to = drag(view, target, { kind: 'turn', axis }, ...at(from));
      expect(to(...at(turn(from, w, 22)), false).amount).toBe(20);
      const free = to(...at(turn(from, w, 22)), true);
      expect(free.amount).toBeCloseTo(22, 0);
      expect(length(free.pose.axes[0].map((n, i) => n - turn(target.pose.axes[0], w, free.amount)[i]))).toBeLessThan(1e-9);
      // More than half a turn keeps counting instead of jumping back.
      let last = 0;
      for (let a = 20; a <= 270; a += 25) last = to(...at(turn(from, w, a)), false).amount;
      expect(last).toBe(270);
    }
  });

  it('turns the right way when a ring is seen from the side, on its near and its far half', () => {
    const side: View = { ...view, position: [0, -8, 0.6] }, target = box({}, { center: [0, 0, 0] }), r = perPixel(side, [0, 0, 0]) * 72;
    for (const from of [[0, -r, 0], [0, r, 0]]) {
      const to = drag(side, target, { kind: 'turn', axis: 2 }, ...at(from, side));
      const amount = to(...at(turn(from, [0, 0, 1], 25), side), true).amount;
      expect(amount).toBeGreaterThan(15); expect(amount).toBeLessThan(35);
    }
  });

  it('carries the centre along when the turn goes about another point', () => {
    const target = box({ shape: 'model', pivot: [0, 0, 0] }, { center: [1, 0, 0] }), r = perPixel(view, [1, 0, 0]) * ringRadius(view, box({ shape: 'model' }));
    const from = add([1, 0, 0], [0, -r, 0]), to = drag(view, target, { kind: 'turn', axis: 2 }, ...at(from));
    const { pose, amount } = to(...at(add([1, 0, 0], turn([0, -r, 0], [0, 0, 1], 90))), false);
    expect(amount).toBe(90);
    expect(pose.center.map((n) => Math.round(n * 1e9) / 1e9)).toEqual([0, 1, 0]);
  });

  it('resizes about the centre, keeps a cylinder round and respects the smallest size', () => {
    const handle: Handle = { kind: 'size', axis: 1, name: 'Width', least: 0.4 }, target = box(), edge = (s: number): Vec3 => add(target.pose.center, [0, -s / 2, 0]);
    const to = drag(view, target, handle, ...at(edge(1)));
    expect(to(...at(edge(1.6)), false).pose.size[1]).toBeCloseTo(1.6, 2);
    expect(to(...at(edge(1.6)), false).pose.center).toEqual(target.pose.center);
    expect(to(...at(edge(0.1)), false).pose.size[1]).toBe(0.4);
    const round = drag(view, { ...target, shape: 'cylinder' }, handle, ...at(edge(1)))(...at(edge(2)), false).pose.size;
    expect(round[1]).toBe(round[2]); expect(round[0]).toBe(0.2);
  });

  it('shows no handle that points at the camera and no turn of a cylinder about itself', () => {
    const above: View = { ...view, position: [0.1, 0.2, 9], view_up: [0, 1, 0] }, names = (v: View, t: GizmoTarget) => handles(v, t).map((h) => h.kind + h.axis);
    expect(names(above, box())).toEqual(['turn0', 'turn1', 'turn2', 'move0', 'move1', 'size1']);
    expect(names(view, box({ shape: 'cylinder' }, { axes: frame([0, 0, 1]) }))).not.toContain('turn2');
  });

  it('draws the whole ring as a near and a far half', () => {
    const { front, back } = ring(view, [0, 0, 0], [0, 0, 1], 72), points = [...front, ...back].flat();
    expect(points.length).toBeGreaterThan(64);
    expect(Math.max(...points.map(([x, y]) => Math.hypot(x - 400, y - 300)))).toBeCloseTo(72, -1);
    expect(front.flat().every(([, y]) => y > 300 - 5)).toBe(true);
  });
});

describe('frames and angles', () => {
  it('builds a right-handed frame that keeps the given up direction', () => {
    const [a, s, u] = frame([2, 0, 0], [0.3, 0, 5]);
    expect(a).toEqual([1, 0, 0]); expect(u).toEqual([0, 0, 1]);
    expect(cross(a, s)).toEqual(u);
  });

  it('reads angles back from a turn, close to the ones on screen', () => {
    for (const deg of [[10, 20, 30], [-170, 45, 95], [0, 90, 30], [15, -90, 0], [200, 10, 0], [0, 120, 0]]) {
      const found = angles(rotation(deg), deg);
      found.forEach((v, i) => expect(v).toBeCloseTo(deg[i], 3));
    }
    const m = multiply(rotation([0, 0, 25]), rotation([40, 80, 10])), back = rotation(angles(m, [40, 80, 10]));
    m.forEach((row, i) => row.forEach((v, j) => expect(back[i][j]).toBeCloseTo(v, 5)));
  });
});
