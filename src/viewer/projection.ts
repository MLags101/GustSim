import type { Vec3 } from '../api/types';
import { add, cross, dot, sub, times, unit } from '../lib/vec';

/** The camera and the size of the 3D view (CSS pixels): enough to go from model to screen
 *  coordinates and back without asking the renderer. `angle` is the vertical view angle, degrees. */
export interface View { position: Vec3; focal_point: Vec3; view_up: Vec3; angle: number; width: number; height: number }
export interface Ray { origin: Vec3; direction: Vec3 }

function axes(view: View) {
  const forward = unit(sub(view.focal_point, view.position)), right = unit(cross(forward, view.view_up));
  return { forward, right, up: cross(right, forward), pixels: view.height / 2 / Math.tan((view.angle * Math.PI) / 360) };
}

/** Screen position of a model point (y down) and its distance along the view; behind the camera
 *  the depth is negative and x and y mean nothing. */
export function project(view: View, point: number[]): { x: number; y: number; depth: number } {
  const { forward, right, up, pixels } = axes(view), d = sub(point, view.position), depth = dot(d, forward);
  return { x: view.width / 2 + (pixels * dot(d, right)) / depth, y: view.height / 2 - (pixels * dot(d, up)) / depth, depth };
}

/** The line of sight through a screen position. */
export function sight(view: View, x: number, y: number): Ray {
  const { forward, right, up, pixels } = axes(view);
  return { origin: view.position, direction: unit(add(forward, add(times(right, (x - view.width / 2) / pixels), times(up, (view.height / 2 - y) / pixels)))) };
}

/** Model length that covers one pixel at this point. */
export const perPixel = (view: View, point: number[]) => { const { forward, pixels } = axes(view); return Math.abs(dot(sub(point, view.position), forward)) / pixels; };
