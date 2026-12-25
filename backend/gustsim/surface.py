"""Triangle-surface checks and cleaning that stay fast on millions of triangles.

Everything here works on plain arrays with NumPy only. The cleaning removes defects that carry no
geometry (zero-area triangles and the hairline gaps they leave); it never moves a surface.
"""
import math

import numpy as np
import trimesh

# Up to this size the sequential grouping is fast enough, and it keeps the surface numbering that
# saved configurations and scripts refer to (surface_0, surface_1, ...).
SEQUENTIAL_FACES = 50_000
DEGENERATE_AREA = 1e-14     # of the squared model scale
MAX_LISTED_OPENINGS = 200


def edge_table(faces, count):
    """(face of each edge, edge index, unique edges, uses): undirected edges as single integers."""
    faces = np.asarray(faces, dtype=np.int64)
    ends = faces[:, [0, 1, 1, 2, 2, 0]].reshape(-1, 2)
    low, high = ends.min(axis=1), ends.max(axis=1)
    unique, inverse, uses = np.unique(low*max(count, 1) + high, return_inverse=True, return_counts=True)
    return np.repeat(np.arange(len(faces)), 3), inverse, np.column_stack([unique//max(count, 1), unique % max(count, 1)]), uses


def components(count, a, b):
    """Label the connected components of `count` nodes joined by the pairs (a, b), numbered by
    their smallest node."""
    parent = np.arange(count)
    a, b = np.asarray(a, dtype=np.int64), np.asarray(b, dtype=np.int64)
    while len(a):
        roots_a, roots_b = parent[a], parent[b]
        apart = roots_a != roots_b
        a, b, roots_a, roots_b = a[apart], b[apart], roots_a[apart], roots_b[apart]
        if not len(a):
            break
        np.minimum.at(parent, np.maximum(roots_a, roots_b), np.minimum(roots_a, roots_b))
        while True:
            jumped = parent[parent]
            if np.array_equal(jumped, parent):
                break
            parent = jumped
    return np.unique(parent, return_inverse=True)[1]


def face_pairs(mesh):
    """Pairs of faces that share an edge used exactly twice."""
    face, edge, _, uses = edge_table(mesh.faces, len(mesh.vertices))
    twice = uses[edge] == 2
    order = np.argsort(edge[twice], kind='stable')
    pairs = face[twice][order].reshape(-1, 2)
    return pairs[pairs[:, 0] != pairs[:, 1]]


def connected_groups(mesh, angle=35):
    """Label faces joined across edges flatter than `angle` degrees."""
    if len(mesh.faces) <= SEQUENTIAL_FACES:
        return _sequential_groups(mesh, angle)
    pairs = face_pairs(mesh)
    normals = np.asarray(mesh.face_normals)
    cosine = np.einsum('ij,ij->i', normals[pairs[:, 0]], normals[pairs[:, 1]])
    joined = pairs[np.arccos(np.clip(cosine, -1, 1)) < math.radians(angle)]
    return components(len(mesh.faces), joined[:, 0], joined[:, 1])


def _sequential_groups(mesh, angle):
    parent = list(range(len(mesh.faces)))
    def root(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i
    if len(mesh.face_adjacency):
        joined = mesh.face_adjacency[mesh.face_adjacency_angles < math.radians(angle)]
        for a, b in joined.tolist():
            parent[root(a)] = root(b)
    return np.unique([root(i) for i in range(len(parent))], return_inverse=True)[1]


def shells(mesh):
    """Label faces by connected shell: everything reachable across any shared edge."""
    face, edge, _, _ = edge_table(mesh.faces, len(mesh.vertices))
    order = np.argsort(edge, kind='stable')
    same = edge[order][1:] == edge[order][:-1]
    return components(len(mesh.faces), face[order][:-1][same], face[order][1:][same])


def _loop_measure(points):
    """(area, perimeter) of a closed loop; the area is the size of its vector area."""
    following = np.roll(points, -1, axis=0)
    centre = points.mean(axis=0)
    area = np.linalg.norm(np.cross(points - centre, following - centre).sum(axis=0))/2
    return float(area), float(np.linalg.norm(following - points, axis=1).sum())


def boundary_loops(mesh):
    """(closed loops of open edges, open edge count, non-manifold edge count).

    `width_m` is the hydraulic diameter 4A/P: the diameter of a round hole, twice the gap of a
    long slit. It decides whether a mesh cell can pass, unlike the length of the opening."""
    _, _, edges, uses = edge_table(mesh.faces, len(mesh.vertices))
    real = edges[:, 0] != edges[:, 1]
    opened = edges[(uses == 1) & real]
    neighbors = {}
    for a, b in opened.tolist():
        neighbors.setdefault(a, []).append(b)
        neighbors.setdefault(b, []).append(a)
    loops, seen = [], set()
    for start in neighbors:
        if start in seen or len(neighbors[start]) != 2:
            continue
        chain, cur, prev = [], start, None
        while cur not in seen and len(neighbors.get(cur, [])) == 2:
            seen.add(cur)
            chain.append(cur)
            following = [v for v in neighbors[cur] if v != prev]
            if not following:
                break
            prev, cur = cur, following[0]
        if cur == start and len(chain) >= 3:
            points = mesh.vertices[chain]
            centre = points.mean(axis=0)
            _, _, vt = np.linalg.svd(points - centre, full_matrices=False)
            error = float(np.max(np.abs((points - centre) @ vt[-1])))
            area, perimeter = _loop_measure(points)
            loops.append({"id": len(loops), "vertices": chain, "center": centre.tolist(),
                          "normal": vt[-1].tolist(), "planar": error < max(mesh.scale, 1e-12)*1e-5,
                          "size_m": float(np.linalg.norm(np.ptp(points, axis=0))),
                          "width_m": 4*area/perimeter if perimeter > 0 else 0.0})
    return loops, int(len(opened)), int(np.sum((uses > 2) & real))


def openings(mesh, loops=None):
    """Every opening with its size, largest first: closed loops, and clusters of open edges that do
    not form one (`irregular`, whose width is not known, so its full size counts as the width)."""
    if loops is None:
        loops = boundary_loops(mesh)[0]
    _, _, edges, uses = edge_table(mesh.faces, len(mesh.vertices))
    opened = edges[(uses == 1) & (edges[:, 0] != edges[:, 1])]
    found = [{"loop": l["id"], "center": l["center"], "size_m": l["size_m"], "width_m": l["width_m"], "planar": l["planar"],
              "edges": len(l["vertices"]), "vertex": int(l["vertices"][0])} for l in loops]
    in_loop = np.zeros(len(mesh.vertices), dtype=bool)
    for loop in loops:
        in_loop[loop["vertices"]] = True
    rest = opened[~(in_loop[opened[:, 0]] & in_loop[opened[:, 1]])] if len(opened) else opened
    if len(rest):
        nodes, local = np.unique(rest, return_inverse=True)
        local = local.reshape(-1, 2)
        label = components(len(nodes), local[:, 0], local[:, 1])
        order = np.argsort(label, kind='stable')
        for members in np.split(nodes[order], np.flatnonzero(np.diff(label[order])) + 1):
            points = mesh.vertices[members]
            size = float(np.linalg.norm(np.ptp(points, axis=0)))
            found.append({"loop": None, "center": points.mean(axis=0).tolist(), "size_m": size, "width_m": size,
                          "planar": False, "edges": len(members), "vertex": int(members[0])})
    return sorted(found, key=lambda o: -o["width_m"])


def duplicate_faces(faces, count):
    """Mask of faces that repeat an earlier one (any vertex order)."""
    ordered = np.sort(np.asarray(faces, dtype=np.int64), axis=1)
    first = np.unique(ordered[:, 0]*max(count, 1) + ordered[:, 1], return_inverse=True)[1].astype(np.int64)
    _, index = np.unique(first*max(count, 1) + ordered[:, 2], return_index=True)
    repeated = np.ones(len(ordered), dtype=bool)
    repeated[index] = False
    return repeated


def repeated_faces(faces, count):
    """Mask of exact repeats: the same corners in the same direction. Two triangles back to back
    are not a repeat; removing one of them would open the surface."""
    faces = np.asarray(faces, dtype=np.int64)
    first = faces.argmin(axis=1)
    rows = np.arange(len(faces))
    turned = np.column_stack([faces[rows, (first + k) % 3] for k in range(3)])
    pair = np.unique(turned[:, 0]*max(count, 1) + turned[:, 1], return_inverse=True)[1].astype(np.int64)
    _, index = np.unique(pair*max(count, 1) + turned[:, 2], return_index=True)
    repeated = np.ones(len(faces), dtype=bool)
    repeated[index] = False
    return repeated


def diagnose(mesh):
    loops, open_edges, nonmanifold = boundary_loops(mesh)
    found = openings(mesh, loops) if open_edges else []
    listed = {o["loop"] for o in found[:MAX_LISTED_OPENINGS]}
    area, scale = mesh.area_faces, max(mesh.scale, 1e-12)**2
    watertight = bool(mesh.is_watertight)
    pairs = face_pairs(mesh)
    folded = np.einsum('ij,ij->i', mesh.face_normals[pairs[:, 0]], mesh.face_normals[pairs[:, 1]]) <= math.cos(math.radians(179.999))
    # `closed`: no surface ends in mid-air. Parts that share an edge (non-manifold) are still closed,
    # which is what the mesher needs to tell inside from outside.
    return {"watertight": watertight, "closed": open_edges == 0, "winding_consistent": bool(mesh.is_winding_consistent),
            "open_edges": open_edges, "nonmanifold_edges": nonmanifold,
            "duplicate_faces": int(duplicate_faces(mesh.faces, len(mesh.vertices)).sum()),
            "degenerate_faces": int(np.sum(area < scale*DEGENERATE_AREA)),
            "small_faces": int(np.sum(area < scale*1e-8)),
            "components": int(components(len(mesh.faces), *pairs[~folded].T).max() + 1),
            "self_intersections": "not_evaluated", "open_loops": [l for l in loops if l["id"] in listed],
            "openings": found[:MAX_LISTED_OPENINGS], "opening_count": len(found),
            "volume_m3": abs(float(mesh.volume)) if watertight else None}


def _without_repeats(faces, *arrays):
    keep = (faces[:, 0] != faces[:, 1]) & (faces[:, 1] != faces[:, 2]) & (faces[:, 2] != faces[:, 0])
    return (faces[keep], *(a[keep] for a in arrays))


def clean(mesh, groups, rounds=6):
    """Merge coincident points and remove zero-area triangles without opening the surface.

    A triangle with two (nearly) equal corners is collapsed. One whose corner lies on its opposite
    edge is removed by splitting the triangle on the other side of that edge, so no T-junction is
    left. Returns (mesh, groups, number of triangles removed or split)."""
    before = len(mesh.faces)
    mesh = mesh.copy()
    mesh.merge_vertices()
    vertices, groups = np.asarray(mesh.vertices, dtype=float), np.asarray(groups)
    faces, groups = _without_repeats(np.asarray(mesh.faces, dtype=np.int64), groups)
    scale = float(np.linalg.norm(np.ptp(vertices, axis=0))) if len(vertices) else 0.0
    changed = before - len(faces)
    for _ in range(rounds):
        if not len(faces):
            break
        corners = vertices[faces]
        area = np.linalg.norm(np.cross(corners[:, 1] - corners[:, 0], corners[:, 2] - corners[:, 0]), axis=1)/2
        flat = np.flatnonzero(area < scale*scale*DEGENERATE_AREA)
        if not len(flat) or len(flat) > 0.2*len(faces):
            break
        lengths = np.linalg.norm(corners[flat][:, [1, 2, 0]] - corners[flat], axis=2)
        shortest = lengths.argmin(axis=1)
        short = lengths[np.arange(len(flat)), shortest] < scale*1e-6
        # Needles: collapse the short edge.
        needles = flat[short]
        a, b = faces[needles, shortest[short]], faces[needles, (shortest[short] + 1) % 3]
        label = components(len(vertices), a, b)
        keep_node = np.full(label.max() + 1, len(vertices), dtype=np.int64)
        np.minimum.at(keep_node, label, np.arange(len(vertices)))
        # Caps: the corner opposite the longest edge lies on that edge.
        split = 0
        if (~short).any():
            _, edge, _, uses = edge_table(faces, len(vertices))
            edge = edge.reshape(-1, 3)
            total = np.zeros(uses.shape, dtype=np.int64)
            np.add.at(total, edge.ravel(), np.repeat(np.arange(len(faces)), 3))
            partner = np.where(uses == 2, total, -1)  # sum of both faces, so partner - face is the other
            busy, extra_faces, extra_groups, remove = set(), [], [], []
            for index, longest in zip(flat[~short].tolist(), lengths[~short].argmax(axis=1).tolist()):
                shared = partner[edge[index, longest]]
                other = int(shared - index) if shared >= 0 else -1
                if other < 0 or other == index or index in busy or other in busy:
                    continue
                a, b, middle = (int(faces[index, (longest + k) % 3]) for k in range(3))
                opposite = [int(v) for v in faces[other] if v not in (a, b)]
                if len(opposite) != 1 or opposite[0] == middle:
                    continue
                busy.update((index, other))
                remove += [index, other]
                turned = [[middle if v == end else int(v) for v in faces[other]] for end in (a, b)]
                extra_faces += turned
                extra_groups += [groups[other]]*2
                split += 1
            if remove:
                keep = np.ones(len(faces), dtype=bool)
                keep[remove] = False
                faces = np.vstack([faces[keep], np.asarray(extra_faces, dtype=np.int64)])
                groups = np.concatenate([groups[keep], np.asarray(extra_groups, dtype=groups.dtype)])
        faces = keep_node[label][faces]
        count = len(faces)
        faces, groups = _without_repeats(faces, groups)
        changed += split + count - len(faces)
        if not split and count == len(faces):
            break
    out = trimesh.Trimesh(vertices, faces, process=False)
    out.remove_unreferenced_vertices()
    return out, groups, int(changed)


def sew(mesh, tolerance):
    """Join open edges whose points lie within `tolerance`. Returns the new mesh, or None when that
    does not reduce the number of open edges."""
    _, _, edges, uses = edge_table(mesh.faces, len(mesh.vertices))
    opened = edges[(uses == 1) & (edges[:, 0] != edges[:, 1])]
    if not len(opened) or tolerance <= 0:
        return None
    nodes = np.unique(opened)
    points = mesh.vertices[nodes]
    a, b = close_pairs(points, tolerance)
    if not len(a):
        return None
    label = components(len(nodes), a, b)
    first = np.full(label.max() + 1, len(nodes), dtype=np.int64)
    np.minimum.at(first, label, np.arange(len(nodes)))
    target = np.arange(len(mesh.vertices))
    target[nodes] = nodes[first[label]]
    faces = target[np.asarray(mesh.faces)]
    # A chain of near points could collapse real triangles: refuse a merge that costs surface.
    kept = _without_repeats(faces)[0]
    sewn = trimesh.Trimesh(mesh.vertices, faces, process=False)
    if abs(sewn.area - mesh.area) > 1e-3*mesh.area:
        return None
    _, _, after, after_uses = edge_table(kept, len(mesh.vertices))
    worse = int((after_uses > 2).sum()) > int((uses > 2).sum())
    if int((after_uses == 1).sum()) >= len(opened) or worse:
        return None
    return sewn


def close_pairs(points, tolerance):
    """Index pairs of points closer than `tolerance` (uniform grid search)."""
    cell = np.floor((points - points.min(axis=0))/tolerance).astype(np.int64)
    size = cell.max(axis=0) + 3
    key = lambda c: ((c[:, 0] + 1)*size[1] + c[:, 1] + 1)*size[2] + c[:, 2] + 1
    keys = key(cell)
    order = np.argsort(keys, kind='stable')
    ordered = keys[order]
    first, second = [], []
    for offset in np.ndindex(3, 3, 3):
        wanted = key(cell + np.asarray(offset) - 1)
        start, stop = np.searchsorted(ordered, wanted, 'left'), np.searchsorted(ordered, wanted, 'right')
        counts = stop - start
        if not counts.any():
            continue
        source = np.repeat(np.arange(len(points)), counts)
        rank = np.arange(int(counts.sum())) - np.repeat(np.cumsum(counts) - counts, counts)
        target = order[np.repeat(start, counts) + rank]
        near = (source < target) & (np.linalg.norm(points[source] - points[target], axis=1) <= tolerance)
        first.append(source[near]); second.append(target[near])
    return (np.concatenate(first), np.concatenate(second)) if first else (np.zeros(0, np.int64),)*2


def closed_volume(mesh, loops=None):
    """Volume enclosed once every opening is closed by a fan to its centre. Exact for a closed
    surface; an estimate of the intended solid for one with holes."""
    centre = np.asarray(mesh.bounds, dtype=float).mean(axis=0)
    a, b, c = (np.asarray(mesh.vertices, dtype=float)[np.asarray(mesh.faces)[:, k]] - centre for k in range(3))
    volume = float(np.einsum('ij,ij->i', a, np.cross(b, c)).sum())/6
    if loops is None:
        loops = boundary_loops(mesh)[0]
    if loops:
        directed = np.asarray(mesh.faces, dtype=np.int64)
        directed = np.concatenate([directed[:, [0, 1]], directed[:, [1, 2]], directed[:, [2, 0]]])
        directed = set((directed[:, 0]*len(mesh.vertices) + directed[:, 1]).tolist())
    for loop in loops:
        chain = loop["vertices"]
        points = np.asarray(mesh.vertices, dtype=float)[chain] - centre
        fan = float((np.cross(points, np.roll(points, -1, axis=0)) @ points.mean(axis=0)).sum())/6
        # The cap runs against the triangles beside the opening.
        volume += -fan if chain[0]*len(mesh.vertices) + chain[1] in directed else fan
    return abs(volume)


def orient(mesh):
    """Outward normals for every separate body. Bodies whose triangles disagree are made
    consistent first; a consistent body only turns when it is inside out."""
    pairs = face_pairs(mesh)
    label = components(len(mesh.faces), pairs[:, 0], pairs[:, 1])
    faces = np.asarray(mesh.faces, dtype=np.int64)
    directed = np.concatenate([faces[:, [0, 1]], faces[:, [1, 2]], faces[:, [2, 0]]])
    _, edge, _, uses = edge_table(faces, len(mesh.vertices))
    forward = directed[:, 0] < directed[:, 1]
    owner = np.tile(np.arange(len(faces)), 3)
    # edge_table lists the three edges face by face; bring them into the same order.
    index = edge.reshape(-1, 3).T.ravel()
    balance = np.zeros(len(uses), dtype=np.int64)
    np.add.at(balance, index, np.where(forward, 1, -1))
    clash = (uses == 2) & (balance != 0)
    twisted = np.unique(label[owner[clash[index]]])
    if len(twisted):
        chosen = np.isin(label, twisted)
        piece = trimesh.Trimesh(mesh.vertices, faces[chosen], process=False)
        trimesh.repair.fix_winding(piece)
        faces[chosen] = piece.faces
    centre = np.asarray(mesh.bounds, dtype=float).mean(axis=0)
    a, b, c = (np.asarray(mesh.vertices, dtype=float)[faces[:, k]] - centre for k in range(3))
    volume = np.bincount(label, np.einsum('ij,ij->i', a, np.cross(b, c)))
    inverted = volume[label] < 0
    faces[inverted] = faces[inverted][:, ::-1]
    return trimesh.Trimesh(mesh.vertices, faces, process=False)
