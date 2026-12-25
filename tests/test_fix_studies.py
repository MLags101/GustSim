"""Angle sweeps, trim and other sequential studies. No OpenFOAM runs."""
import json
import math

import numpy as np
import pytest
from test_results_package import box_case
from test_trim import quad_spec

from gustsim import batches, db, pipeline, trim
from gustsim.models import Batch, Trim


def test_angle_sweeps_turn_the_wind_axes_with_the_flow():
    _, spec, _ = box_case()
    batch = Batch(name='alpha', base=spec, kind='sweep', acknowledge_review=True, parameters=[{'path': 'flow.alpha_deg', 'values': [0, 5, -10]}])
    for _, values, member in batches.expand(batch):
        flow = np.asarray(member.flow.velocity())/member.flow.speed
        assert member.references.drag_axis == pytest.approx(flow)
        assert np.dot(member.references.lift_axis, flow) == pytest.approx(0, abs=1e-12) and member.references.lift_axis[2] > 0.9
        if values['flow.alpha_deg']:
            assert member.references.object_forward == pytest.approx((-1, 0, 0)), 'body axes keep the base attitude'
    # A pure axial body force of 0.05 at 5 degrees used to be reported against the old axes.
    both = Batch(name='grid', base=spec, kind='grid', acknowledge_review=True,
                 parameters=[{'path': 'flow.alpha_deg', 'values': [8]}, {'path': 'flow.beta_deg', 'values': [6]}])
    member = batches.expand(both)[0][2]
    assert member.references.drag_axis == pytest.approx(np.asarray(member.flow.velocity())/member.flow.speed)


def test_angle_sweeps_leave_deliberately_different_axes_alone():
    _, spec, _ = box_case()
    spec.references.drag_axis = (0, 1, 0)
    batch = Batch(name='alpha', base=spec, kind='sweep', acknowledge_review=True, parameters=[{'path': 'flow.alpha_deg', 'values': [5]}])
    assert batches.expand(batch)[0][2].references.drag_axis == (0, 1, 0)


def complete_iteration(study, force, moment=(0, 0, 0)):
    last = study['trim']['iterations'][-1]
    run = db.enqueue(pipeline.get(last['id'])['spec'], 'solve')
    db.update(run['id'], status='completed', result={'metrics': {'force_n': list(force), 'moment_nm': list(moment)}})
    with db.connection() as c:
        c.execute("UPDATE simulations SET status='completed', summary=? WHERE id=?",
                  (json.dumps({'results_run_id': run['id'], 'numerical_status': 'checks_passed', 'headline': {}}), last['id']))


def test_trim_total_uses_the_real_front_and_rear_disk_counts():
    spec, _ = quad_spec()
    settings = Trim(weight_n=10.0, cg=(0, 0, 0))
    disks = sorted(spec.elements.actuator_disks, key=lambda d: np.dot(d.center, trim.body_axes(spec)[0]))
    spec.elements.actuator_disks = disks[1:]  # one rear, two front
    assert trim.groups(spec, settings.cg) == (2, 1)
    front, rear, balanced = trim.split(spec, 10.0, (0, 0, 0), settings.cg)
    assert balanced and 2*front + rear == pytest.approx(10) and front != pytest.approx(rear)
    study = batches.create(Batch(name='trim', base=spec, kind='trim', trim=settings, acknowledge_review=True))
    values = study['trim']['iterations'][0]
    complete_iteration(study, (0, 0, 0))
    seen = {}
    step = trim.step
    def spy(base, options, pitch, total, *rest):
        seen['total'] = total
        return step(base, options, pitch, total, *rest)
    trim.step = spy
    try:
        batches.trim_state(study['id'], study['definition'])
    finally:
        trim.step = step
    assert seen['total'] == pytest.approx(2*values['front_n'] + values['rear_n'])


def test_trim_converges_only_when_the_split_has_settled():
    spec, _ = quad_spec()
    settings = Trim(weight_n=10.0, cg=(0, 0, 0))
    lateral = trim.body_axes(spec)[2]
    args = (spec, settings, math.degrees(math.atan2(1.0, 10.0)), math.hypot(1, 10), -1.0*trim.earth_axes(spec, math.degrees(math.atan2(1, 10)))[0], 0.3*lateral)
    settled = trim.step(*args)
    assert settled['converged'], 'pitch and total alone have settled'
    assert not trim.step(*args, 2.5, 2.5)['converged']
    assert trim.step(*args, settled['front_n'], settled['rear_n'])['converged']


def test_a_trim_step_that_cannot_be_set_up_is_reported_on_the_study(monkeypatch):
    spec, _ = quad_spec()
    study = batches.create(Batch(name='trim', base=spec, kind='trim', trim=Trim(weight_n=10.0, cg=(0, 0, 0)), acknowledge_review=True))
    complete_iteration(study, (-1.0, 0, 0.3))
    original = batches.queue_trim_iteration
    def broken(*a, **k):
        raise ValueError('Trim iteration 2: the disk leaves the domain')
    monkeypatch.setattr(batches, 'queue_trim_iteration', broken)
    state = batches.advance_trim(study['id'])
    assert state['state'] == 'stopped' and 'leaves the domain' in state['reason']
    monkeypatch.setattr(batches, 'queue_trim_iteration', original)
    assert batches.advance_trim(study['id'])['state'] == 'running', 'a later attempt clears the message'
    assert batches.study_row(study['id'])[1] is None


def test_a_study_step_is_created_once():
    spec, _ = quad_spec()
    batch = Batch(name='trim', base=spec, kind='trim', trim=Trim(weight_n=10.0, cg=(0, 0, 0)), acknowledge_review=True)
    study = batches.create(batch)
    for _ in range(2):
        batches.queue_trim_iteration(study['id'], batch, 2, 5.0, 2.5, 2.5)
    assert len(batches.study_members(study['id'])) == 2
