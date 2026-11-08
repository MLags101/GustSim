"""Mesh-independence studies: GCI arithmetic, the auto-stop verdict and the sequential levels."""
import math

import pytest

from gustsim import batches, db, geometry, mesh_study, pipeline, presets
from gustsim.models import Batch, MeshStudy, PresetRequest, Primitive, SimulationSpec


def test_observed_order_and_gci_follow_celik_et_al():
    # A quantity converging at second order: f = 1 + 0.5 h^2 on h = 1, 1/r, 1/r^2 with r = 2.
    r = 2.0
    cells = [8.0**2, 8.0, 1.0]  # cells grow as r^3 per level, finest first
    values = [1 + 0.5/16, 1 + 0.5/4, 1 + 0.5]
    p, s = mesh_study.observed_order(values[0], values[1], values[2], r, r)
    assert s == 1 and p == pytest.approx(2.0, abs=1e-8)
    result = mesh_study.gci(cells, values)
    assert result['grids'] == 3 and result['order'] == pytest.approx(2.0)
    assert result['extrapolated'] == pytest.approx(1.0, abs=1e-9)
    ea = abs((values[0] - values[1])/values[0])
    assert result['gci_fine'] == pytest.approx(1.25*ea/(r**2 - 1))


def test_two_grids_and_oscillation_fall_back_to_the_formal_order():
    two = mesh_study.gci([8.0, 1.0], [1.02, 1.1])
    assert two['grids'] == 2 and two['safety_factor'] == 3.0 and two['order'] == 2.0
    oscillating = mesh_study.gci([64.0, 8.0, 1.0], [1.0, 1.1, 0.95])
    assert oscillating['safety_factor'] == 3.0 and 'Oscillatory' in oscillating['note']


def member(level, value, status='completed', converged=True, cells=None):
    return {'id': f's{level}', 'level': level, 'value': value, 'status': status, 'converged': converged,
            'cells': cells or 1000*2.744**(level - 1)}


def test_verdict_stops_when_the_load_settles_and_ignores_unconverged_levels():
    assert mesh_study.assess([member(1, 0.5)], 0.02, 3)['state'] == 'continue'
    assert mesh_study.assess([member(1, 0.5), member(2, 0.505)], 0.02, 3)['state'] == 'independent'
    # An unconverged middle level is reported but does not enter the comparison.
    state = mesh_study.assess([member(1, 0.5), member(2, 0.6, converged=False), member(3, 0.51)], 0.02, 4)
    assert state['used'] == [1, 3] and state['state'] == 'independent'
    assert mesh_study.assess([member(1, 0.5), member(2, 0.6)], 0.02, 2)['state'] == 'budget'
    assert mesh_study.assess([member(1, 0.5), member(2, None, status='failed')], 0.02, 3)['state'] == 'stopped'
    assert mesh_study.assess([member(1, 0.5), member(2, None, status='solving')], 0.02, 3)['state'] == 'running'


def test_three_converged_levels_produce_gate_measurements():
    members = [member(1, 0.6), member(2, 0.55), member(3, 0.54)]
    state = mesh_study.assess(members, 0.005, 3)
    data = mesh_study.measurements(members, 'cd', state['used'])
    assert [r['cd'] for r in data['resolutions']] == [0.6, 0.55, 0.54]
    from gustsim import benchmarks
    assert benchmarks.evaluate(data)['benchmark'] == 'mesh_study'


def base_spec():
    created = geometry.add_primitive(Primitive(shape='sphere', name='body', radius=0.1))
    names = [p['name'] for p in created['patches']]
    spec = SimulationSpec.model_validate(presets.generate(PresetRequest(geometry_id=created['id'], kind='aerodynamics',
                                                                        patches=names, speed=10, tier='basic'))['spec'])
    spec.use_case.confirmed = True
    return SimulationSpec.model_validate(spec.model_dump())


def test_levels_refine_the_background_by_a_constant_ratio():
    batch = Batch(name='study', base=base_spec(), kind='mesh_study', mesh_study=MeshStudy(ratio=1.5), acknowledge_review=True)
    first, third = batches.level_spec(batch, 1), batches.level_spec(batch, 3)
    assert first.mesh.tier == 'custom' and third.mesh.tier == 'custom'
    assert third.mesh.base_cells == round(first.mesh.base_cells*1.5**2)
    assert third.mesh.surface_level == first.mesh.surface_level
    with pytest.raises(ValueError, match='no parameters'):
        Batch(name='x', base=base_spec(), kind='mesh_study', parameters=[{'path': 'flow.speed', 'values': [1, 2]}])


def test_study_queues_the_next_level_only_after_the_previous_finishes(monkeypatch):
    batch = Batch(name='study', base=base_spec(), kind='mesh_study', mesh_study=MeshStudy(max_levels=3), acknowledge_review=True)
    study = batches.create(batch)
    assert len(study['members']) == 1 and study['mesh_study']['state'] == 'running'
    first = study['members'][0]['id']
    # Pretend the first level finished and converged with a load.
    with db.connection() as c:
        c.execute("UPDATE simulations SET status='completed', summary=? WHERE id=?",
                  ('{"headline": {"cd": 0.5}, "cells": 1000, "numerical_status": "checks_passed"}', first))
    state = batches.advance_mesh_study(study['id'])
    assert [m['level'] for m in state['members']] == [1, 2] and state['state'] == 'running'
    # Calling it again (a restart) does not queue a duplicate level.
    assert len(batches.advance_mesh_study(study['id'])['members']) == 2
