"""Actuator disks, motor detection and forward-flight trim. No OpenFOAM runs."""
import json
import math

import numpy as np
import pytest
import trimesh

from gustsim import batches, capabilities, db, elements, foam, geometry, presets, rotors, trim, validation, workflow
from gustsim.models import ActuatorDisk, Batch, PresetRequest, SimulationSpec, Trim


def quad_mesh():
    parts = [trimesh.creation.box(extents=(0.12, 0.12, 0.04))]
    for angle in (45, 135):
        arm = trimesh.creation.box(extents=(0.46, 0.025, 0.012))
        arm.apply_transform(trimesh.transformations.rotation_matrix(np.radians(angle), (0, 0, 1)))
        parts.append(arm)
    for angle in (45, 135, 225, 315):
        pad = trimesh.creation.cylinder(radius=0.022, height=0.03)
        pad.apply_translation((0.2*np.cos(np.radians(angle)), 0.2*np.sin(np.radians(angle)), 0.01))
        parts.append(pad)
    return trimesh.util.concatenate(parts)


def quad_spec(speed=10.0):
    g = geometry.import_file('quad.stl', quad_mesh().export(file_type='stl'), units='m')
    g = geometry.prepare(g['id'], __import__('gustsim.models', fromlist=['Prepare']).Prepare(repair=True, component_surfaces=True))
    names = [p['name'] for p in g['patches']]
    spec = SimulationSpec.model_validate(presets.generate(PresetRequest(geometry_id=g['id'], kind='aerodynamics', patches=names,
                                                                        speed=speed, tier='basic'))['spec'])
    found = rotors.detect_motors(g['id'])
    spec.elements.actuator_disks = [ActuatorDisk(name=d['name'], center=d['center'], axis=d['axis'], diameter_m=d['diameter_m'], thrust_n=2.5)
                                    for d in found['disks']]
    spec.use_case.confirmed = True
    return SimulationSpec.model_validate(spec.model_dump()), g


def test_motor_detection_finds_the_four_pads():
    g = geometry.import_file('quad.stl', quad_mesh().export(file_type='stl'), units='m')
    found = rotors.detect_motors(g['id'])
    assert found['reason'] is None and len(found['disks']) == 4
    centres = sorted((round(d['center'][0], 2), round(d['center'][1], 2)) for d in found['disks'])
    assert centres == sorted((round(s*0.1414, 2), round(t*0.1414, 2)) for s in (-1, 1) for t in (-1, 1))
    assert found['disks'][0]['diameter_m'] == pytest.approx(10*0.0254)
    sphere = geometry.import_file('ball.stl', trimesh.creation.icosphere(radius=0.1).export(file_type='stl'), units='m')
    assert rotors.detect_motors(sphere['id'])['disks'] == []


def test_disks_compile_to_cell_zones_and_fixed_thrust_sources(tmp_path):
    spec, _ = quad_spec()
    report = validation.validate(spec)
    assert report['valid'], report['errors']
    assert 'actuator_disk' in report['experimental_features']
    assert capabilities.CAPABILITIES['actuator_disk']['maturity'] == 'experimental'
    case = foam.compile_case(spec, tmp_path)
    topo = (case/'system/topoSetDict').read_text()
    assert topo.count('source cylinderToCell') == 4 and 'name disk_motor1;type cellZoneSet' in topo
    options = (case/'constant/fvOptions').read_text()
    assert options.count('type vectorSemiImplicitSource') == 4 and 'volumeMode absolute' in options
    # 2.5 N pushing the vehicle up (+z): the air gains -2.5/rho along z.
    assert f'injectionRateSuSp {{ U ((0 0 {-2.5/spec.fluid.density:.12g}) 0); }}' in options
    assert 'disk_motor1' in __import__('gustsim.foam_elements', fromlist=['zone_list']).zone_list(spec)


def test_disk_thrust_is_physics_only_but_its_position_shapes_the_mesh():
    spec, _ = quad_spec()
    stronger = spec.model_copy(deep=True)
    stronger.elements.actuator_disks[0].thrust_n = 9.0
    assert workflow.mesh_identity(stronger) == workflow.mesh_identity(spec)
    moved = spec.model_copy(deep=True)
    moved.elements.actuator_disks[0].center = tuple(np.asarray(moved.elements.actuator_disks[0].center) + [0, 0, 0.01])
    assert workflow.mesh_identity(moved) != workflow.mesh_identity(spec)


def test_hover_momentum_theory_matches_the_closed_form():
    thrust, area, rho = 5.0, math.pi*0.127**2, 1.204
    result = elements.momentum_theory(thrust, area, rho, 0.0)
    induced = math.sqrt(thrust/(2*rho*area))
    assert result['induced_velocity_m_s'] == pytest.approx(induced, rel=1e-6)
    assert result['ideal_power_w'] == pytest.approx(thrust*induced, rel=1e-6)
    climbing = elements.momentum_theory(thrust, area, rho, 5.0)
    assert climbing['induced_velocity_m_s'] < induced  # inflow reduces the induced velocity


def test_trim_step_balances_forces_and_pitching_moment():
    spec, _ = quad_spec()
    settings = Trim(weight_n=10.0, cg=(0, 0, 0))
    travel, up = trim.earth_axes(spec, 0.0)
    # 1.5 N drag, 0.5 N lift and a 0.2 N·m aerodynamic moment about references.origin.
    _, _, lateral = trim.body_axes(spec)
    force = -1.5*travel + 0.5*up
    moment = 0.2*lateral
    out = trim.step(spec, settings, 0.0, 10.0, force, moment)
    assert out['pitch_deg'] == pytest.approx(math.degrees(math.atan2(1.5, 9.5)))
    assert out['thrust_n'] == pytest.approx(math.hypot(1.5, 9.5))
    assert out['pitch_balanced'] and 2*out['front_n'] + 2*out['rear_n'] == pytest.approx(out['thrust_n'])
    # The split cancels the moment about the CG (the load moment moved from the origin to the CG).
    forward, _, _ = trim.body_axes(spec)
    origin = np.asarray(spec.references.origin)
    total = float((moment + np.cross(origin - np.zeros(3), force))@lateral)
    for disk in spec.elements.actuator_disks:
        thrust = out['front_n'] if np.asarray(disk.center)@forward > 0 else out['rear_n']
        total += float(np.cross(np.asarray(disk.center), thrust*np.asarray(disk.axis))@lateral)
    assert total == pytest.approx(0.0, abs=1e-9)
    tilted = trim.attitude(spec, out['pitch_deg'], out['front_n'], out['rear_n'], settings)
    assert sorted({round(d.thrust_n, 9) for d in tilted.elements.actuator_disks}) == pytest.approx(sorted([out['front_n'], out['rear_n']]))
    assert np.dot(tilted.flow.velocity(), up) != 0  # the free stream now comes in at the pitch angle


def test_trim_study_iterates_from_simulated_loads():
    spec, _ = quad_spec()
    batch = Batch(name='trim', base=spec, kind='trim', trim=Trim(weight_n=10.0, cg=(0, 0, 0)), acknowledge_review=True)
    study = batches.create(batch)
    assert study['trim']['state'] == 'running' and len(study['trim']['iterations']) == 1
    first = study['trim']['iterations'][0]
    assert first['pitch_deg'] == pytest.approx(math.degrees(math.atan(0.12)))
    run = db.enqueue(spec.model_dump(), 'solve')
    db.update(run['id'], status='completed', result={'metrics': {'force_n': [-1.0, 0, 0.3], 'moment_nm': [0, 0, 0]}})
    with db.connection() as c:
        c.execute("UPDATE simulations SET status='completed', summary=? WHERE id=?",
                  (json.dumps({'results_run_id': run['id'], 'numerical_status': 'checks_passed', 'headline': {}}), first['id']))
    state = batches.advance_trim(study['id'])
    assert len(state['iterations']) == 2 and state['state'] == 'running'
    assert state['iterations'][0]['next'] is not None
    with pytest.raises(ValueError, match='actuator disks'):
        bare = spec.model_copy(deep=True); bare.elements.actuator_disks = []
        Batch(name='x', base=bare, kind='trim', trim=Trim(weight_n=1, cg=(0, 0, 0)))
