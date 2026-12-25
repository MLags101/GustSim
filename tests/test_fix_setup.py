"""Guard, mesh-scale, validation, study and refinement fixes. No OpenFOAM runs."""
import math
import re

import numpy as np
import pytest
import trimesh
from pydantic import ValidationError

from gustsim import amr, foam, geometry, guards, mesh_tiers, presets, validation, wheels, workflow
from gustsim.models import (ActuatorDisk, Boundary, PresetRequest, Primitive, RotatingZone, SimulationSpec, StudyParameter,
                            Variant)


def aero(radius=0.1, speed=20.0, tier='custom'):
    g = geometry.add_primitive(Primitive(shape='sphere', radius=radius))
    data = presets.generate(PresetRequest(geometry_id=g['id'], kind='aerodynamics', patches=[p['name'] for p in g['patches']],
                                          speed=speed, tier=tier))['spec']
    data['use_case'].update(confirmed=True, references_confirmed=True)
    return SimulationSpec.model_validate(data)


def duct(contraction=1.0, inlet=None, outlet=None, **boundary):
    """A round duct along x (radius 0.1 m) whose middle narrows by `contraction` in area."""
    throat = 0.1/math.sqrt(contraction)
    profile = np.array([[0, 0], [.1, 0], [.1, .4], [throat, .6], [throat, .8], [.1, 1.0], [.1, 1.4], [0, 1.4]])
    mesh = trimesh.creation.revolve(profile, sections=64)
    mesh.apply_transform(trimesh.transformations.rotation_matrix(math.pi/2, [0, 1, 0]))
    assert mesh.is_watertight
    g = geometry.import_stl('duct.stl', mesh.export(file_type='stl'), 'm')
    mesh, groups = geometry.load(g['id'])
    spec = validation.defaults(g['id'])
    spec.mode = 'internal'
    walls = []
    for patch in g['patches']:
        faces = groups == patch['group']
        normal, x = mesh.face_normals[faces].mean(axis=0), mesh.triangles[faces][..., 0]
        if normal[0] < -0.99 and x.max() < 1e-6:
            walls.append(Boundary(patch=patch['name'], **(inlet or {'kind': 'velocity_inlet', 'velocity': (1, 0, 0)})))
        elif normal[0] > 0.99 and x.min() > 1.4 - 1e-6:
            walls.append(Boundary(patch=patch['name'], **(outlet or {'kind': 'pressure_outlet'})))
        else:
            walls.append(Boundary(patch=patch['name'], kind='wall'))
    spec.boundaries = walls
    assert sum(b.kind != 'wall' for b in walls) == 2
    spec.flow.speed = 1.0
    return spec


# ---- guard reference speed (finding 3) ------------------------------------------------------

def run_guard(spec, peak):
    guard = guards.Guard(guards.reference_speed(spec), 1000, spec.references.area, spec.fluid.density)
    for iteration in range(1, 1000):
        if guard.add_peak(iteration, peak):
            return guard.verdict
    return None


def test_a_contraction_is_judged_against_its_throat_speed():
    spec = duct(contraction=12)
    speed = guards.reference_speed(spec)
    assert speed == pytest.approx(12, rel=0.03)
    # The throat really runs at 12 m/s with a 1 m/s inlet: 10 x the inlet speed stopped it.
    assert run_guard(spec, 14.0) is None
    assert run_guard(spec, 1000.0)['code'] == 'implausible_velocity', 'a real runaway is still caught'


def test_a_straight_duct_keeps_its_tight_limit():
    speed = guards.reference_speed(duct())
    assert speed == pytest.approx(1.0, rel=0.01)


def test_a_pressure_driven_passage_uses_the_bernoulli_speed():
    spec = duct(inlet={'kind': 'pressure_inlet', 'pressure_pa': 100})
    spec.flow.speed = 0.1
    assert guards.reference_speed(spec) == pytest.approx(math.sqrt(200/spec.fluid.density), rel=1e-6)


def test_a_flow_rate_inlet_sets_the_speed():
    area = math.pi*0.1**2
    spec = duct(inlet={'kind': 'flow_inlet', 'flow_rate': 30*area})
    assert guards.reference_speed(spec) == pytest.approx(30, rel=0.02)


def test_wall_pressure_does_not_trip_the_load_limit_of_a_passage():
    spec = duct(outlet={'kind': 'pressure_outlet', 'pressure_pa': 2e5})
    spec.references.area = math.pi*0.1**2
    guard = guards.Guard(guards.reference_speed(spec), 1000, spec.references.area, spec.fluid.density)
    # 2 bar gauge on one end cap: a real load, ten thousand times q A at 1 m/s.
    assert guard.add_force(900, [2e5*math.pi*0.1**2, 0, 0]) is None
    assert guard.add_force(901, [1e12, 0, 0])['code'] == 'implausible_load'


def test_an_actuator_disk_wake_is_part_of_the_reference_speed():
    spec = aero(speed=0.5)
    spec.elements.actuator_disks = [ActuatorDisk(name='front', center=(0, 0, 0), axis=(0, 0, 1), diameter_m=0.2, thrust_n=20)]
    # Hover momentum theory: the far wake runs at 2 sqrt(T / 2 rho A).
    wake = 2*math.sqrt(20/(2*spec.fluid.density*math.pi*0.1**2))
    assert guards.reference_speed(spec) == pytest.approx(wake, rel=0.05)


def test_reference_speed_of_an_external_body_is_the_free_stream():
    assert guards.reference_speed(aero(speed=20)) == pytest.approx(20)


# ---- scale of the mesh acceptance (finding 4) -----------------------------------------------

def min_volumes(spec, folder):
    foam.compile_case(spec, folder)
    texts = [(folder/'system'/name).read_text() for name in ('snappyHexMeshDict', 'meshQualityDict')]
    return [float(re.search(r'minVol ([^;]+);', text).group(1)) for text in texts], texts


def test_minimum_volume_follows_small_models_only(tmp_path):
    (normal, gate), texts = min_volumes(aero(radius=0.1, tier='basic').model_copy(), tmp_path/'normal')
    assert normal == gate == 1e-13 and all('minVol 1e-13;' in t for t in texts), 'ordinary sizes keep the limit'
    small = mesh_tiers.apply(aero(radius=0.001, tier='regular'))
    (snappy, gate), _ = min_volumes(small, tmp_path/'small')
    h = foam.smallest_cell(small)
    pyramid = h*h*min(h, small.mesh.first_layer_m)/6
    assert snappy == gate < 1e-13
    assert 0 < gate < pyramid, 'a perfect cell of the requested size must pass'
    assert gate == pytest.approx(0.02*pyramid, rel=1e-2)


def test_v1_cases_keep_the_fixed_minimum_volume():
    v1 = validation.defaults(aero(radius=0.001).geometry_id)
    assert v1.schema_version == 1
    assert foam.minimum_pyramid_volume(v1) == '1e-13'


def test_relaxed_snapping_never_exceeds_the_acceptance_gate(tmp_path):
    spec = aero()
    spec.mesh.quality_profile = 'relaxed'
    foam.compile_case(spec, tmp_path/'case')
    snappy = (tmp_path/'case/system/snappyHexMeshDict').read_text()
    gate = float(re.search(r'maxNonOrtho ([\d.]+);', (tmp_path/'case/system/meshQualityDict').read_text()).group(1))
    limits = [float(v) for v in re.findall(r'maxNonOrtho ([\d.]+);', snappy)]
    assert len(limits) == 2 and max(limits) <= gate, limits
    assert 'nRelaxedIter 30' in snappy, 'the profile still works harder on the layers'


# ---- reference sizes of small models (finding 4) --------------------------------------------

def test_small_models_keep_their_own_reference_length_and_area():
    g = geometry.add_primitive(Primitive(shape='sphere', radius=0.0004))
    spec = validation.defaults(g['id'])
    assert spec.references.length == pytest.approx(0.0008, rel=0.02)
    assert spec.references.area == pytest.approx(math.pi*0.0004**2, rel=0.05)
    preset = aero(radius=0.0004)
    assert preset.references.length == pytest.approx(0.0008, rel=0.02)
    assert preset.references.area == pytest.approx(math.pi*0.0004**2, rel=0.05)


# ---- prism layers of large, fast models (finding 5) -----------------------------------------

def test_tier_layers_reach_the_surface_cell_of_a_large_fast_model():
    spec = mesh_tiers.apply(aero(radius=2.5, speed=60, tier='regular'))
    plan = validation.layer_plan(spec)
    assert plan['fits'] and not plan['too_thin']
    assert plan['outer_layer_m'] >= 0.05*plan['surface_cell_m']
    assert spec.mesh.layers <= mesh_tiers.MAX_LAYERS
    target = validation.first_layer_thickness(spec)
    assert target <= spec.mesh.first_layer_m <= 4*target*(1 + 1e-9), 'the wall function stays inside its range'


def test_wall_resolved_layers_keep_their_first_cell():
    spec = aero(radius=2.5, speed=60, tier='regular')
    spec.mesh.wall_treatment = 'resolved'
    out = mesh_tiers.apply(spec)
    assert out.mesh.first_layer_m == pytest.approx(validation.first_layer_thickness(out))


def test_a_too_thin_outer_layer_is_reported():
    spec = aero(radius=2.5, speed=60)
    spec.mesh.layers, spec.mesh.first_layer_m, spec.mesh.expansion_ratio = 3, 1e-5, 1.2
    assert validation.layer_plan(spec)['too_thin']
    assert any('too thin' in w for w in validation.validate(spec)['warnings'])


# ---- drag axis against the flow (finding 1) -------------------------------------------------

def axis_warnings(spec):
    return [f for f in validation.validate(spec)['findings'] if 'off the flow direction' in f.get('detail', '')]


def test_a_flow_turned_without_its_drag_axis_is_a_review_finding():
    spec = aero()
    assert not axis_warnings(spec)
    aligned = spec.flow.alpha_deg
    spec.flow.alpha_deg = aligned + 0.3
    assert not axis_warnings(spec), 'half a degree is tolerated'
    spec.flow.alpha_deg = aligned + 8
    found = axis_warnings(spec)
    assert len(found) == 1 and found[0]['status'] == 'review' and '8 degrees' in found[0]['detail']
    spec.flow.speed = 0
    assert not axis_warnings(spec), 'no wind, no wind axes'


# ---- study path without a compiler (finding 19) ---------------------------------------------

def test_a_yaw_study_is_rejected_when_defined():
    for make in (lambda: StudyParameter(path='environment.yaw_deg', values=[0, 5]),
                 lambda: Variant(name='turned', overrides={'environment.yaw_deg': 5})):
        with pytest.raises(ValidationError, match='flow.beta_deg'):
            make()
    assert StudyParameter(path='flow.beta_deg', values=[0, 5]).path == 'flow.beta_deg'


# ---- near-wall sizing with several rotors (finding 20) --------------------------------------

def test_first_layer_uses_the_fastest_of_all_rotors():
    spec = aero(speed=1)
    spec.rotation.enabled, spec.rotation.rpm, spec.rotation.blade_radius = True, 100, 0.05
    alone = validation.first_layer_thickness(spec)
    spec.elements.rotating_zones = [RotatingZone(name='fast', rpm=9000, blade_radius=0.1, radius=0.12, length=0.05,
                                                 origin=(1, 0, 0), axis=(0, 0, 1), patches=['x'])]
    assert validation.first_layer_thickness(spec) < alone/5


# ---- mesh identity and adaptive refinement (findings 7, 8) ----------------------------------

def test_a_sliding_mesh_never_reuses_an_mrf_mesh():
    spec = aero()
    steady = workflow.mesh_identity(spec)
    spec.time.mode, spec.time.sliding_mesh = 'transient', True
    assert workflow.mesh_identity(spec) != steady


def test_adaptive_band_is_a_few_refined_cells():
    spec = aero(tier='regular')
    spec = mesh_tiers.apply(spec)
    distance, level = amr.distance_and_level(spec)
    extent = max(b - a for a, b in zip(spec.domain.minimum, spec.domain.maximum))
    cell = extent/spec.mesh.base_cells/2**level
    assert 2*cell <= distance <= 6*cell


@pytest.mark.parametrize('ended', [{'finish': 1}, {'result': {'termination': 'user_stopped'}}, {'result': {'termination': 'time_limit'}}])
def test_no_refinement_from_a_solve_that_was_ended_early(ended):
    spec = aero()
    spec.mesh.adaptive_cycles = 1
    data = spec.model_dump(mode='json')
    solve = {'id': 's', 'kind': 'solve', 'status': 'completed', 'parent_id': None, 'simulation_id': 'x', 'spec': data, 'result': {}}
    assert amr.action({'id': 'x', 'spec': data}, [solve]) == ('indicator', solve)
    assert amr.action({'id': 'x', 'spec': data}, [{**solve, **ended}]) is None


# ---- wheels (finding 17) --------------------------------------------------------------------

def test_wheel_centre_does_not_follow_the_tessellation(monkeypatch):
    """Half of the wheel finely tessellated: the vertex mean moved towards it."""
    wheel = trimesh.creation.cylinder(radius=0.3, height=0.2, sections=48)
    wheel.apply_transform(trimesh.transformations.rotation_matrix(math.pi/2, [1, 0, 0]))
    for _ in range(3):
        fine = np.flatnonzero(wheel.triangles_center[:, 0] > 0.05)
        vertices, faces = trimesh.remesh.subdivide(wheel.vertices, wheel.faces, face_index=fine)
        wheel = trimesh.Trimesh(vertices, faces, process=False)
    meta = {'patches': [{'name': 'wheel', 'group': 0}], 'parts': [{'id': 'w', 'parent_id': None, 'name': 'wheel', 'patches': ['wheel']}]}
    monkeypatch.setattr(wheels.db, 'geometry', lambda _: meta)
    monkeypatch.setattr(wheels.geometry, 'load', lambda _: (wheel, np.zeros(len(wheel.faces), int)))
    assert abs(wheel.vertices.mean(axis=0)[0]) > 0.02, 'the vertex mean is biased'
    found = wheels.detect('wheel', forward=(-1, 0, 0))['candidates']
    assert len(found) == 1
    assert found[0]['center'] == pytest.approx([0, 0, 0], abs=1e-3)
    assert found[0]['radius'] == pytest.approx(0.3, rel=0.01) and found[0]['width'] == pytest.approx(0.2, rel=0.01)
