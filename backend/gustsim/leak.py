"""Openings in the surface: how they compare with the mesh, and whether the mesh leaked.

snappyHexMesh keeps every cell that the point inside the fluid can reach. An opening narrower than
the local cell is normally bridged, a wider one lets the fluid into the body. Neither is certain,
so points inside the open parts are tested against the finished mesh before anything is solved.
"""
import numpy as np
import trimesh

from . import surface

MODES = ("refuse", "as_is", "flow_through")
PROBES = 60          # per open component
LEAK_FRACTION = 0.1
SURFACE_PROBES = 200     # per surface
LOST_OFFSET = 0.12       # of a surface cell, to either side of the surface
COVERED_FRACTION = 0.05  # of a surface missing from the mesh may touch the fluid
LOST_FRACTION = 0.3      # of a surface that must be missing before it is reported


def closed(meta):
    diagnostics = meta["diagnostics"]
    return bool(diagnostics.get("closed", diagnostics["watertight"]))


def assess(spec, meta, cell):
    """(status, message) for the openings of a model, or None when it is closed. `cell` is the
    surface cell size in metres."""
    if closed(meta):
        return None
    found = meta["diagnostics"].get("openings")
    advice = "Fix automatically closes most models; you can also cap or wrap the openings"
    if not found or spec.schema_version < 2 or spec.mode != "external":
        return "fail", f"Prepare a closed surface before meshing. {advice}."
    widest, count = found[0]["width_m"], meta["diagnostics"].get("opening_count", len(found))
    size = f"{count} opening{'s' if count != 1 else ''}, the widest {widest*1000:.3g} mm"
    if widest < cell:
        return "review", (f"The surface has {size}, narrower than the {cell*1000:.3g} mm surface cell, so the mesh should bridge "
                          "them. A leak check runs after meshing and blocks the solve if flow got inside.")
    if spec.mesh.open_surfaces == "as_is":
        return "review", (f"The surface has {size}, and is meshed as it is. Open sheets become thin walls with flow on both sides. "
                          "A leak check runs after meshing and blocks the solve if flow got inside a body.")
    if spec.mesh.open_surfaces == "flow_through":
        return "review", f"The surface has {size}, and is meshed as it is, with flow inside the open parts."
    return "fail", (f"The surface has {size}, wider than the {cell*1000:.3g} mm surface cell, so flow would enter the model. "
                    f"{advice}, or choose to mesh the surface as it is.")


def winding(points, triangles):
    """Generalised winding number of a triangle soup at each point: 1 inside, 0 outside, and in
    between near an opening. Direction of the triangles must be consistent, not outward."""
    out = np.zeros(len(points))
    for start in range(0, len(triangles), 4000):
        corners = triangles[start:start + 4000][None] - points[:, None, None]
        length = np.linalg.norm(corners, axis=3)
        a, b, c = corners[:, :, 0], corners[:, :, 1], corners[:, :, 2]
        triple = np.einsum('ijk,ijk->ij', a, np.cross(b, c))
        bottom = (length.prod(axis=2) + np.einsum('ijk,ijk->ij', a, b)*length[:, :, 2]
                  + np.einsum('ijk,ijk->ij', b, c)*length[:, :, 0] + np.einsum('ijk,ijk->ij', c, a)*length[:, :, 1])
        out += np.arctan2(triple, bottom).sum(axis=1)
    return np.abs(out)/(2*np.pi)


def probes(mesh, groups, meta, cell):
    """[(component name, points)] well inside every open component. A sheet without an inside has
    no points, and nothing to leak into."""
    from .geometry import component_masks
    names = {p["group"]: p["name"] for p in meta["patches"]}
    generator, out = np.random.default_rng(0), []
    for name, members in component_masks(meta, groups, names):
        piece = trimesh.Trimesh(mesh.vertices, np.asarray(mesh.faces)[members], process=False)
        piece.remove_unreferenced_vertices()
        if not surface.boundary_loops(piece)[1]:
            continue
        triangles = np.asarray(piece.triangles)
        low, high = piece.bounds
        candidates = low + generator.random((250, 3))*(high - low)
        inside = candidates[winding(candidates, triangles) > 0.75]
        if len(inside):
            from .wrap import Nearest
            inside = inside[Nearest(piece)(inside)[2] > 1.5*cell]
        out.append((name, inside[:PROBES]))
    return out


def internal_mesh(case):
    """The volume cells of a case, without any fields."""
    from vtkmodules.vtkIOGeometry import vtkOpenFOAMReader
    reader = vtkOpenFOAMReader()
    reader.SetFileName(str(case/"gustsim.foam"))
    reader.SetSkipZeroTime(False)
    reader.UpdateInformation()
    reader.DisableAllCellArrays()
    reader.DisableAllPatchArrays()
    reader.SetPatchArrayStatus("internalMesh", 1)
    reader.Update()
    return reader.GetOutput().GetBlock(0)


def in_mesh(dataset, points):
    """Whether each point lies in a cell of a VTK volume mesh."""
    from vtkmodules.vtkCommonDataModel import vtkStaticCellLocator
    locator = getattr(dataset, "gustsim_locator", None)
    if locator is None:
        locator = vtkStaticCellLocator()
        locator.SetDataSet(dataset)
        locator.BuildLocator()
        dataset.gustsim_locator = locator
    return np.array([locator.FindCell(point) >= 0 for point in np.asarray(points, dtype=float).tolist()], dtype=bool)


def surface_states(mesh, groups, patches, contains, cell):
    """How much of each surface the mesh kept: {name: {"fluid", "lost"}}, fractions of its area.

    `fluid`: the flow is right at the surface. None at all means other parts cover it, or it faces
    gaps narrower than the cells. `lost`: the flow is on both sides, so the part is not there in
    the mesh, because it is thinner than the cells."""
    generator, out = np.random.default_rng(0), {}
    for patch in patches:
        members = np.flatnonzero(groups == patch["group"])
        area = mesh.area_faces[members]
        if not area.sum() > 0:
            continue
        members = generator.choice(members, SURFACE_PROBES, p=area/area.sum())
        centers, step = mesh.triangles_center[members], LOST_OFFSET*cell*mesh.face_normals[members]
        front, back = contains(centers + step), contains(centers - step)
        out[patch["name"]] = {"fluid": round(float((front | back).mean()), 3), "lost": round(float((front & back).mean()), 3)}
    return out


def judge(probed, contains, mode):
    """The leak finding. `contains(points)` says which points lie in fluid cells."""
    listed, checked = [], 0
    for name, points in probed:
        if not len(points):
            continue
        checked += 1
        wet = contains(points)
        if wet.sum() >= max(1, LEAK_FRACTION*len(points)):
            listed.append({"component": name, "points": int(len(points)), "in_fluid": int(wet.sum()), "example": points[wet][0].tolist()})
    if listed:
        where = "; ".join(f"{l['component']}, near ({', '.join(f'{v:.4g}' for v in l['example'])}) m" for l in listed[:5])
        if mode == "flow_through":
            status, detail = "review", f"Flow enters open parts, as you chose: {where}"
        else:
            status, detail = "fail", f"The mesh leaked: fluid cells inside {where}. Close the opening (Fix automatically, cap or wrap), or refine the mesh if the gap is not real"
    elif checked:
        status, detail = "pass", f"No fluid cells inside the {checked} open component(s) that have an inside"
    else:
        status, detail = "review", "The open parts are sheets without an inside, so there was nothing to check for leaks"
    return {"status": status, "detail": detail, "components": listed, "checked": checked}


def check(spec, meta, mesh, groups, dataset, cell):
    """The leak check on a finished mesh; None when the surface is closed."""
    if closed(meta) or spec.mode != "external":
        return None
    return judge(probes(mesh, groups, meta, cell), lambda points: in_mesh(dataset, points), spec.mesh.open_surfaces)


def inspect(case):
    """What the finished mesh of a v2 case did with the model: leaks, covered and lost surfaces."""
    from . import db
    from .geometry import load
    from .models import SimulationSpec
    from .validation import layer_plan
    spec = SimulationSpec.model_validate_json((case/"simulation.json").read_text(encoding="utf-8"))
    cell = layer_plan(spec)["surface_cell_m"]
    meta, (mesh, groups) = db.geometry(spec.geometry_id), load(spec.geometry_id)
    dataset = internal_mesh(case)
    walls = {b.patch for b in spec.boundaries if b.kind in ("wall", "moving_wall", "rotating_wall", "slip")}
    # An open sheet has flow on both sides when it is meshed correctly.
    walls -= {name for opening in meta["diagnostics"].get("openings") or [] for name in opening.get("patches", [])}
    return {"leak": check(spec, meta, mesh, groups, dataset, cell), "cell_m": cell,
            "surfaces": surface_states(mesh, groups, [p for p in meta["patches"] if p["name"] in walls],
                                       lambda points: in_mesh(dataset, points), cell)}


def run(case, timeout=600):
    """`inspect` in a process of its own: a crash in VTK must not take the worker down."""
    import json
    import subprocess
    import sys
    import tempfile
    from pathlib import Path
    with tempfile.TemporaryDirectory() as folder:
        out = Path(folder)/"inspection.json"
        done = subprocess.run([sys.executable, "-m", "gustsim.leak", str(case), str(out)], capture_output=True, text=True, timeout=timeout)
        if done.returncode or not out.is_file():
            raise RuntimeError((done.stderr.strip().splitlines() or ["no output"])[-1])
        return json.loads(out.read_text(encoding="utf-8"))


if __name__ == "__main__":
    import json
    import sys
    from pathlib import Path
    Path(sys.argv[2]).write_text(json.dumps(inspect(Path(sys.argv[1]))), encoding="utf-8")
