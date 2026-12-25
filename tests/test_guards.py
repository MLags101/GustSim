"""Plausibility guards, failure advice and the mesh-unit hint. None of these run OpenFOAM."""
import json
import math

import pytest

from gustsim import failures, foam, geometry, monitor
from gustsim.guards import Guard, peak_column
from gustsim.models import Primitive, SimulationSpec
from gustsim.validation import defaults


def test_velocity_guard_ignores_the_startup_spike_and_trips_on_a_sustained_jet():
    guard = Guard(speed=10, budget=1000)
    for iteration in range(1, 400):
        assert guard.add_peak(iteration, 500.0 if iteration < 50 else 30.0) is None
    for iteration in range(400, 424):
        assert guard.add_peak(iteration, 150.0) is None
    verdict = guard.add_peak(424, 150.0)
    assert verdict['code'] == 'implausible_velocity' and verdict['iteration'] == 424
    assert '10 x the reference speed' in verdict['detail']


def test_one_plausible_sample_in_the_window_keeps_the_solve_running():
    guard = Guard(speed=10, budget=200)
    for iteration in range(100, 160):
        guard.add_peak(iteration, 99.0 if iteration % 10 else 50.0)
    assert guard.verdict is None


def test_load_guard_catches_non_finite_and_absurd_coefficients():
    guard = Guard(speed=20, budget=100, area=0.1, density=1.2)
    assert guard.add_force(150, [1.0, 0.0, 0.0]) is None
    assert guard.add_force(151, [3e5, 0, 0])['code'] == 'implausible_load'
    other = Guard(speed=20, budget=100, area=0.1, density=1.2)
    assert other.add_force(150, [math.nan, 0, 0])['code'] == 'implausible_load'


def test_guard_without_a_reference_speed_is_inactive_not_passed():
    guard = Guard(speed=0, budget=500)
    assert guard.active is False
    for iteration in range(300, 400):
        assert guard.add_peak(iteration, 1e6) is None


def test_peak_column_reads_the_fieldminmax_header():
    assert peak_column(['Time', 'min(mag(U))', 'max(mag(U))']) == 2
    assert peak_column(None) is None


def external_spec():
    created = geometry.add_primitive(Primitive(shape='sphere', name='body', radius=0.2))
    spec = defaults(created['id'])
    data = spec.model_dump(mode='json')
    data.update(schema_version=2)
    data['flow']['speed'] = 10
    data['solver']['iterations'] = 400
    return SimulationSpec.model_validate(data)


def test_v2_cases_carry_the_peak_velocity_object_and_the_stop_file(tmp_path):
    spec = external_spec()
    foam.compile_case(spec, tmp_path)
    control = (tmp_path/'system/controlDict').read_text()
    assert 'peakVelocity { type fieldMinMax;' in control and 'location no;' in control
    assert 'gustsimStop { type abort;' in control


def test_monitor_stops_and_records_an_implausible_solve(tmp_path, monkeypatch):
    monkeypatch.setattr(monitor.db, 'event', lambda *a, **k: None)
    spec = external_spec()
    table = tmp_path/'postProcessing/peakVelocity/0/fieldMinMax.dat'
    table.parent.mkdir(parents=True)
    rows = ''.join(f'{i} 0.1 {12.0 if i < 200 else 400.0}\n' for i in range(1, 260))
    # The header v2606 writes for `mode magnitude; location no;` (seen on the pinned image).
    table.write_text('# Field minima and maxima\n# Time            \tmin(U)            \tmax(U)            \n' + rows)
    watcher = monitor.SolveMonitor('run', tmp_path, spec)
    assert watcher() == 'stop'
    assert watcher.implausible['code'] == 'implausible_velocity'
    summary = watcher.finish(259)
    assert summary['stop']['by'] == 'implausible_flow' and summary['guard']['verdict']['code'] == 'implausible_velocity'
    assert json.loads((tmp_path/'results/convergence.json').read_text())['guard']['active'] is True


def test_known_failures_become_advice(tmp_path):
    logs = tmp_path/'logs'
    logs.mkdir()
    (logs/'meshing.log').write_text('FOAM FATAL ERROR: Point (-0.6 -0.6 -0.6) is not inside the mesh or on a face or edge.')
    (logs/'solve.log').write_text('#0 Foam::error::printStack\nFloating point exception (core dumped)')
    codes = [item['code'] for item in failures.advise(tmp_path, 'solve failed')]
    assert codes == ['mesh_point_outside', 'floating_point']
    assert failures.advise(tmp_path/'nothing', 'unrelated') == []
    quiet = tmp_path/'quiet'
    (quiet/'logs').mkdir(parents=True)
    (quiet/'logs/solve.log').write_text('sigFpe : Enabling floating point exception trapping (FOAM_SIGFPE).\nTime = 1\n')
    assert failures.advise(quiet, 'solve exceeded the configured time limit') == []
    assert failures.advise(tmp_path/'nothing', 'solve failed: implausible flow at iteration 300')[0]['code'] == 'implausible_flow'


# extent is the largest size in metres under `units`: a 0.25 m frame exported in metres and read
# as millimetres is 0.00025 m; a 400 mm part read as metres is 400 m.
@pytest.mark.parametrize('extent, units, suggest', [(0.00025, 'mm', 'm'), (400.0, 'm', 'mm'), (0.3, 'm', None)])
def test_unit_hint(extent, units, suggest):
    hint = geometry.unit_hint(extent, units)
    if suggest is None:
        assert hint is None
    else:
        assert hint['suggest'] == suggest
        assert 0.005 <= extent*hint['scale'] <= 50


def test_the_log_header_is_not_a_trapped_exception(tmp_path):
    from gustsim import failures
    logs = tmp_path/'logs'; logs.mkdir()
    (logs/'meshing.log').write_text('trapFpe: Floating point exception trapping enabled (FOAM_SIGFPE).')
    assert not failures.advise(tmp_path, 'The mesh leaked')
