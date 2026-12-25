"""Import of CAD and mesh files into immutable geometry revisions.

One damaged component never fails the whole file: it is reported by name in `import_report`, and
the rest is imported. Defects created by tessellation itself (coincident points, zero-area
triangles) are removed here, because they carry no geometry; anything that changes the shape is
recorded in the revision's operations and shown to the user.
"""
import contextlib
import hashlib
import io
import math
import re
import tempfile
from pathlib import Path

import numpy as np
import trimesh

from . import config, surface
from .geometry import IMPORT_SUFFIXES, UNITS, save, unit_hint

# Instance labels that carry no information (SolidWorks and others write NAUO1, NAUO2, ...).
AUTOMATIC_NAME = re.compile(r'(NAUO|COMPONENT|INSTANCE|NONE)?[\s_-]*\d*', re.I)
# Above this many surfaces a model is listed by component; its CAD faces stay available on demand.
MAX_SURFACES = 300
MAX_HEAL_FACES = 20_000
# glTF is defined in metres with Y up; everything here is metres with Z up.
Y_UP_TO_Z_UP = np.array([[1, 0, 0, 0], [0, 0, -1, 0], [0, 1, 0, 0], [0, 0, 0, 1]], dtype=float)


def quiet(message, fraction=None):
    """Default progress callback."""


def default_units(kind, units):
    if units in (None, "auto"):
        return "m" if kind in ("gltf", "glb") else "mm"
    if units not in UNITS:
        raise ValueError("Units must be auto, m, mm, cm or in")
    return units


@contextlib.contextmanager
def opened(content):
    if isinstance(content, (str, Path)):
        with open(content, "rb") as handle:
            yield handle
    else:
        yield io.BytesIO(content)


def import_file(filename, content, units="auto", deflection="auto", progress=quiet):
    """Import a supported file. `content` is its bytes or the path of an uploaded copy."""
    kind = IMPORT_SUFFIXES.get(Path(filename).suffix.lower())
    if kind is None:
        raise ValueError("Supported formats: STEP, IGES, STL, OBJ, PLY and glTF/GLB")
    if kind in ("step", "iges"):
        return import_step(filename, content, deflection=deflection, reader=kind, progress=progress)
    units = default_units(kind, units)
    if kind in ("stl", "ply"):
        return import_stl(filename, content, units, kind, progress)
    return import_scene(filename, content, units, kind, progress)


def finish(filename, content, mesh, groups, names, parts, operations, report, detail=None, extra=None, confirmed=True):
    """Common last step: the triangle limit, surface grouping and the import report."""
    fidelity = {}
    if len(mesh.faces) > config.MAX_TRIANGLES:
        count = len(mesh.faces)
        from .wrap import decimate
        mesh, index = decimate(mesh, config.MAX_TRIANGLES)
        groups = np.asarray(groups)[index]
        detail = None if detail is None else np.asarray(detail)[index]
        note = f"The file has {count:,} triangles; it was simplified to {len(mesh.faces):,}. Loads are computed on the simplified surface."
        fidelity = {"geometry_fidelity": "simplified", "simplified": {"source_triangles": count, "triangles": len(mesh.faces), "detail": note}}
        operations = [*operations, {"simplified": {"from": count, "to": len(mesh.faces)}}]
        report["warnings"].append(note)
    groups = np.asarray(groups)
    if len(np.unique(groups)) > MAX_SURFACES:
        detail = groups if detail is None else detail
        groups, names, parts = by_component(mesh, groups, names, parts)
        operations = [*operations, {"grouped_by": "component", "source_surfaces": int(len(np.unique(detail)))}]
    extra = {**(extra or {}), **fidelity}
    if parts:
        extra.update(parts=parts, component_schema_version=1)
    if report["warnings"] or report["skipped"] or report["healed"]:
        extra["import_report"] = report
    return save(mesh, groups, names, filename, source=content, confirmed=confirmed, operations=operations, extra=extra, detail=detail)


def by_component(mesh, groups, names, parts):
    """One surface per component. A file without components is divided into its separate bodies."""
    owner = {patch: part for part in leaves(parts) for patch in part["patches"]}
    if owner:
        keys = list(dict.fromkeys(owner[names[int(g)]]["id"] for g in np.unique(groups)))
        lookup = np.zeros(int(groups.max()) + 1, dtype=np.int32)
        for g in np.unique(groups):
            lookup[g] = keys.index(owner[names[int(g)]]["id"])
        new_names = {i: f"{key}_surface" for i, key in enumerate(keys)}
        kept = {key: f"{key}_surface" for key in keys}
        for part in parts:
            part["patches"] = [kept[q] for q in dict.fromkeys(owner[p]["id"] for p in part["patches"] if p in owner)]
        return lookup[groups], new_names, parts
    label = surface.shells(mesh)
    sizes = np.bincount(label)
    if len(sizes) > MAX_SURFACES:
        # Many loose fragments: name the largest bodies and keep the rest together.
        largest = np.argsort(-sizes, kind="stable")[:MAX_SURFACES - 1]
        place = np.full(len(sizes), len(largest))
        place[largest] = np.arange(len(largest))
        label = place[label]
    count = int(label.max()) + 1
    new_names = {i: f"body_{i + 1}" for i in range(count)}
    return label.astype(np.int32), new_names, [{"id": n, "parent_id": None, "name": f"Body {i + 1}", "patches": [n]} for i, n in new_names.items()]


def leaves(parts):
    parents = {p.get("parent_id") for p in parts or []}
    return [p for p in parts or [] if p.get("id") not in parents]


def new_report():
    return {"warnings": [], "skipped": [], "healed": []}


def import_stl(filename, content, units, kind="stl", progress=quiet):
    progress(f"Reading {filename}", 0.05)
    try:
        with opened(content) as handle:
            mesh = trimesh.load(handle, file_type=kind, force="mesh", process=True)
    except Exception as e:
        raise ValueError(f"Cannot read {kind.upper()}: {e}") from e
    if not isinstance(mesh, trimesh.Trimesh) or not len(mesh.faces):
        raise ValueError(f"{kind.upper()} contains no triangles")
    mesh.apply_scale(UNITS[units])
    progress("Cleaning and grouping surfaces", 0.4)
    mesh, _, removed = surface.clean(mesh, np.zeros(len(mesh.faces), dtype=np.int32))
    groups = surface.connected_groups(mesh)
    progress("Checking and saving", 0.7)
    return finish(filename, content, mesh, groups, {int(g): f"surface_{g}" for g in np.unique(groups)}, [],
                  [{"import_units": units, **({"removed_degenerate": removed} if removed else {})}], new_report(),
                  extra={"unit_hint": unit_hint(mesh.extents.max(), units) if mesh.extents is not None else None})


def import_scene(filename, content, units, file_type, progress=quiet):
    """OBJ and glTF scenes: each scene node becomes a component, like a STEP instance, so
    part selection, wheel detection and per-part forces work the same way."""
    progress(f"Reading {filename}", 0.05)
    try:
        with opened(content) as handle:
            scene = trimesh.load(handle, file_type=file_type, force="scene", process=True)
    except Exception as e:
        raise ValueError(f"Cannot read {file_type.upper()}: {e}") from e
    frame = np.diag([UNITS[units]]*3 + [1.0]) @ (Y_UP_TO_Z_UP if file_type in ("gltf", "glb") else np.eye(4))
    meshes, groups, names, parts, report, group = [], [], {}, [], new_report(), 0
    nodes = sorted(scene.graph.nodes_geometry)
    for index, node in enumerate(nodes):
        progress(f"Component {index + 1} of {len(nodes)}", 0.1 + 0.5*index/len(nodes))
        try:
            transform, geometry_name = scene.graph[node]
            source = scene.geometry.get(geometry_name)
            if not isinstance(source, trimesh.Trimesh) or not len(source.faces):
                report["skipped"].append({"name": str(node), "reason": "it contains no triangles"})
                continue
            world = frame @ np.asarray(transform, dtype=float)
            part = trimesh.Trimesh(source.vertices, source.faces, process=False)
            part.apply_transform(world)  # trimesh turns the triangles of a mirrored instance
            part, _, _ = surface.clean(part, np.zeros(len(part.faces), dtype=np.int32))
            if not len(part.faces) or not np.isfinite(part.vertices).all():
                raise ValueError("it has no usable triangles")
        except Exception as e:
            report["skipped"].append({"name": str(node), "reason": str(e)})
            continue
        instance = "component_" + hashlib.sha256(f"{index}:{node}".encode()).hexdigest()[:16]
        local = surface.connected_groups(part)
        patches = [f"{instance}_surface_{int(g)}" for g in np.unique(local)]
        names.update({group + i: name for i, name in enumerate(patches)})
        meshes.append(part)
        groups.append(local + group)
        group += len(patches)
        # The placement maps the component's own coordinates (in metres) into the model.
        placement = world[:3].copy()
        placement[:, :3] /= UNITS[units]
        parts.append({"id": instance, "parent_id": None, "name": str(node), "patches": patches,
                      "assembly_path": [index + 1], "placement": placement.tolist()})
    if not meshes:
        raise ValueError(f"{file_type.upper()} contains no triangle meshes")
    skipped_note(report)
    mesh = trimesh.util.concatenate(meshes)
    progress("Checking and saving", 0.7)
    return finish(filename, content, mesh, np.concatenate(groups), names, parts,
                  [{"import": file_type.upper(), "import_units": units}], report,
                  extra={"unit_hint": unit_hint(mesh.extents.max(), units)})


def skipped_note(report):
    if report["skipped"]:
        listed = ", ".join(f"{s['name']} ({s['reason']})" for s in report["skipped"][:5])
        more = f" and {len(report['skipped']) - 5} more" if len(report["skipped"]) > 5 else ""
        report["warnings"].append(f"{len(report['skipped'])} component(s) were not imported: {listed}{more}")


def tessellation_deflection(shape, setting="auto"):
    """Linear deflection in millimetres. 'auto' scales with the part: 0.1% of its bounding
    diagonal, clamped to 0.05-2 mm (finer for parts under 50 mm), so a bolt is not faceted and a
    car is not oversampled."""
    if setting != "auto":
        return float(setting)
    diagonal = shape_diagonal(shape)
    if diagonal is None:
        return 0.25
    return float(min(max(1e-3*diagonal, min(0.05, 2e-3*diagonal)), 2.0))


def shape_diagonal(shape):
    from OCP.Bnd import Bnd_Box
    from OCP.BRepBndLib import BRepBndLib
    box = Bnd_Box()
    BRepBndLib.Add_s(shape, box)
    return None if box.IsVoid() else math.sqrt(box.SquareExtent())


def tessellate(shape, linear, angular=0.35):
    """(points in mm, triangles, face index of each triangle, faces without a triangulation)."""
    from OCP.BRep import BRep_Tool
    from OCP.BRepMesh import BRepMesh_IncrementalMesh
    from OCP.TopAbs import TopAbs_FACE, TopAbs_REVERSED
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopLoc import TopLoc_Location
    from OCP.TopoDS import TopoDS
    BRepMesh_IncrementalMesh(shape, linear, False, angular, True).Perform()
    explorer = TopExp_Explorer(shape, TopAbs_FACE)
    points, triangles, owner, count, index, missing = [], [], [], 0, 0, 0
    while explorer.More():
        face = TopoDS.Face_s(explorer.Current())
        location = TopLoc_Location()
        tri = BRep_Tool.Triangulation_s(face, location)
        if tri is None or not tri.NbTriangles():
            missing += 1
        else:
            nodes = np.array([(p.X(), p.Y(), p.Z()) for p in map(tri.Node, range(1, tri.NbNodes() + 1))], dtype=float)
            corners = np.array([tri.Triangle(n).Get() for n in range(1, tri.NbTriangles() + 1)], dtype=np.int64) - 1
            if not location.IsIdentity():
                matrix = trsf_matrix(location.Transformation())
                nodes = nodes @ matrix[:3, :3].T + matrix[:3, 3]
                if np.linalg.det(matrix[:3, :3]) < 0:
                    corners = corners[:, ::-1]
            if face.Orientation() == TopAbs_REVERSED:
                corners = corners[:, ::-1]
            points.append(nodes)
            triangles.append(corners + count)
            owner.append(np.full(len(corners), index, dtype=np.int32))
            count += len(nodes)
            index += 1
        explorer.Next()
    if not points:
        return np.zeros((0, 3)), np.zeros((0, 3), dtype=np.int64), np.zeros(0, dtype=np.int32), missing
    return np.vstack(points), np.vstack(triangles), np.concatenate(owner), missing


def trsf_matrix(transform):
    matrix = np.eye(4)
    matrix[:3] = [[transform.Value(i, j) for j in range(1, 5)] for i in range(1, 4)]
    return matrix


def healed_shapes(shape, sew=True):
    """Repaired candidates of an invalid or open shape, gentlest first. Sewing only helps a shape
    whose faces do not meet."""
    from OCP.BRepBuilderAPI import BRepBuilderAPI_MakeSolid, BRepBuilderAPI_Sewing
    from OCP.ShapeFix import ShapeFix_Shape, ShapeFix_Solid
    from OCP.TopAbs import TopAbs_SHELL
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopoDS import TopoDS, TopoDS_Compound
    from OCP.BRep import BRep_Builder
    fixer = ShapeFix_Shape(shape)
    fixer.Perform()
    fixed = fixer.Shape()
    yield "repaired", fixed
    if not sew:
        return
    diagonal = shape_diagonal(fixed) or 1.0
    for tolerance in (max(1e-3, 1e-5*diagonal), max(1e-2, 1e-4*diagonal)):
        sewing = BRepBuilderAPI_Sewing(tolerance)
        sewing.Add(fixed)
        sewing.Perform()
        sewn = sewing.SewedShape()
        if sewn.IsNull():
            continue
        builder, compound, shells = BRep_Builder(), TopoDS_Compound(), 0
        builder.MakeCompound(compound)
        explorer = TopExp_Explorer(sewn, TopAbs_SHELL)
        while explorer.More():
            shell = TopoDS.Shell_s(explorer.Current())
            shells += 1
            if shell.Closed():
                solid = ShapeFix_Solid(BRepBuilderAPI_MakeSolid(shell).Solid())
                solid.Perform()
                builder.Add(compound, solid.Solid())
            else:
                builder.Add(compound, shell)
            explorer.Next()
        yield f"sewn within {tolerance:.2g} mm", compound if shells else sewn


def definition_mesh(shape, linear, angular=0.35):
    """The cleaned triangles of one part definition in metres, with their CAD face numbers."""
    points, triangles, owner, missing = tessellate(shape, linear, angular)
    if not len(triangles):
        return None, owner, missing
    mesh, owner, _ = surface.clean(trimesh.Trimesh(points/1000, triangles, process=False), owner)
    return (mesh if len(mesh.faces) else None), owner, missing


def build_definition(shape, name, deflection, report, angular=0.35):
    """Tessellate one part definition; heal it when it is invalid or open and healing helps."""
    from OCP.BRepCheck import BRepCheck_Analyzer
    linear = tessellation_deflection(shape, deflection)
    mesh, owner, missing = definition_mesh(shape, linear, angular)
    def defects(solid, triangles, lost):
        return surface.boundary_loops(triangles)[1] if triangles is not None else math.inf, lost, not BRepCheck_Analyzer(solid).IsValid()
    original = best = defects(shape, mesh, missing)
    if any(original) and _face_count(shape) <= MAX_HEAL_FACES:
        area, how = mesh.area if mesh is not None else 0.0, None
        with contextlib.suppress(Exception):  # healing is optional; the part as it came is still usable
            for method, candidate in healed_shapes(shape, sew=bool(original[0] or missing)):
                other, other_owner, lost = definition_mesh(candidate, linear, angular)
                if other is None or (area and not missing and abs(other.area - area) > 0.01*area):
                    continue
                score = defects(candidate, other, lost)
                if score < best:
                    best, how, healed = score, method, (candidate, other, other_owner, lost)
                if not any(best):
                    break
        if how:
            shape, mesh, owner, missing = healed
            report["healed"].append({"name": name, "how": how, "valid": [not original[2], not best[2]],
                                     "open_edges": [None if original[0] == math.inf else int(original[0]), int(best[0])]})
    if missing:
        report["warnings"].append(f"{name}: {missing} CAD face(s) could not be triangulated")
    return {"shape": shape, "mesh": mesh, "owner": owner, "valid": not best[2], "linear": linear}


def _face_count(shape):
    from OCP.TopAbs import TopAbs_FACE
    from OCP.TopExp import TopExp_Explorer
    explorer, count = TopExp_Explorer(shape, TopAbs_FACE), 0
    while explorer.More():
        count += 1
        explorer.Next()
    return count


def import_step(filename, content, deflection="auto", reader="step", progress=quiet):
    try:
        from OCP.BRepTools import BRepTools
        from OCP.IFSelect import IFSelect_RetDone
        from OCP.IGESCAFControl import IGESCAFControl_Reader
        from OCP.Interface import Interface_Static
        from OCP.STEPCAFControl import STEPCAFControl_Reader
        from OCP.TCollection import TCollection_AsciiString, TCollection_ExtendedString
        from OCP.TDF import TDF_Label, TDF_LabelSequence, TDF_Tool
        from OCP.TDataStd import TDataStd_Name
        from OCP.TDocStd import TDocStd_Document
        from OCP.TopLoc import TopLoc_Location
        from OCP.XCAFDoc import XCAFDoc_DocumentTool
    except ImportError as e:
        raise ValueError("STEP and IGES import require the CAD extra: pip install '.[cad]'") from e
    label_kind = "IGES" if reader == "iges" else "STEP"
    progress(f"Reading {filename}", 0.02)
    with tempfile.TemporaryDirectory() as folder:
        if isinstance(content, (str, Path)):
            path = Path(content)
        else:
            path = Path(folder)/("source.igs" if reader == "iges" else "source.step")
            path.write_bytes(content)
        reading = IGESCAFControl_Reader() if reader == "iges" else STEPCAFControl_Reader()
        # OCCT exchange target is explicitly millimetres; normalize to metres below.
        Interface_Static.SetCVal_s("xstep.cascade.unit", "MM")
        document = TDocStd_Document(TCollection_ExtendedString("GustSim"))
        if reading.ReadFile(str(path)) != IFSelect_RetDone:
            raise ValueError(f"Open CASCADE could not read this {label_kind} file")
        progress("Building the CAD model", 0.1)
        if not reading.Transfer(document):
            raise ValueError(f"Open CASCADE could not transfer this {label_kind} file")
    tool = XCAFDoc_DocumentTool.ShapeTool_s(document.Main())
    parts, instances, shapes, copies, report = [], [], {}, {}, new_report()

    def label_name(label, fallback):
        attribute = TDataStd_Name()
        return attribute.Get().ToExtString() if label.FindAttribute(TDataStd_Name.GetID_s(), attribute) else fallback

    def entry(label):
        text = TCollection_AsciiString()
        TDF_Tool.Entry_s(label, text)
        return text.ToCString()

    def visit(label, parent_id, path, placement, depth=0):
        identifier = "component_" + hashlib.sha256(".".join(map(str, path)).encode()).hexdigest()[:16]
        name = label_name(label, identifier)
        try:
            if depth > 64:
                raise ValueError("its assembly nesting exceeds 64 levels")
            definition = label
            if tool.IsReference_s(label):
                definition = TDF_Label()
                if not tool.GetReferredShape_s(label, definition):
                    raise ValueError("its reference could not be resolved")
            name, product = label_name(label, ""), label_name(definition, "")
            if not name or AUTOMATIC_NAME.fullmatch(name):
                # Exporters number the instances (NAUO12); the product carries the name people know.
                name = product or name or identifier
            if name == product:
                copies.setdefault(name, [])
            world = placement @ trsf_matrix(tool.GetLocation_s(label).Transformation())
            node = {"id": identifier, "parent_id": parent_id, "name": name, "patches": [], "assembly_path": path}
            node["placement"] = np.column_stack([world[:3, :3], world[:3, 3]/1000]).tolist()  # metres, like the vertices
            children = TDF_LabelSequence()
            if tool.IsAssembly_s(definition) and tool.GetComponents_s(definition, children):
                parts.append(node)
                for child in range(1, children.Length() + 1):
                    visit(children.Value(child), identifier, path + [child], world, depth + 1)
                return
            key = entry(definition)
            if key not in shapes:
                shape = tool.GetShape_s(definition)
                if shape.IsNull():
                    raise ValueError("it has no shape")
                shapes[key] = (shape.Located(TopLoc_Location()), name)
            parts.append(node)
            instances.append((node, key, world))
        except Exception as e:
            report["skipped"].append({"name": name, "reason": str(e) or type(e).__name__})

    labels = TDF_LabelSequence()
    tool.GetFreeShapes(labels)
    for i in range(1, labels.Length() + 1):
        visit(labels.Value(i), None, [i], np.eye(4))
    # Copies of one product get numbers, so every part can be told apart in tables and messages.
    # A name the designer gave to an instance stays as written.
    for node, _, _ in instances:
        if node["name"] in copies:
            copies[node["name"]].append(node)
    for name, nodes in copies.items():
        for number, node in enumerate(nodes, 1):
            if len(nodes) > 1:
                node["name"] = f"{name} {number}"
    built, uses = {}, {}
    for _, key, _ in instances:
        uses[key] = uses.get(key, 0) + 1
    for number, (key, (shape, name)) in enumerate(shapes.items()):
        # Identical parts share one definition, so each is checked and tessellated once.
        progress(f"Part {number + 1} of {len(shapes)}: {name}", 0.35 + 0.4*number/len(shapes))
        try:
            built[key] = build_definition(shape, name, deflection, report)
            if built[key]["mesh"] is None:
                raise ValueError("it contains no surfaces that can be triangulated")
        except Exception as e:
            built.pop(key, None)
            report["skipped"].append({"name": name, "reason": str(e) or type(e).__name__, "instances": uses[key]})
    if not built:
        reason = f": {report['skipped'][0]['name']}, {report['skipped'][0]['reason']}" if report["skipped"] else ""
        raise ValueError(f"{label_kind} contains no component bodies that can be triangulated{reason}")
    total = sum(len(built[key]["mesh"].faces) for _, key, _ in instances if key in built)
    source_total = total
    for attempt in range(4):
        if total <= config.MAX_TRIANGLES:
            break
        factor = 1.3*total/config.MAX_TRIANGLES
        progress(f"{total:,} triangles exceed the limit; tessellating more coarsely", 0.76)
        for key, part in built.items():
            BRepTools.Clean_s(part["shape"])
            part["linear"] *= factor
            mesh, owner, _ = definition_mesh(part["shape"], part["linear"], min(0.35*1.4**(attempt + 1), 1.2))
            if mesh is not None:
                part["mesh"], part["owner"] = mesh, owner
        total = sum(len(built[key]["mesh"].faces) for _, key, _ in instances if key in built)
    linear = [part["linear"] for part in built.values()]
    if total < source_total:
        report["warnings"].append(f"The model needs {source_total:,} triangles at the standard accuracy. It was tessellated more coarsely "
                                  f"(up to {max(linear):.2g} mm from the CAD surface) to stay within {config.MAX_TRIANGLES:,}.")
    meshes, groups, names, group = [], [], {}, 0
    for node, key, world in instances:
        if key not in built:
            continue
        part = built[key]
        matrix = world.copy()
        matrix[:3, 3] /= 1000
        points = np.asarray(part["mesh"].vertices) @ matrix[:3, :3].T + matrix[:3, 3]
        faces = np.asarray(part["mesh"].faces)
        meshes.append(trimesh.Trimesh(points, faces[:, ::-1] if np.linalg.det(matrix[:3, :3]) < 0 else faces, process=False))
        present, local = np.unique(part["owner"], return_inverse=True)
        node["patches"] = [f"{node['id']}_face_{group + i}" for i in range(len(present))]
        names.update({group + i: name for i, name in enumerate(node["patches"])})
        groups.append(local + group)
        group += len(present)
    parts = with_children(parts)
    skipped_note(report)
    if report["healed"]:
        listed = ", ".join(h["name"] for h in report["healed"][:5])
        report["warnings"].append(f"Defective CAD bodies were repaired: {listed}{' and more' if len(report['healed']) > 5 else ''}")
    progress("Checking and saving", 0.85)
    return finish(filename, content, trimesh.util.concatenate(meshes), np.concatenate(groups), names, parts,
                  [{"import": label_kind, "target_units": "m", "linear_deflection_mm": [min(linear), max(linear)],
                    **({"healed": [h["name"] for h in report["healed"]]} if report["healed"] else {})}], report,
                  extra={"cad_valid": all(built[key]["valid"] for key in built)})


def with_children(parts):
    """Assemblies list the surfaces of everything below them; components that lost theirs go."""
    children = {}
    for part in parts:
        children.setdefault(part["parent_id"], []).append(part)
    def collect(part):
        for child in children.get(part["id"], []):
            part["patches"] += collect(child)
        return part["patches"]
    for part in children.get(None, []):
        collect(part)
    return [part for part in parts if part["patches"]]
