import { ApiError } from './client';
import type { SceneData, Vec3 } from './types';

/** Read /geometry/{id}/scene.bin (backend geometry.scene_binary): a little-endian header length,
 *  the JSON header, then float32 points, uint32 triangles and int32 surface groups. The arrays
 *  are views of the response, so a model with millions of triangles is not copied. */
export function decodeScene(buffer: ArrayBuffer): SceneData {
  const damaged = () => new Error('The 3D geometry arrived incomplete');
  if (buffer.byteLength < 4) throw damaged();
  const start = 4 + new DataView(buffer).getUint32(0, true);
  if (start > buffer.byteLength) throw damaged();
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 4, start - 4))) as { points: number; triangles: number; center: Vec3; patches: SceneData['patches'] };
  const triangles = start + 12 * header.points, groups = triangles + 12 * header.triangles;
  if (groups + 4 * header.triangles !== buffer.byteLength) throw damaged();
  return { center: header.center, patches: header.patches, points: new Float32Array(buffer, start, 3 * header.points),
    triangles: new Uint32Array(buffer, triangles, 3 * header.triangles), groups: new Int32Array(buffer, groups, header.triangles) };
}

export async function loadScene(id: string, signal?: AbortSignal): Promise<SceneData> {
  const response = await fetch(`/api/geometry/${id}/scene.bin`, { signal });
  if (!response.ok) {
    const body = await response.json().catch(() => ({ detail: response.statusText }));
    throw new ApiError(response.status, body.detail ?? body);
  }
  return decodeScene(await response.arrayBuffer());
}
