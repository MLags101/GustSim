"""Watertight shrink-wrap for CAD that conservative repair cannot close.

Conservative preparation (`geometry.prepare`) deliberately never welds across STEP
instance boundaries, so a real assembly whose parts touch or interpenetrate keeps
non-manifold edges forever and can never satisfy the meshing gate. Wrapping trades
exact geometry for a guaranteed-closed surface: it rasterizes the triangle soup onto a
uniform grid, floods the exterior, and contours the boundary between outside and
everything else.

That makes it robust to exactly what blocks assemblies today -- open shells,
non-manifold junctions, interpenetrating bodies, duplicate and self-intersecting
triangles -- because none of those change which voxels the surface occupies.

The cost is honest and must stay visible to the user: **features thinner than the wrap
resolution are lost, and openings narrower than it are sealed.** Callers stamp the
resulting revision with `geometry_fidelity="wrapped"` and the resolution used, and that
label has to survive into the run manifest and every export.
"""
import numpy as np
import trimesh

from . import surface

# Wrapping is a geometry approximation, never an accuracy claim.
FIDELITY = "wrapped"


def _surface_samples(mesh, spacing):
    """Points covering every triangle densely enough that no voxel is skipped."""
    triangles = np.asarray(mesh.triangles, dtype=float)
    if not len(triangles):
        raise ValueError("Cannot wrap a surface with no triangles")
    a, b, c = triangles[:, 0], triangles[:, 1], triangles[:, 2]
    areas = np.linalg.norm(np.cross(b - a, c - a), axis=1) / 2
    # Roughly four samples per voxel cross-section, so a triangle cannot straddle a
    # voxel without marking it.
    counts = np.maximum(np.ceil(4 * areas / (spacing * spacing)).astype(np.int64), 1)
    index = np.repeat(np.arange(len(counts)), counts)
    rank = np.arange(int(counts.sum()), dtype=np.int64) - np.repeat(np.cumsum(counts) - counts, counts)
    span = np.repeat(counts, counts)
    r1 = (rank + 0.5) / span
    r2 = _radical_inverse(rank, 3)
    root = np.sqrt(r1)
    w0, w1, w2 = (1 - root), root * (1 - r2), root * r2
    points = a[index] * w0[:, None] + b[index] * w1[:, None] + c[index] * w2[:, None]
    # Triangle corners guarantee the extremes are covered too.
    corners = triangles.reshape(-1, 3)
    corner_index = np.repeat(np.arange(len(triangles)), 3)
    return np.vstack([points, corners]), np.concatenate([index, corner_index])


def _radical_inverse(n, base):
    result = np.zeros(len(n), dtype=float)
    scale = 1.0
    remaining = n.astype(np.int64).copy()
    while remaining.any():
        scale /= base
        result += (remaining % base) * scale
        remaining //= base
    return result


# Grids of this many cells keep a whole wrap within about 1.5 GB and a few minutes.
MAX_VOXELS = 80_000_000
# Wrapped vertices this close to the CAD (in cells) are placed on it.
PROJECTION_REACH = 1.5


def plan(mesh, resolution=256, budget=MAX_VOXELS, pad=6):
    """Choose a voxel size: `resolution` cells across the longest side, coarser only when the
    whole grid would need more than `budget` cells."""
    extent = np.asarray(mesh.extents, dtype=float)
    longest = float(extent.max())
    if not np.isfinite(longest) or longest <= 0:
        raise ValueError("Cannot wrap degenerate geometry")
    spacing = longest / max(int(resolution), 8)
    while np.prod(np.ceil(extent / spacing) + 2 * pad + 1) > budget:
        spacing *= 1.02
    return spacing


def polydata(mesh):
    from vtkmodules.util.numpy_support import numpy_to_vtk, numpy_to_vtkIdTypeArray
    from vtkmodules.vtkCommonCore import vtkPoints
    from vtkmodules.vtkCommonDataModel import vtkCellArray, vtkPolyData
    points = vtkPoints()
    points.SetData(numpy_to_vtk(np.ascontiguousarray(mesh.vertices, dtype=float), deep=True))
    cells = vtkCellArray()
    faces = np.asarray(mesh.faces, dtype=np.int64)
    cells.SetCells(len(faces), numpy_to_vtkIdTypeArray(np.column_stack([np.full(len(faces), 3), faces]).ravel(), deep=True))
    poly = vtkPolyData()
    poly.SetPoints(points)
    poly.SetPolys(cells)
    return poly


def triangles_of(poly):
    from vtkmodules.util.numpy_support import vtk_to_numpy
    return trimesh.Trimesh(vtk_to_numpy(poly.GetPoints().GetData()).astype(float),
                           vtk_to_numpy(poly.GetPolys().GetConnectivityArray()).reshape(-1, 3).astype(np.int64), process=False)


class Nearest:
    """Closest point and triangle of a surface."""

    def __init__(self, mesh):
        from vtkmodules.vtkCommonDataModel import vtkStaticCellLocator
        self.poly = polydata(mesh)  # the locator does not own it
        self.locator = vtkStaticCellLocator()
        self.locator.SetDataSet(self.poly)
        self.locator.BuildLocator()

    def __call__(self, points, reach=None):
        """(closest points, triangle or -1, distance); a finite `reach` limits the search."""
        from vtkmodules.vtkCommonCore import reference
        from vtkmodules.vtkCommonDataModel import vtkGenericCell
        cell, face, sub, squared, inside = vtkGenericCell(), reference(0), reference(0), reference(0.0), reference(0)
        out, index, distance, spot = np.array(points, dtype=float), np.full(len(points), -1, dtype=np.int64), np.full(len(points), np.inf), [0.0]*3
        for i, point in enumerate(np.asarray(points, dtype=float).tolist()):
            if reach is None:
                self.locator.FindClosestPoint(point, spot, cell, face, sub, squared)
            elif not self.locator.FindClosestPointWithinRadius(point, reach, spot, cell, face, sub, squared, inside):
                continue
            out[i], index[i], distance[i] = spot, face.get(), squared.get()
        return out, index, np.sqrt(distance)


def decimate(mesh, limit):
    """Reduce a surface to about `limit` triangles. Returns (mesh, nearest source triangle of each)."""
    out, _, _ = _cleaned(_quadric(mesh, limit))
    if not len(out.faces) or len(out.faces) > limit:
        raise ValueError(f"The surface could not be simplified to {limit:,} triangles; export it with fewer triangles")
    return out, Nearest(mesh)(out.triangles_center)[1]


def _cleaned(mesh):
    return surface.clean(mesh, np.zeros(len(mesh.faces), dtype=np.int32))


def _quadric(mesh, limit):
    from vtkmodules.vtkFiltersCore import vtkQuadricDecimation
    reduce = vtkQuadricDecimation()
    reduce.SetInputData(polydata(mesh))
    reduce.SetTargetReduction(1 - 0.95*limit/len(mesh.faces))
    reduce.VolumePreservationOn()
    reduce.Update()
    return _trim_flaps(triangles_of(reduce.GetOutput()))


def _trim_flaps(mesh):
    """The reduction can leave a single triangle hanging on a closed surface: one of its edges is
    shared by three triangles and another by none. Taking it off restores the closed surface."""
    faces = np.asarray(mesh.faces)
    while len(faces):
        edges = np.sort(faces[:, [0, 1, 1, 2, 2, 0]].reshape(-1, 2), axis=1)
        _, index, count = np.unique(edges[:, 0].astype(np.int64)*len(mesh.vertices) + edges[:, 1], return_inverse=True, return_counts=True)
        shared = count[index.ravel()].reshape(-1, 3)
        flap = (shared == 1).any(axis=1) & (shared > 2).any(axis=1)
        if not flap.any():
            break
        faces = faces[~flap]
    if len(faces) == len(mesh.faces):
        return mesh
    trimmed = trimesh.Trimesh(mesh.vertices, faces, process=False)
    trimmed.remove_unreferenced_vertices()
    return trimmed


def project(mesh, source, reach):
    """Move the vertices of a wrap onto the CAD where it is within `reach`. A move that would turn
    a triangle over is taken back, so the surface stays as valid as it was."""
    start = np.asarray(mesh.vertices, dtype=float)
    target, _, distance = Nearest(source)(start, reach)
    faces = np.asarray(mesh.faces)
    def area_vectors(points):
        corners = points[faces]
        return np.cross(corners[:, 1] - corners[:, 0], corners[:, 2] - corners[:, 0])
    reference = area_vectors(start)
    size = np.einsum('ij,ij->i', reference, reference)
    moved = np.isfinite(distance)
    while moved.any():
        turned = np.einsum('ij,ij->i', reference, area_vectors(np.where(moved[:, None], target, start))) <= 1e-3*size
        back = np.zeros(len(start), dtype=bool)
        back[faces[turned].ravel()] = True
        if not (back & moved).any():
            break
        moved &= ~back
    return trimesh.Trimesh(np.where(moved[:, None], target, start), faces, process=False), float(moved.mean())


def leaked_parts(mesh, labels, solid, low, spacing):
    """Labels of bodies that should have an interior on this grid but are hollow in `solid`: the
    exterior flood got in. A body thinner than a few cells has no interior to check."""
    found = {}
    normals, centres, areas = np.asarray(mesh.face_normals), np.asarray(mesh.triangles_center), np.asarray(mesh.area_faces)
    generator = np.random.default_rng(0)
    order = np.argsort(labels, kind='stable')
    for members in np.split(order, np.flatnonzero(np.diff(labels[order])) + 1):
        area = areas[members].sum()
        if area < 50*spacing**2:
            continue
        piece = trimesh.Trimesh(mesh.vertices, mesh.faces[members], process=False)
        piece.remove_unreferenced_vertices()
        if 2*surface.closed_volume(piece)/area < 6*spacing:
            continue
        chosen = generator.choice(members, size=min(2000, 4*len(members)), p=areas[members]/area)
        inside = np.zeros(len(chosen), dtype=bool)
        # Triangle directions are not reliable in broken CAD, so look on both sides.
        for side in (1, -1):
            cell = np.floor((centres[chosen] + side*2.5*spacing*normals[chosen] - low)/spacing).astype(np.int64)
            cell = np.clip(cell, 0, np.asarray(solid.shape) - 1)
            inside |= solid[cell[:, 0], cell[:, 1], cell[:, 2]]
        if inside.mean() < 0.25:
            found[int(labels[members[0]])] = float(area)
    return found


def wrap(mesh, resolution=256, smoothing=20, target_triangles=None, close_gaps=2, labels=None, label_names=None):
    """Return `(watertight_mesh, info)` approximating `mesh` at the chosen resolution.

    `labels` names the component of every triangle, for messages. Raises ValueError when the
    result is not closed, so a failed wrap is reported as a blocked geometry rather than silently
    meshing something unusable.
    """
    from vtkmodules.vtkCommonDataModel import vtkImageData
    from vtkmodules.vtkFiltersCore import vtkFlyingEdges3D, vtkWindowedSincPolyDataFilter
    from vtkmodules.vtkImagingMorphological import vtkImageConnectivityFilter
    from vtkmodules.util.numpy_support import numpy_to_vtk, vtk_to_numpy

    # The padding must clear the gap-closing dilation, or the sealed surface reaches the
    # grid border, the exterior flood cannot get around the body, and the contour is cut
    # off at the image edge -- producing an open surface.
    # Closing a gap much wider than a fraction of the model distorts it badly, so bound
    # the dilation and report what was actually used.
    requested_gaps = int(close_gaps)
    close_gaps = max(0, min(requested_gaps, max(1, int(resolution) // 8)))
    pad = int(close_gaps) + 4
    spacing = plan(mesh, resolution, pad=pad)
    low = np.asarray(mesh.bounds[0], dtype=float) - spacing * pad
    high = np.asarray(mesh.bounds[1], dtype=float) + spacing * pad
    shape = (np.ceil((high - low) / spacing).astype(np.int64) + 1)

    occupied = np.zeros(tuple(shape), dtype=bool)
    samples, _ = _surface_samples(mesh, spacing)
    ijk = np.floor((samples - low) / spacing).astype(np.int64)
    del samples
    for axis in range(3):
        np.clip(ijk[:, axis], 0, shape[axis] - 1, out=ijk[:, axis])
    occupied[ijk[:, 0], ijk[:, 1], ijk[:, 2]] = True
    del ijk

    # Thicken the surface before flooding so gaps up to `close_gaps` voxels wide are
    # bridged; the same amount is eroded back afterwards so the wrap does not inflate.
    sealed = _dilate(occupied, close_gaps) if close_gaps else occupied

    def image(values, name):
        out = vtkImageData()
        out.SetDimensions(*(int(n) for n in shape))
        # A cell's value belongs to its centre, half a cell from its corner.
        out.SetOrigin(*(float(v) for v in low + 0.5*spacing))
        out.SetSpacing(spacing, spacing, spacing)
        # VTK image arrays are x-fastest; numpy is x-slowest.
        flat = numpy_to_vtk(np.ascontiguousarray(values.transpose(2, 1, 0)).ravel(), deep=True)
        flat.SetName(name)
        out.GetPointData().SetScalars(flat)
        return out

    # Flood the empty space from the padded border. Whatever the flood cannot reach is
    # enclosed by the surface, however messy that surface is.
    connectivity = vtkImageConnectivityFilter()
    connectivity.SetInputData(image((~sealed).astype(np.uint8), "free"))
    connectivity.SetScalarRange(1, 1)
    connectivity.SetExtractionModeToSeededRegions()
    connectivity.SetLabelModeToConstantValue()
    connectivity.SetLabelConstantValue(1)
    connectivity.SetSeedData(_corner_seeds(low + 0.5*spacing, low + spacing*(shape - 0.5)))
    connectivity.Update()
    outside = vtk_to_numpy(connectivity.GetOutput().GetPointData().GetScalars())
    solid = outside.reshape(int(shape[2]), int(shape[1]), int(shape[0])).transpose(2, 1, 0) == 0
    del connectivity, outside, sealed
    if close_gaps:
        solid = _erode(solid, close_gaps)
    if not solid.any():
        raise ValueError("Wrapping found no enclosed volume; the surface may be a single open sheet")
    # The flood entered a body through a hole: only its thin skin would be left. That is wrong
    # for the model as a whole, but one open bracket must not stop an assembly.
    labels = surface.shells(mesh) if labels is None else np.asarray(labels)
    leaks = leaked_parts(mesh, labels, solid, low, spacing)
    if sum(leaks.values()) > 0.2*mesh.area:
        named = [str((label_names or {}).get(k, "")) for k in sorted(leaks, key=lambda k: -leaks[k])[:3]]
        where = f" in {', '.join(n for n in named if n)}" if any(named) else ""
        raise ValueError(
            f"Wrapping leaked through an opening{where} wider than the wrap resolution, so no "
            "enclosed volume was formed. Use a larger gap-closing distance or a coarser wrap, "
            "or cap the opening in Geometry.")

    contour = vtkFlyingEdges3D()
    contour.SetInputData(image(solid.astype(np.uint8), "solid"))
    contour.SetValue(0, 0.5)
    contour.ComputeNormalsOff()
    contour.ComputeGradientsOff()
    contour.ComputeScalarsOff()
    contour.Update()
    poly = contour.GetOutput()
    if poly.GetNumberOfCells() == 0:
        raise ValueError("Wrapping produced an empty surface")
    del solid
    if smoothing:
        # Removes the voxel staircase without pulling the surface off the geometry.
        smooth = vtkWindowedSincPolyDataFilter()
        smooth.SetInputData(poly)
        smooth.SetNumberOfIterations(int(smoothing))
        smooth.SetPassBand(0.1)
        smooth.NonManifoldSmoothingOff()
        smooth.NormalizeCoordinatesOn()
        smooth.BoundarySmoothingOff()
        smooth.FeatureEdgeSmoothingOff()
        smooth.Update()
        poly = smooth.GetOutput()
    wrapped = triangles_of(poly)

    # Every body stays (a rotor or wheel is often detached); only specks of a few cells go.
    label = surface.shells(wrapped)
    volumes = np.abs(np.bincount(label, np.einsum('ij,ij->i', wrapped.triangles[:, 0], np.cross(wrapped.triangles[:, 1], wrapped.triangles[:, 2]))))/6
    specks = volumes < 8*spacing**3
    if specks.all():
        raise ValueError("Wrapping produced only specks; use a finer wrap resolution")
    if specks.any():
        wrapped.update_faces(~specks[label])
        wrapped.remove_unreferenced_vertices()

    # Enough triangles for the resolution that was asked for: the staircase needs far more.
    target_triangles = target_triangles or int(np.clip(1.2*mesh.area/spacing**2, 250_000, 1_000_000))
    fine = wrapped
    if len(wrapped.faces) > target_triangles:
        # A reduction that breaks the surface is tried once more, less far, before keeping them all.
        for limit in (target_triangles, 4*target_triangles):
            reduced = _quadric(fine, limit) if limit < len(fine.faces) else fine
            if surface.boundary_loops(reduced)[1] == 0:
                wrapped = reduced
                break
    # Projection moves points without merging them, so a closed surface stays closed.
    wrapped, share = project(wrapped, mesh, PROJECTION_REACH*spacing)
    wrapped = surface.orient(wrapped)
    if surface.boundary_loops(wrapped)[1]:
        raise ValueError("Wrapping did not produce a closed surface; try a finer wrap resolution")

    asked = float(np.max(mesh.extents))/max(int(resolution), 8)
    detail = (f"Closed surface built on a {spacing*1000:.3g} mm grid and placed on the CAD where it is that close. "
              "Features thinner than this are not represented and openings narrower than it are sealed.")
    if spacing > 1.01*asked:
        detail += f" The requested {asked*1000:.3g} mm needs more memory than is available, so a coarser grid was used."
    if leaks:
        named = ", ".join(str((label_names or {}).get(k, k)) for k in sorted(leaks, key=lambda k: -leaks[k])[:5])
        detail += f" Open parts kept as thin shells: {named}."
    info = {
        "fidelity": FIDELITY,
        "wrap_resolution_m": float(spacing),
        "requested_resolution_m": asked,
        "grid": [int(n) for n in shape],
        "shells_found": int(len(volumes)),
        "shells_dropped": int(specks.sum()),
        "leaked_parts": [str((label_names or {}).get(k, k)) for k in leaks],
        "on_cad_fraction": share,
        "triangles": int(len(wrapped.faces)),
        "source_triangles": int(len(mesh.faces)),
        "closed_gap_m": float(spacing * close_gaps),
        "close_gaps_voxels": int(close_gaps),
        "close_gaps_requested": requested_gaps,
        "volume_m3": float(abs(wrapped.volume)),
        "detail": detail,
    }
    return wrapped, info


def _corner_seeds(low, high):
    """Seed the flood at the eight padded corners, which are always outside the body.

    These are world coordinates: vtkImageConnectivityFilter locates seed points through
    the image geometry, so index coordinates would seed arbitrary interior voxels.
    """
    from vtkmodules.vtkCommonCore import vtkPoints
    from vtkmodules.vtkCommonDataModel import vtkPolyData
    points = vtkPoints()
    for x in (low[0], high[0]):
        for y in (low[1], high[1]):
            for z in (low[2], high[2]):
                points.InsertNextPoint(float(x), float(y), float(z))
    seeds = vtkPolyData()
    seeds.SetPoints(points)
    return seeds


def _dilate(mask, steps):
    """Grow a boolean mask by `steps` voxels along the 6 face neighbours."""
    grown = mask
    for _ in range(int(steps)):
        out = grown.copy()
        out[1:, :, :] |= grown[:-1, :, :]; out[:-1, :, :] |= grown[1:, :, :]
        out[:, 1:, :] |= grown[:, :-1, :]; out[:, :-1, :] |= grown[:, 1:, :]
        out[:, :, 1:] |= grown[:, :, :-1]; out[:, :, :-1] |= grown[:, :, 1:]
        grown = out
    return grown


def _erode(mask, steps):
    return ~_dilate(~mask, steps)


def assign_groups(wrapped, source, groups, spacing=None):
    """Carry patch identity onto the wrap: each wrapped triangle takes the surface of the nearest
    CAD triangle. Component selection, per-component forces and rotor patches all key off it."""
    groups = np.asarray(groups)
    if not len(groups) or not len(wrapped.faces):
        return np.zeros(len(wrapped.faces), dtype=np.int32)
    return groups[Nearest(source)(wrapped.triangles_center)[1]].astype(np.int32)
