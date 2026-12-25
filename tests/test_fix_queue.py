"""Queue, cancellation, restart, retry, batch and trim fixes. No OpenFOAM runs."""
import json
import sys
import time

import pytest
from fastapi.testclient import TestClient
from test_results_package import box_case, complete_mesh
from test_user_stop import FAKE, FIXTURES, Watcher, running_solve, stop_hook

from gustsim import batches, config, db, pipeline, projects, retry, worker
from gustsim.api import app
from gustsim.jobs import package as package_job
from gustsim.jobs import report as report_job
from gustsim.models import Batch, SimulationSpec
from gustsim.worker import LocalExecutor


def speed_sweep(values=(10, 15, 20), **options):
    _, spec, _ = box_case()
    return batches.create(Batch(name='Sweep', base=spec, kind='sweep', acknowledge_review=True,
                                parameters=[{'path': 'flow.speed', 'values': list(values)}], **options))


def owner_and_members(detail):
    owner = next(m['id'] for m in detail['members'] if not m['batch']['mesh_from'])
    return owner, [m['id'] for m in detail['members'] if m['id'] != owner]


def runs_of(identifier, kind):
    return [r for r in pipeline.attempts(identifier) if r['kind'] == kind]


def finish_solve(identifier, headline=None):
    solve = runs_of(identifier, 'solve')[-1]
    db.update(solve['id'], status='completed', stage='completed', result={'headline': headline or {}})
    package = package_job.enqueue(solve['id'])
    db.update(package['id'], status='completed', stage='completed')
    return solve


# --- cancel -------------------------------------------------------------------------------------

def test_cancel_works_while_a_simulation_waits_for_review_or_a_shared_mesh():
    owner, (second, third) = owner_and_members(speed_sweep())
    assert pipeline.cancel(second)['status'] == 'cancelled', 'a member that waits for the shared mesh has no run of its own'
    complete_mesh(runs_of(owner, 'mesh')[0]['id'])
    pipeline.advance(owner)
    assert runs_of(second, 'solve') == [] and len(runs_of(third, 'solve')) == 1
    assert pipeline.refresh(second)['status'] == 'cancelled'
    # Continuing takes the cancellation back.
    assert pipeline.continue_after_review(second)['status'] == 'queued'
    assert len(runs_of(second, 'solve')) == 1


def test_cancel_during_packaging_stops_the_package_and_keeps_a_finished_simulation():
    _, spec, _ = box_case()
    simulation = pipeline.create(spec)['id']
    complete_mesh(runs_of(simulation, 'mesh')[0]['id'])
    pipeline.advance(simulation)
    solve = runs_of(simulation, 'solve')[0]
    db.update(solve['id'], status='completed', stage='completed')
    package = package_job.enqueue(solve['id'])
    assert pipeline.refresh(simulation)['status'] == 'postprocessing'
    assert pipeline.cancel(simulation)['status'] == 'cancelled'
    assert db.run(package['id'])['status'] == 'cancelled'
    with TestClient(app) as client:  # building the package later brings the results back
        again = client.post(f"/api/runs/{solve['id']}/package").json()
    assert pipeline.refresh(simulation)['status'] == 'postprocessing'
    db.update(again['id'], status='completed', stage='completed')
    assert pipeline.refresh(simulation)['status'] == 'completed'
    assert pipeline.cancel(simulation)['status'] == 'completed'


def test_a_cancelled_simulation_shows_its_running_stage_until_it_has_stopped():
    _, spec, _ = box_case()
    simulation = pipeline.create(spec)['id']
    mesh = runs_of(simulation, 'mesh')[0]
    db.update(mesh['id'], status='running', stage='meshing')
    assert pipeline.cancel(simulation)['status'] == 'meshing' and db.run(mesh['id'])['cancel'] == 1
    db.update(mesh['id'], status='cancelled', stage='cancelled')
    assert pipeline.refresh(simulation)['status'] == 'cancelled'
    assert worker.schedule_retry({**db.run(mesh['id']), 'attempt': 1}, SimulationSpec.model_validate({**spec.model_dump(), 'solver': {
        **spec.solver.model_dump(), 'auto_retry': 1}}), RuntimeError('memory ceiling'), config.DATA) is None


# --- restart, retries and batches ---------------------------------------------------------------

def test_restart_continues_what_stopped_between_two_stages():
    _, spec, _ = box_case()
    simulation = pipeline.create(spec)['id']
    complete_mesh(runs_of(simulation, 'mesh')[0]['id'])  # the worker died before `advance`
    lost = pipeline.create(spec, queue_mesh=False)['id']  # the API died before queueing the mesh
    assert set(pipeline.resume_unfinished()) == {simulation, lost}
    assert len(runs_of(simulation, 'solve')) == 1 and len(runs_of(lost, 'mesh')) == 1
    pipeline.resume_unfinished()
    assert len(runs_of(simulation, 'solve')) == 1 and len(runs_of(lost, 'mesh')) == 1


def test_one_broken_simulation_does_not_stop_the_restart_of_others(monkeypatch):
    _, spec, _ = box_case()
    first, second = (pipeline.create(spec)['id'] for _ in range(2))
    advance = pipeline.advance
    monkeypatch.setattr(pipeline, 'advance', lambda i: (_ for _ in ()).throw(RuntimeError('broken')) if i == first else advance(i))
    assert pipeline.resume_unfinished() == [second]


def test_repeated_continue_queues_one_solve():
    _, spec, _ = box_case()
    simulation = pipeline.create(spec, plan={'auto_review': False})['id']
    complete_mesh(runs_of(simulation, 'mesh')[0]['id'])
    for _ in range(3):
        pipeline.continue_after_review(simulation)
    assert len(runs_of(simulation, 'solve')) == 1


def test_members_keep_finished_results_and_follow_the_retried_mesh():
    owner, (second, third) = owner_and_members(speed_sweep())
    first_mesh = runs_of(owner, 'mesh')[0]
    complete_mesh(first_mesh['id'])
    pipeline.advance(owner)
    finish_solve(second)
    assert pipeline.refresh(second)['status'] == 'completed'
    # The owner is meshed again with changed settings, as an automatic retry does.
    data = json.loads(json.dumps(first_mesh['spec'])); data['mesh']['surface_level'] += 1
    again = db.enqueue(data, 'mesh', simulation_id=owner, attempt=2)
    assert pipeline.refresh(second)['status'] == 'completed', 'a member that already solved stays finished'
    # A member that has no solve yet uses the new mesh together with its settings.
    with db.connection() as c:
        c.execute('DELETE FROM events WHERE run_id=?', (runs_of(third, 'solve')[0]['id'],))
        c.execute('DELETE FROM runs WHERE id=?', (runs_of(third, 'solve')[0]['id'],))
    complete_mesh(again['id'])
    pipeline.advance(owner)
    solve = runs_of(third, 'solve')[-1]
    assert solve['parent_id'] == again['id']
    assert solve['spec']['mesh']['surface_level'] == data['mesh']['surface_level']
    assert solve['spec']['flow']['speed'] == pipeline.get(third)['spec']['flow']['speed']


def test_manual_retry_keeps_the_reviewed_mesh_and_refuses_a_second_attempt():
    _, spec, _ = box_case()
    simulation = pipeline.create(spec)['id']
    mesh = runs_of(simulation, 'mesh')[0]
    complete_mesh(mesh['id'])
    pipeline.advance(simulation)
    solve = runs_of(simulation, 'solve')[0]
    db.update(solve['id'], status='failed', error='solve failed')
    pipeline.refresh(simulation)
    db.heartbeat()
    with TestClient(app) as client:
        new = client.post(f"/api/runs/{solve['id']}/retry").json()
        assert new['parent_id'] == mesh['id'] and new['retry_of'] == solve['id'] and new['attempt'] == 2
        assert client.post(f"/api/runs/{solve['id']}/retry").status_code == 422
    assert pipeline.get(simulation)['status'] == 'queued', 'the dashboard follows the retry'


def test_viewing_a_simulation_does_not_change_its_updated_time():
    _, spec, _ = box_case()
    simulation = pipeline.create(spec)['id']
    before = pipeline.get(simulation)['updated']
    time.sleep(0.02)
    assert pipeline.refresh(simulation)['updated'] == before
    db.update(runs_of(simulation, 'mesh')[0]['id'], status='running', stage='meshing')
    assert pipeline.refresh(simulation)['updated'] > before


def test_out_of_memory_is_not_read_as_divergence(tmp_path):
    _, spec, _ = box_case()
    reason, changes, new, kind = retry.plan('solve', spec.model_dump(), 'solve failed with exit code 137', {}, tmp_path)
    assert 'memory' in reason and kind == 'mesh' and new['mesh']['max_cells'] < spec.mesh.max_cells
    (tmp_path/'logs').mkdir()
    (tmp_path/'logs/solve.log').write_text('mpirun noticed that process rank 3 exited on signal 9 (Killed).')
    assert 'memory' in retry.plan('solve', spec.model_dump(), 'solve failed with exit code 1', {}, tmp_path)[0]


def test_lost_surface_retry_respects_the_level_limits(tmp_path):
    _, spec, _ = box_case()
    lost = {'mesh_summary': {'findings': [{'code': 'mesh_boundaries', 'status': 'fail'}]}}
    data = spec.model_dump(); data['mesh'].update(surface_level=6, feature_level=7, body_level=0)
    assert retry.plan('mesh', data, 'boundary', lost, tmp_path) is None, 'nothing left to refine'
    data['mesh'].update(surface_level=5)
    _, changes, new, _ = retry.plan('mesh', data, 'boundary', lost, tmp_path)
    assert [c['path'] for c in changes] == ['mesh.surface_level']
    SimulationSpec.model_validate(new)


# --- stopping, time limits and memory -----------------------------------------------------------

def test_time_limit_stops_an_iterating_solve_and_keeps_its_results(tmp_path):
    job = running_solve(); stop_hook(tmp_path)
    watcher = Watcher()
    LocalExecutor().run(job['id'], FAKE, tmp_path, 'solve', 0.5, monitor=watcher)
    assert json.loads((tmp_path/'results/user_stop.json').read_text())['reason'] == 'time_limit'
    assert watcher.stopped == 'time_limit' and worker.stop_reason(job['id'], tmp_path) == 'time_limit'
    assert 'Abort: stop file found' in (tmp_path/'logs/solve.log').read_text()


def test_time_limit_still_fails_a_stage_that_has_no_partial_result(tmp_path):
    job = running_solve(); stop_hook(tmp_path)
    with pytest.raises(RuntimeError, match='time limit'):
        LocalExecutor().run(job['id'], FAKE, tmp_path, 'meshing', 0.5)


def test_stop_request_waits_until_the_solver_iterates(tmp_path):
    job = running_solve(); stop_hook(tmp_path)
    db.update(job['id'], finish=1)
    # OpenFOAM deletes an existing stop file when it creates its function objects.
    script = tmp_path/'slow_start.py'
    script.write_text('import pathlib, runpy, sys, time\ntime.sleep(2.5)\nstop = pathlib.Path("gustsim.stop")\n'
                      'print("early" if stop.exists() else "clean", flush=True)\nstop.unlink(missing_ok=True)\n'
                      f'sys.argv = ["fake", "4000", "0.002"]\nrunpy.run_path({str(FIXTURES/"fake_solver.py")!r}, run_name="__main__")\n')
    LocalExecutor().run(job['id'], [sys.executable, str(script)], tmp_path, 'solve', 60)
    log = (tmp_path/'logs/solve.log').read_text()
    assert 'clean' in log and 'Abort: stop file found' in log


def test_automatic_time_limit_follows_the_estimate(monkeypatch):
    from gustsim import estimate
    _, spec, _ = box_case()
    with monkeypatch.context() as patch:
        patch.setattr(estimate, 'estimate', lambda s: {'current': {'runtime_min': {'mesh': 60, 'solve': 240}}})
        assert worker.time_limit_minutes(spec) == 900
        patch.setattr(estimate, 'estimate', lambda s: {'current': {'runtime_min': {'mesh': 1, 'solve': 2}}})
        assert worker.time_limit_minutes(spec) == 120
        spec.solver.timeout_minutes = 45
        assert worker.time_limit_minutes(spec) == 45, 'a chosen limit is used as given'
    assert set(estimate.estimate(spec)['current']['runtime_min']) >= {'mesh', 'solve'}


def test_memory_ceiling_fits_the_machine(tmp_path):
    assert config.memory_ceiling(20, None, 4) == 20
    assert config.memory_ceiling(20, 15.2, 4) == pytest.approx(10.2)
    assert config.memory_ceiling(20, 64, 4) == 20
    meminfo = tmp_path/'meminfo'; meminfo.write_text('MemTotal:       16777216 kB\nMemFree: 1 kB\n')
    assert config.available_gb(meminfo, tmp_path/'none') == pytest.approx(16)
    assert config.available_gb(tmp_path/'none', tmp_path/'none') is None


# --- drafts, events and documents ---------------------------------------------------------------

def test_one_damaged_draft_does_not_hide_the_others():
    good = projects.save(db.uid(), {'name': 'Good', 'workspace': {'a': 1}})
    bad = config.DATA/'projects'/(db.uid() + '.json'); bad.write_text('{"id": "tru')
    listed = {d['id']: d for d in projects.listing()}
    assert listed[good['id']]['name'] == 'Good' and listed[bad.stem]['unreadable']
    with TestClient(app) as client:
        assert client.get(f'/api/projects/{bad.stem}').status_code == 422
    assert bad.read_text() == '{"id": "tru', 'the damaged file is kept'


def test_event_stream_sends_every_event_of_a_long_log(monkeypatch):
    job = running_solve()
    monkeypatch.setattr(db, 'EVENT_BATCH', 5)
    for i in range(23):
        db.event(job['id'], {'message': f'line {i}'})
    db.update(job['id'], status='completed', stage='completed')
    with TestClient(app) as client:
        text = client.get(f"/api/runs/{job['id']}/events").text
    assert all(f'"line {i}"' in text for i in range(23)) and text.rstrip().endswith('data: {}')


def test_rebuilt_package_queues_a_new_report(monkeypatch):
    run = running_solve(); db.update(run['id'], status='completed', stage='completed')
    monkeypatch.setattr(package_job, 'build', lambda *a, **k: {'layers': [], 'missing': []})
    first = package_job.enqueue(run['id'])
    package_job.package_job(first, None, None)
    db.update(report_job.enqueue(run['id'])['id'], status='completed', stage='completed')
    package_job.package_job(first, None, None)
    assert len(db.runs(kinds=('report',), parent_id=run['id'])) == 1, 'recovery repeats nothing'
    second = db.enqueue({'run_id': run['id']}, 'package', parent_id=run['id'], attempt=2)
    package_job.package_job(second, None, None)
    assert sorted(r['attempt'] for r in db.runs(kinds=('report',), parent_id=run['id'])) == [1, 2]
