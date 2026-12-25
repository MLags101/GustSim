"""Immutable triangulated geometry revisions and conservative preparation."""
import hashlib
import io
import json
import math
import shutil
from pathlib import Path
import numpy as np
import trimesh
from . import config, db, surface
from .models import Prepare, Primitive
from .surface import boundary_loops, connected_groups, diagnose  # noqa: F401 (part of this module's interface)

UNITS = {"m": 1.0, "mm": 0.001, "cm": 0.01, "in": 0.0254}
IMPORT_SUFFIXES = {".stl": "stl", ".obj": "obj", ".ply": "ply", ".gltf": "gltf", ".glb": "glb",
                   ".step": "step", ".stp": "step", ".iges": "iges", ".igs": "iges"}

def revision_path(identifier):
    if len(identifier) != 32 or any(c not in "0123456789abcdef" for c in identifier):
        raise ValueError("Invalid geometry identifier")
    return config.DATA / "geometry" / identifier

def load(identifier):
    with np.load(revision_path(identifier) / "mesh.npz", allow_pickle=False) as a:
        return trimesh.Trimesh(a["vertices"], a["faces"], process=False), a["groups"].copy()

def projected_area(mesh, direction, resolution=512, budget=8_000_000):
    """Silhouette area of the mesh on the plane normal to `direction`, in m^2.

    Deterministic stratified rasterization: every triangle is projected and sampled
    on a fixed lattice dense enough to cover each grid cell it touches, then the
    union of covered cells is measured. Unlike 0.5*sum(|n.d|*A) this does not
    double-count concave features (wheel wells, ducts), and unlike a bounding-box
    face it follows the actual travel direction. It tolerates open and
    non-manifold surfaces, so it also works on wrapped or partially prepared CAD.
    """
    d = np.asarray(direction, dtype=float)
    norm = np.linalg.norm(d)
    if norm < 1e-12:
        raise ValueError("Projection direction must be nonzero")
    d = d / norm
    helper = np.array([0.0, 0.0, 1.0]) if abs(d[2]) < 0.9 else np.array([1.0, 0.0, 0.0])
    u = np.cross(d, helper); u /= np.linalg.norm(u)
    v = np.cross(d, u)
    flat = np.asarray(mesh.vertices, dtype=float) @ np.column_stack([u, v])
    tri = flat[np.asarray(mesh.faces)]
    if not len(tri):
        return 0.0
    low = tri.reshape(-1, 2).min(axis=0); high = tri.reshape(-1, 2).max(axis=0)
    extent = high - low
    if not np.all(np.isfinite(extent)) or extent.max() <= 0:
        return 0.0
    a, b, c = tri[:, 0], tri[:, 1], tri[:, 2]
    edge1, edge2 = b - a, c - a
    area = 0.5 * np.abs(edge1[:, 0]*edge2[:, 1] - edge1[:, 1]*edge2[:, 0])
    live = area > 0
    if not live.any():
        return 0.0
    a, b, c, area = a[live], b[live], c[live], area[live]
    # Four samples per covered cell resolves cell-boundary coverage well below 1%.
    # Heavily overlapping geometry can exceed the sample budget, so coarsen the grid
    # rather than thinning the samples: density per cell must stay constant or large
    # triangles get undercounted.
    cell = extent.max() / max(resolution, 1)
    for _ in range(8):
        required = 4 * float(area.sum()) / (cell*cell) + len(area)
        if required <= budget:
            break
        cell *= math.sqrt(required / budget)
    shape = np.maximum(np.ceil(extent / cell).astype(np.int64) + 1, 1)
    counts = np.maximum(np.ceil(4 * area / (cell*cell)).astype(np.int64), 1)
    total = int(counts.sum())
    index = np.repeat(np.arange(len(counts)), counts)
    # Deterministic van der Corput / Halton lattice in barycentric coordinates.
    rank = np.arange(total, dtype=np.int64) - np.repeat(np.cumsum(counts) - counts, counts)
    span = np.repeat(counts, counts)
    r1 = (rank + 0.5) / span
    r2 = _radical_inverse(rank, 3)
    root = np.sqrt(r1)
    w0, w1, w2 = (1 - root), root * (1 - r2), root * r2
    points = a[index]*w0[:, None] + b[index]*w1[:, None] + c[index]*w2[:, None]
    ij = np.floor((points - low) / cell).astype(np.int64)
    np.clip(ij[:, 0], 0, shape[0]-1, out=ij[:, 0])
    np.clip(ij[:, 1], 0, shape[1]-1, out=ij[:, 1])
    covered = np.zeros(int(shape[0])*int(shape[1]), dtype=bool)
    covered[ij[:, 0]*shape[1] + ij[:, 1]] = True
    return float(covered.sum()) * cell * cell


def _radical_inverse(n, base):
    result = np.zeros(len(n), dtype=float)
    scale = 1.0
    remaining = n.astype(np.int64).copy()
    while remaining.any():
        scale /= base
        result += (remaining % base) * scale
        remaining //= base
    return result


def load_detail(identifier):
    """The CAD face number of every triangle, when the revision groups its surfaces by component."""
    with np.load(revision_path(identifier) / "mesh.npz", allow_pickle=False) as a:
        return a["detail"].copy() if "detail" in a.files else None


def file_digest(content):
    digest = hashlib.sha256()
    if isinstance(content, (str, Path)):
        with open(content, "rb") as handle:
            for block in iter(lambda: handle.read(1 << 20), b""):
                digest.update(block)
    else:
        digest.update(content)
    return digest.hexdigest()


def save(mesh, groups, names, filename, parent=None, operations=None, source=None, confirmed=False, extra=None, detail=None):
    """Store a new revision. `source` is the original file, as bytes or as a path to copy."""
    if not len(mesh.faces) or not np.isfinite(mesh.vertices).all():
        raise ValueError("The geometry contains no usable triangles or non-finite coordinates")
    if len(mesh.faces) > config.MAX_TRIANGLES:
        raise ValueError(f"Geometry exceeds the limit of {config.MAX_TRIANGLES:,} triangles; simplify or tessellate more coarsely")
    identifier = db.uid()
    folder = revision_path(identifier)
    folder.mkdir(parents=True)
    groups = np.asarray(groups, dtype=np.int32)
    arrays = {"vertices": mesh.vertices, "faces": mesh.faces, "groups": groups}
    if detail is not None:
        arrays["detail"] = np.asarray(detail, dtype=np.int32)
    np.savez_compressed(folder / "mesh.npz", **arrays)
    mesh.export(folder / "preview.stl")
    if source is not None:
        kept = folder / ("source" + Path(filename).suffix.lower())
        if isinstance(source, (str, Path)):
            shutil.copyfile(source, kept)
        else:
            kept.write_bytes(source)
    digest = hashlib.sha256(mesh.vertices.tobytes()+mesh.faces.tobytes()+groups.tobytes()).hexdigest()
    counts = np.bincount(groups)
    meta = {"id": identifier, "parent_id": parent, "filename": filename, "sha256": digest,
            "source_sha256": file_digest(source) if source is not None else (db.geometry(parent).get("source_sha256") if parent else None),
            "units": "m", "units_confirmed": confirmed, "bounds": mesh.bounds.tolist(),
            "dimensions": mesh.extents.tolist(), "triangles": len(mesh.faces), "vertices": len(mesh.vertices),
            "patches": [{"name": names[int(g)], "group": int(g), "triangles": int(counts[g])} for g in np.flatnonzero(counts)],
            "operations": operations or [], "diagnostics": diagnose(mesh), **(extra or {})}
    for opening in meta["diagnostics"].get("openings", []):
        # Name the surfaces around each opening, so the interface can show whose it is.
        touching = np.unique(groups[(mesh.faces == opening.pop("vertex")).any(axis=1)])
        opening["patches"] = [names[int(g)] for g in touching]
    if detail is not None:
        meta["cad_faces_available"] = True
    (folder / "metadata.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
    return db.save_geometry(meta)

def adopt_surface(parent_id, filename, content, fidelity, operation):
    """Store an STL that is already in metres as a child revision (a morphed surface).

    The parent revision is not modified. `fidelity` is recorded on the new revision and follows
    every later run, the same way a wrapped revision does."""
    try:
        mesh = trimesh.load(io.BytesIO(content), file_type="stl", force="mesh", process=True)
    except Exception as e:
        raise ValueError("Cannot read the morphed surface: " + str(e)) from e
    if not len(mesh.faces):
        raise ValueError("The morphed surface has no triangles")
    groups = connected_groups(mesh)
    return save(mesh, groups, {int(g): f"surface_{g}" for g in np.unique(groups)}, filename,
                parent=parent_id, operations=[operation], source=content, confirmed=True,
                extra={"geometry_fidelity": fidelity})


PLAUSIBLE_SIZE_M = (0.005, 50.0)


def unit_hint(extent_m, units):
    """A unit suggestion when a mesh file's largest extent is implausible under the chosen unit
    (a model exported in metres and read as millimetres is a fraction of a millimetre across).
    Mesh formats carry no units, so this is a hint, never an automatic change. The suggestion
    is the unit that puts the model closest to 0.3 m (log scale). After Slipstream (MIT)."""
    low, high = PLAUSIBLE_SIZE_M
    extent_m = float(extent_m)
    if not extent_m > 0 or low <= extent_m <= high or units not in UNITS:
        return None
    raw = extent_m/UNITS[units]
    options = [(abs(np.log10(raw*scale/0.3)), name) for name, scale in UNITS.items()
               if name != units and low <= raw*scale <= high]
    suggest = min(options)[1] if options else None
    return {'size_m': extent_m, 'units': units, 'suggest': suggest,
            'scale': UNITS[suggest]/UNITS[units] if suggest else None,
            'detail': f'The model is {extent_m:.3g} m across in {units}, which is implausible'
                      + (f'; it is {raw*UNITS[suggest]:.3g} m in {suggest}.' if suggest else '.')}


def import_file(filename, content, units="auto", deflection="auto", **options):
    """Import any supported CAD or mesh format into an immutable revision (see cadimport.py)."""
    from .cadimport import import_file as run
    return run(filename, content, units, deflection, **options)


def import_stl(filename, content, units):
    from .cadimport import import_stl as run
    return run(filename, content, units)


def import_step(filename, content, deflection="auto", reader="step"):
    from .cadimport import import_step as run
    return run(filename, content, deflection, reader)


def export_revision(identifier, fmt):
    """The exact triangulated geometry of a revision, for download (SI metres)."""
    if fmt not in ("stl", "obj", "glb"):
        raise ValueError("Export formats: stl, obj, glb")
    meta = db.geometry(identifier)
    mesh, groups = load(identifier)
    target = config.DATA / "exports" / f"geometry-{identifier}.{fmt}"
    target.parent.mkdir(parents=True, exist_ok=True)
    if fmt == "glb":
        scene = trimesh.Scene()
        from .cadimport import Y_UP_TO_Z_UP
        to_gltf = np.linalg.inv(Y_UP_TO_Z_UP)  # glTF is defined with Y up
        for patch in meta["patches"]:
            part = mesh.submesh([np.flatnonzero(groups == patch["group"])], append=True)
            part.apply_transform(to_gltf)
            scene.add_geometry(part, node_name=patch["name"], geom_name=patch["name"])
        data = scene.export(file_type="glb")
    else:
        data = mesh.export(file_type=fmt)
    target.write_bytes(data if isinstance(data, bytes) else data.encode())
    return target


def cap(mesh, indices):
    """Triangulate a planar opening with VTK, including concave polygons."""
    import vtk
    from vtk.util.numpy_support import vtk_to_numpy
    pts = vtk.vtkPoints()
    for p in mesh.vertices[indices]:
        pts.InsertNextPoint(*p)
    lines = vtk.vtkCellArray()
    for i in range(len(indices)):
        lines.InsertNextCell(2)
        lines.InsertCellPoint(i)
        lines.InsertCellPoint((i+1)%len(indices))
    poly = vtk.vtkPolyData()
    poly.SetPoints(pts)
    poly.SetLines(lines)
    triangulator = vtk.vtkContourTriangulator()
    triangulator.SetInputData(poly)
    triangulator.Update()
    cells = vtk_to_numpy(triangulator.GetOutput().GetPolys().GetData()).reshape(-1,4)[:,1:]
    if not len(cells):
        raise ValueError("Opening could not be triangulated")
    return np.asarray(indices)[cells]

def component_masks(meta, groups, names):
    """(name, triangle mask) of every component that has surfaces, then of whatever is left."""
    from .cadimport import leaves
    owner = np.full(int(groups.max()) + 1 if len(groups) else 1, -1)
    group_of, listed = {n: g for g, n in names.items()}, leaves(meta.get('parts'))
    for index, part in enumerate(listed):
        for patch in part['patches']:
            if group_of.get(patch, len(owner)) < len(owner) and owner[group_of[patch]] < 0:
                owner[group_of[patch]] = index
    label = owner[groups]
    order = np.argsort(label, kind='stable')
    for members in np.split(order, np.flatnonzero(np.diff(label[order])) + 1) if len(order) else []:
        index = int(label[members[0]])
        yield (listed[index]['name'] if index >= 0 else meta.get('filename', 'geometry')), members


def rebuild(mesh, meta, groups, names, change):
    """Apply `change(piece) -> (piece, source triangle of each triangle)` component by component:
    vertices are never joined across components, including touching bodies."""
    pieces, sources = [], []
    for name, members in component_masks(meta, groups, names):
        piece = trimesh.Trimesh(mesh.vertices, np.asarray(mesh.faces)[members], process=False)
        piece.remove_unreferenced_vertices()
        piece, source = change(name, piece)
        if len(piece.faces):
            pieces.append(piece)
            sources.append(members[source])
    if not pieces:
        raise ValueError("No usable triangles are left after cleaning")
    return trimesh.util.concatenate(pieces), np.concatenate(sources)


def tidy(name, piece):
    """Remove triangles that carry no geometry and point every body outwards."""
    piece, index, _ = surface.clean(piece, np.arange(len(piece.faces)))
    repeated = surface.repeated_faces(piece.faces, len(piece.vertices))
    piece.update_faces(~repeated)
    piece.remove_unreferenced_vertices()
    return surface.orient(piece), index[~repeated]


def sew_open_edges(steps):
    """Join hairline gaps (surfaces that meet but were not connected), gentlest tolerance first."""
    def change(name, piece):
        everything = np.arange(len(piece.faces))
        before = surface.boundary_loops(piece)[1]
        if not before:
            return piece, everything
        sewn = piece
        for fraction in (1e-5, 1e-4, 1e-3):
            sewn = surface.sew(sewn, fraction*float(np.linalg.norm(piece.extents))) or sewn
        if sewn is piece:
            return piece, everything
        sewn, index, _ = surface.clean(sewn, everything)
        after = surface.boundary_loops(sewn)[1]
        steps.append({'step': 'sew', 'component': name, 'open_edges': [before, after]})
        return surface.orient(sewn), index
    return change


def cap_flat_openings(steps):
    """Close missing flat faces (a lid, the end of a tube) exactly, so the CAD stays as it is."""
    def change(name, piece):
        everything = np.arange(len(piece.faces))
        loops, before, folded = surface.boundary_loops(piece)
        flat = [l for l in loops if l["planar"]]
        # Rings (a tube wall without its end) need an annulus; two lids would close the bore as well.
        def nested(a, b):
            offset = np.subtract(b["center"], a["center"])
            return (abs(np.dot(a["normal"], b["normal"])) > 0.999 and abs(np.dot(offset, a["normal"])) < 1e-3*max(a["size_m"], b["size_m"])
                    and np.linalg.norm(offset) < 0.5*max(a["size_m"], b["size_m"]))
        flat = [l for l in flat if not any(nested(l, other) for other in loops if other is not l)]
        if not flat:
            return piece, everything
        faces, source = [piece.faces], [everything]
        for loop in flat:
            try:
                lid = cap(piece, loop["vertices"])
            except ValueError:
                continue
            edge = np.isin(piece.faces, loop["vertices"]).sum(axis=1) >= 2
            faces.append(lid)
            source.append(np.full(len(lid), int(np.flatnonzero(edge)[0])))
        closed = trimesh.Trimesh(piece.vertices, np.concatenate(faces), process=False)
        _, after, now_folded = surface.boundary_loops(closed)
        if after >= before or now_folded > folded:
            return piece, everything
        steps.append({'step': 'cap', 'component': name, 'openings': len(faces) - 1, 'open_edges': [before, after]})
        return surface.orient(closed), np.concatenate(source)
    return change


def closing_cells(piece, resolution, minimum):
    """Gap-closing distance, in wrap cells, that bridges the widest opening of a surface."""
    width = max((o['width_m'] for o in surface.openings(piece)), default=0.0)
    return width, int(np.clip(np.ceil(width/(2*float(max(piece.extents))/resolution)) + 1, minimum, max(1, resolution//8)))


def wrap_open_components(request, steps, wrapped):
    """Rebuild only the components that are still open, so the others keep their exact CAD."""
    from . import wrap as wrapping
    def change(name, piece):
        everything = np.arange(len(piece.faces))
        opened = surface.boundary_loops(piece)[1]
        if not opened and piece.is_winding_consistent:
            return piece, everything
        width, gaps = closing_cells(piece, request.wrap_resolution, request.wrap_close_gaps)
        try:
            closed, info = wrapping.wrap(piece, resolution=request.wrap_resolution, close_gaps=gaps, target_triangles=max(20_000, min(4*len(piece.faces), 250_000)))
        except ValueError as e:
            steps.append({'step': 'wrap_component', 'component': name, 'failed': str(e)})
            return piece, everything
        steps.append({'step': 'wrap_component', 'component': name, 'open_edges': [opened, 0], 'widest_opening_m': width})
        wrapped.append({'component': name, **info})
        return closed, wrapping.Nearest(piece)(closed.triangles_center)[1]
    return change


def fix_automatically(meta, mesh, groups, names, request):
    """Clean, sew, cap flat openings, rebuild the components that are still open, and wrap the whole model only when
    that is not enough. Returns (mesh, source triangle of each triangle, request with the full wrap
    switched on if it is needed, steps, rebuilt components)."""
    wrapped = []
    steps, total = [], len(mesh.faces)
    mesh, source = rebuild(mesh, meta, groups, names, tidy)
    steps.append({'step': 'clean', 'removed_triangles': total - len(mesh.faces)})
    if surface.boundary_loops(mesh)[1]:
        mesh, index = rebuild(mesh, meta, groups[source], names, sew_open_edges(steps))
        source = source[index]
    if surface.boundary_loops(mesh)[1]:
        mesh, index = rebuild(mesh, meta, groups[source], names, cap_flat_openings(steps))
        source = source[index]
    if surface.boundary_loops(mesh)[1] or not mesh.is_winding_consistent:
        mesh, index = rebuild(mesh, meta, groups[source], names, wrap_open_components(request, steps, wrapped))
        source = source[index]
    after = diagnose(mesh)
    steps.append({'step': 'check', 'open_edges': after['open_edges'], 'openings': after['opening_count'],
                  'nonmanifold_edges': after['nonmanifold_edges'], 'winding_consistent': after['winding_consistent']})
    if after['open_edges'] or not after['winding_consistent']:
        width, gaps = closing_cells(mesh, request.wrap_resolution, request.wrap_close_gaps)
        request = request.model_copy(update={'wrap': True, 'wrap_close_gaps': gaps})
        steps.append({'step': 'wrap', 'reason': f"{after['opening_count']} opening(s), the widest {width*1000:.3g} mm" if after['open_edges']
                      else 'the surface directions contradict each other'})
    return mesh, source, request, steps, wrapped


def prepare(identifier, request: Prepare, progress=lambda message, fraction=None: None):
    meta = db.geometry(identifier)
    mesh, groups = load(identifier)
    detail = load_detail(identifier)
    names = {p["group"]: p["name"] for p in meta["patches"]}
    original_groups, extra_steps, rebuilt = groups, None, []
    # `kept` follows every triangle back to the source revision through the steps below.
    kept = np.arange(len(groups))
    if request.keep_patches:
        if not set(request.keep_patches) <= set(names.values()):
            raise ValueError("Unknown selected wall surface")
        chosen = set(request.keep_patches)
        keep = np.isin(groups, [g for g,n in names.items() if n in chosen])
        mesh.update_faces(keep)
        mesh.remove_unreferenced_vertices()
        kept = kept[keep]
    if request.auto:
        progress('Cleaning and sewing', 0.2)
        mesh, source, request, extra_steps, rebuilt = fix_automatically(meta, mesh, groups[kept], names, request)
        kept = kept[source]
    elif request.repair:
        progress('Cleaning', 0.2)
        mesh, source = rebuild(mesh, meta, groups[kept], names, tidy)
        kept = kept[source]
    groups = original_groups[kept]
    detail = None if detail is None else detail[kept]
    split = {}
    if request.split_parts:
        if detail is None:
            raise ValueError("This revision has no separate CAD faces to split into")
        known = {p['id']: p for p in meta.get('parts', [])}
        if not set(request.split_parts) <= set(known):
            raise ValueError("Unknown component in the split selection")
        following = max(names) + 1
        for part_id in dict.fromkeys(request.split_parts):
            for patch in known[part_id]['patches']:
                group = next((g for g, n in names.items() if n == patch), None)
                members = np.flatnonzero(groups == group) if group is not None else np.zeros(0, int)
                if not len(members) or patch in split:
                    continue
                values, local = np.unique(detail[members], return_inverse=True)
                groups[members] = following + local
                split[patch] = [f"{part_id}_face_{int(v)}" for v in values]
                names.update({following + i: n for i, n in enumerate(split[patch])})
                following += len(values)
    if request.cap_loops:
        loops, _, _ = boundary_loops(mesh)
        for index in sorted(set(request.cap_loops)):
            if index < 0 or index >= len(loops) or not loops[index]["planar"]:
                raise ValueError("Only detected planar openings can be capped")
            faces = cap(mesh, loops[index]["vertices"])
            group = max(names)+1
            names[group] = f"opening_{index}"
            mesh.faces = np.concatenate([mesh.faces, faces])
            groups = np.concatenate([groups, np.full(len(faces),group)])
            if detail is not None:
                detail = np.concatenate([detail, np.full(len(faces), detail.max() + 1)])
        mesh = surface.orient(mesh)
    if request.merge_patches:
        if not set(request.merge_patches) <= set(names.values()):
            raise ValueError("Unknown patch in merge selection")
        if request.merged_name in set(names.values()) - set(request.merge_patches):
            raise ValueError("Merged patch name is already in use")
        parents={p.get('parent_id') for p in meta.get('parts',[])}
        owners=[p for p in meta.get('parts',[]) if p.get('id') not in parents and set(p['patches']) & set(request.merge_patches)]
        if len(owners)>1:raise ValueError('Merge surfaces within one component; component instances must remain separate')
        chosen = [g for g,n in names.items() if n in request.merge_patches]
        group = min(chosen)
        groups[np.isin(groups, chosen)] = group
        names[group] = request.merged_name
    if request.component_surfaces and request.merge_patches:
        raise ValueError('Choose component grouping or an explicit surface merge in separate revisions')
    component_mapping = {}
    if request.component_surfaces:
        if detail is None and len(np.unique(groups)) > len(meta.get('parts', [])):
            detail = groups.copy()  # the CAD faces stay available for a later split
        present_groups = set(np.unique(groups).tolist())
        parents = {p.get('parent_id') for p in meta.get('parts', [])}
        for part in meta.get('parts', []):
            if part.get('id') in parents: continue
            listed = set(part['patches'])
            chosen = [g for g,n in names.items() if n in listed and g in present_groups]
            if not chosen: continue
            target=min(chosen); new_name=part['id']+'_surface'
            component_mapping.update({names[g]:new_name for g in chosen})
            groups[np.isin(groups,chosen)]=target;names[target]=new_name
    mesh.apply_scale(UNITS[request.units] * request.scale)
    transform = trimesh.transformations.euler_matrix(*np.radians(request.rotation_deg), axes="sxyz")
    mesh.apply_transform(transform)
    mesh.apply_translation(request.translation)
    present = {names[int(g)] for g in np.unique(groups)}
    mapping = {p['name']: ([component_mapping[p['name']]] if p['name'] in component_mapping else [request.merged_name] if p['name'] in request.merge_patches else split[p['name']] if p['name'] in split else [p['name']] if p['name'] in present else []) for p in meta['patches']}
    parts = [{**p, 'patches': list(dict.fromkeys(q for n in p['patches'] for q in mapping.get(n, [])))} for p in meta.get('parts', [])]
    covered = {n for p in parts for n in p['patches']}
    if parts and present - covered:
        parts.append({'id': 'prepared_'+db.uid()[:16], 'parent_id': None, 'name': 'Prepared openings', 'patches': sorted(present-covered)})
    affine = transform.copy();affine[:3,:3] *= UNITS[request.units]*request.scale;affine[:3,3] += request.translation
    for part in parts:
        if 'placement' in part:
            old = np.eye(4);old[:3,:] = part['placement']
            part['placement'] = (affine @ old)[:3,:].tolist()
    extra = {'parts': parts, 'patch_mapping': mapping, 'source_revision': identifier, **({'auto_fix': extra_steps} if extra_steps else {}),
             **({'import_report': meta['import_report']} if meta.get('import_report') else {}),
             'preparation_before': meta['diagnostics'], 'cad_valid': meta.get('cad_valid'),
             'component_schema_version': meta.get('component_schema_version', 1)}
    if meta.get('geometry_fidelity'):
        extra['geometry_fidelity']=meta['geometry_fidelity']
        extra.update({k: meta[k] for k in ('wrap', 'simplified') if meta.get(k)})
    if rebuilt and not request.wrap:
        listed = ', '.join(r['component'] for r in rebuilt[:5]) + (' and more' if len(rebuilt) > 5 else '')
        finest = max(r['wrap_resolution_m'] for r in rebuilt)
        extra.update(geometry_fidelity='wrapped', wrap={
            'fidelity': 'wrapped', 'components': [r['component'] for r in rebuilt], 'wrap_resolution_m': finest,
            'closed_gap_m': max(r['closed_gap_m'] for r in rebuilt),
            'detail': f"Rebuilt as closed surfaces on a grid of up to {finest*1000:.3g} mm: {listed}. All other components are the imported CAD."})
    if request.wrap:
        # Applied last so it wraps the already-transformed, already-grouped surface.
        from . import wrap as wrapping
        progress('Wrapping', 0.4)
        labels, label_names = np.zeros(len(groups), dtype=np.int32), {}
        for index, (name, members) in enumerate(component_masks({**meta, 'parts': parts}, groups, names)):
            labels[members], label_names[index] = index, name
        wrapped, info = wrapping.wrap(mesh, resolution=request.wrap_resolution, close_gaps=request.wrap_close_gaps,
                                      labels=labels, label_names=label_names)
        progress('Naming the wrapped surfaces', 0.85)
        groups = wrapping.assign_groups(wrapped, mesh, groups)
        mesh, detail = wrapped, None
        present = {names[int(g)] for g in np.unique(groups)}
        mapping = {old: [name for name in kept if name in present] for old, kept in mapping.items()}
        parts = [{**p, 'patches': [n for n in p['patches'] if n in present]} for p in parts]
        from .cadimport import leaves
        info['lost_components'] = [before['name'] for before, after in zip(leaves(meta.get('parts')), leaves(parts)) if before['patches'] and not after['patches']]
        if info['lost_components']:
            listed = ', '.join(info['lost_components'][:5]) + (' and more' if len(info['lost_components']) > 5 else '')
            info['detail'] += f" Not on the outer surface any more (inside other parts, or too small): {listed}."
        # An approximated surface must never be mistaken for the imported CAD.
        extra.update(geometry_fidelity=wrapping.FIDELITY, wrap=info,
                     patch_mapping=mapping, parts=parts)
    return save(mesh, groups, names, meta["filename"], parent=identifier,
                confirmed=True, operations=meta["operations"]+[request.model_dump()], extra=extra, detail=detail)

def regroup(identifier, angle):
    meta = db.geometry(identifier)
    mesh, old_groups = load(identifier)
    groups = connected_groups(mesh, angle)
    # Preserve an explicit many-to-many mapping; callers must reassign ambiguous patches.
    names={int(g):f'surface_{g}' for g in np.unique(groups)}
    mapping={p['name']:[names[int(g)] for g in np.unique(groups[old_groups==p['group']])] for p in meta['patches']}
    parts=[{**p,'patches':list(dict.fromkeys(q for n in p['patches'] for q in mapping.get(n,[])))} for p in meta.get('parts',[])]
    return save(mesh, groups, names, meta["filename"], parent=identifier, confirmed=True,
                operations=meta["operations"]+[{"regroup_angle": angle}],extra={'parts':parts,'patch_mapping':mapping,'cad_valid':meta.get('cad_valid')})

def primitive_mesh(p: Primitive):
    if p.shape == "box":
        mesh = trimesh.creation.box(extents=p.dimensions)
    elif p.shape == "sphere":
        mesh = trimesh.creation.icosphere(subdivisions=3, radius=p.radius)
    elif p.shape == "tube":
        mesh = trimesh.creation.annulus(r_min=p.inner_radius, r_max=p.radius, height=p.length, sections=64)
    else:
        mesh = trimesh.creation.cylinder(radius=p.radius, height=p.length, sections=64)
    if p.shape in ("cylinder", "tube"):
        mesh.apply_transform(trimesh.geometry.align_vectors([0,0,1], np.asarray(p.axis)/np.linalg.norm(p.axis)))
    mesh.apply_translation(p.center)
    return mesh

def add_primitive(p: Primitive, identifier=None):
    if p.role not in ("solid", "enclosure"):
        raise ValueError("Refinement and rotating regions belong in simulation setup, not solid geometry")
    effective = p.model_copy(update={"shape":"cylinder", "radius":p.inner_radius}) if p.shape == "tube" and p.role == "enclosure" else p
    mesh = primitive_mesh(effective)
    groups = connected_groups(mesh)
    names = {int(g): f"{p.name}_{g}" for g in np.unique(groups)}
    added_names=list(names.values())
    extra={}
    if identifier:
        base, base_groups = load(identifier)
        meta = db.geometry(identifier)
        base_parts=meta.get('parts') or [{'id':'original_'+identifier[:16],'parent_id':None,'name':meta['filename'],'patches':[q['name'] for q in meta['patches']]}]
        extra={'parts':base_parts+[{'id':'primitive_'+db.uid()[:16],'parent_id':None,'name':p.name,'patches':added_names}],
               'patch_mapping':{q['name']:[q['name']] for q in meta['patches']},'cad_valid':meta.get('cad_valid')}
        shift = int(max(base_groups))+1
        names = {**{q["group"]: q["name"] for q in meta["patches"]}, **{g+shift:n for g,n in names.items()}}
        if len(set(names.values())) != len(names):
            raise ValueError("Use a unique primitive name")
        groups = np.concatenate([base_groups, groups+shift])
        mesh = trimesh.util.concatenate([base, mesh])
    return save(mesh, groups, names, p.name+".stl", parent=identifier, confirmed=True,
                operations=(db.geometry(identifier)["operations"] if identifier else [])+[p.model_dump()],extra=extra)

def scene(identifier):
    mesh, groups = load(identifier)
    # This response is geometry only; it never contains synthetic CFD fields.
    return {"points": mesh.vertices.ravel().tolist(), "polys": np.column_stack([np.full(len(mesh.faces),3),mesh.faces]).ravel().tolist(),
            "groups": groups.tolist(), "patches": db.geometry(identifier)["patches"]}

def scene_binary(identifier):
    """Display geometry as one binary block (see the scene.bin endpoint). Points are relative to
    the model centre, so single precision keeps small features of a model far from the origin."""
    mesh, groups = load(identifier)
    center = np.asarray(mesh.bounds, dtype=float).mean(axis=0)
    header = json.dumps({"points": len(mesh.vertices), "triangles": len(mesh.faces), "center": center.tolist(),
                         "patches": db.geometry(identifier)["patches"]}).encode()
    header += b" "*(-(len(header) + 4) % 4)  # keep the arrays aligned
    return b"".join([len(header).to_bytes(4, "little"), header, (np.asarray(mesh.vertices) - center).astype("<f4").tobytes(),
                     np.asarray(mesh.faces).astype("<u4").tobytes(), groups.astype("<i4").tobytes()])

def point_inside(mesh, point):
    import vtk
    from vtk.util.numpy_support import numpy_to_vtk, numpy_to_vtkIdTypeArray
    poly = vtk.vtkPolyData()
    pts = vtk.vtkPoints()
    pts.SetData(numpy_to_vtk(np.asarray(mesh.vertices), deep=True))
    cells = vtk.vtkCellArray()
    cells.SetCells(len(mesh.faces), numpy_to_vtkIdTypeArray(np.column_stack([np.full(len(mesh.faces),3),mesh.faces]).astype(np.int64).ravel(),deep=True))
    poly.SetPoints(pts)
    poly.SetPolys(cells)
    q = vtk.vtkPolyData()
    qp = vtk.vtkPoints()
    qp.InsertNextPoint(*point)
    q.SetPoints(qp)
    select = vtk.vtkSelectEnclosedPoints()
    select.SetInputData(q)
    select.SetSurfaceData(poly)
    select.Update()
    return bool(select.IsInside(0))
