"""Accuracy tiers: deterministic mesh and solver settings from the model size.

Basic, Regular and Advanced target a surface cell of about L/100, L/200 and L/400 (L = the
reference length). The resolved numbers, not the tier name, are what the run snapshot and the
configuration identity record. Tiers do not guarantee accuracy; a mesh study does.

Tiers never switch on experimental capabilities. Force-based early stopping and adaptive mesh
refinement are experimental (capabilities.py), so they stay as the configuration has them: the
user opts in and acknowledges the experimental label.
"""
import math
import numpy as np
from . import config, db

TIERS = {
    'basic': {'label': 'Basic', 'divisions': 100, 'feature_extra': 1, 'layers': 3, 'max_cells': 2_000_000,
              'wake_boxes': 1, 'wake_offset': 2, 'adaptive_cycles': 0, 'iterations': 2000,
              'description': 'Quick concept comparison. Coarse surface resolution; trends rather than absolute values.'},
    'regular': {'label': 'Regular', 'divisions': 200, 'feature_extra': 1, 'layers': 4, 'max_cells': 8_000_000,
                'wake_boxes': 2, 'wake_offset': 2, 'adaptive_cycles': 0, 'iterations': 4000,
                'description': 'Design work. Finer surface and a nested wake refinement.'},
    'advanced': {'label': 'Advanced', 'divisions': 400, 'feature_extra': 2, 'layers': 5, 'max_cells': 25_000_000,
                 'wake_boxes': 3, 'wake_offset': 2, 'adaptive_cycles': 0, 'iterations': 6000,
                 'description': 'Detailed study. Fine surface and three wake boxes. '
                                'Bounded by this computer\'s memory.'},
}
# On large, fast models a y+ 50 first layer is hundreds of times thinner than the surface cell and
# snappyHexMesh drops the stack. A wall function is valid up to y+ 300, so the first layer may grow
# this much (y+ 200); after that, layers are added up to the limit.
FIRST_LAYER_GROWTH = 4.0
MAX_LAYERS = 12
SNAPPY_GB_PER_MILLION = 2.0
MAX_SURFACE_LEVEL = 6


def memory_cells():
    """Largest cell count serial snappyHexMesh can build within the worker memory ceiling."""
    return int(config.MEMORY_GB*0.8/SNAPPY_GB_PER_MILLION*1e6)


def reference_length(spec, meta):
    lo, hi = np.asarray(meta['bounds'])
    return max(float(spec.references.length), float(max(hi-lo))*0.1, 1e-6)


def bridge_layers(mesh, surface_cell):
    """(first layer, layer count) whose outer layer reaches validation.OUTER_LAYER_TARGET of the
    surface cell: thicken the first layer inside the wall function's range, then add layers."""
    from .validation import OUTER_LAYER_TARGET
    first, ratio, count = float(mesh.first_layer_m), float(mesh.expansion_ratio), int(mesh.layers)
    target = OUTER_LAYER_TARGET*surface_cell
    if count < 1 or target <= 0 or first*ratio**(count - 1) >= target:
        return first, count
    if mesh.wall_treatment != 'resolved':
        first = min(first*FIRST_LAYER_GROWTH, target/ratio**(count - 1))
    while count < MAX_LAYERS and ratio > 1 and first*ratio**(count - 1) < target*(1 - 1e-9):
        count += 1
    return first, count


def resolve(spec, tier, meta=None):
    """Return a copy of spec with tier settings applied (tier name kept for display)."""
    if tier == 'custom':
        return spec
    from . import validation
    from .mesh_guidance import recommend
    meta = meta or db.geometry(spec.geometry_id)
    settings = TIERS[tier]
    out = spec.model_copy(deep=True)
    length = reference_length(spec, meta)
    extent = np.asarray(spec.domain.maximum, float) - np.asarray(spec.domain.minimum, float)
    longest = float(extent.max())
    target = length/settings['divisions']
    base_cells = out.mesh.base_cells
    level = math.ceil(math.log2(max(longest/base_cells/target, 1)))
    if level > MAX_SURFACE_LEVEL:
        # Refining the background is cheaper than more than six octree levels.
        base_cells = min(200, math.ceil(longest/(target*2**MAX_SURFACE_LEVEL)))
        level = math.ceil(math.log2(max(longest/base_cells/target, 1)))
    level = int(min(max(level, 1), MAX_SURFACE_LEVEL))
    # Adaptive refinement is experimental: the tier adds no cycles, the configuration's own
    # (opt-in) count is kept.
    adaptive = max(settings['adaptive_cycles'], out.mesh.adaptive_cycles) if 'adaptive_mesh' in validation.COMPILED_FEATURES else 0
    out.mesh = out.mesh.model_copy(update={
        'tier': tier, 'base_cells': int(base_cells), 'surface_level': level,
        'feature_level': int(min(level + settings['feature_extra'], 7)),
        'max_cells': int(min(settings['max_cells'], max(memory_cells(), 100_000))),
        'nested_wake_boxes': settings['wake_boxes'] if spec.mode != 'internal' else 1,
        'wake_level_offset': settings['wake_offset'],
        'adaptive_cycles': adaptive})
    out.mesh.first_layer_m = validation.first_layer_thickness(out)
    out.mesh.layers = settings['layers']
    plan = validation.layer_plan(out)
    if not plan['fits']:
        out.mesh.layers = max(plan['feasible_layers'], 1 if plan['feasible_layers'] else 0)
    elif spec.schema_version >= 2:
        out.mesh.first_layer_m, out.mesh.layers = bridge_layers(out.mesh, plan['surface_cell_m'])
    # The body box sits one level coarser than the surface unless thin features need more:
    # recommend() never returns less than the surface level, so equality means "not thin".
    thin = recommend(out, meta)['body_level']
    out.mesh.body_level = thin if thin > level else max(level - 1, 1)
    out.solver = out.solver.model_copy(update={'iterations': settings['iterations']})
    # The tier sets the iteration budget; early stopping stays as configured (off by default).
    out.convergence = out.convergence.model_copy(update={'cap': settings['iterations']})
    return out


def off_grid(spec):
    """Move the point inside the fluid off the background grid's planes.

    snappyHexMesh refuses a locationInMesh that lies on a cell face, edge or vertex. The preset
    places it a round fraction of the model length from the domain corner, and the domain is a
    round number of model lengths, so it often falls exactly on a background (or refined, i.e.
    halved) grid plane. A shift of 0.137 background cells per affected axis is not a dyadic
    fraction, so no refinement level puts a plane there either."""
    if spec.schema_version < 2:
        return spec  # v1 specs keep their recorded configuration (and identity) unchanged
    low, high = np.asarray(spec.domain.minimum, float), np.asarray(spec.domain.maximum, float)
    extent = high - low
    counts = np.maximum(4, np.ceil(spec.mesh.base_cells*extent/max(extent.max(), 1e-300))).astype(int)
    spacing = extent/counts
    point = np.asarray(spec.domain.fluid_point, float)
    cells = (point - low)/np.maximum(spacing, 1e-300)
    on_plane = np.abs(cells*256 - np.round(cells*256)) < 1e-6
    if not on_plane.any():
        return spec
    shifted = np.where(on_plane, point + 0.137*spacing, point)
    out = spec.model_copy(deep=True)
    out.domain.fluid_point = tuple(float(v) for v in shifted)
    return out


def apply(spec, meta=None):
    tier = spec.mesh.tier
    return off_grid(spec if tier == 'custom' else resolve(spec, tier, meta))


def describe():
    return [{'tier': key, 'label': value['label'], 'description': value['description'],
             'surface_cell_fraction': 1/value['divisions'], 'layers': value['layers'], 'iterations': value['iterations'],
             'max_cells': min(value['max_cells'], memory_cells())} for key, value in TIERS.items()]
