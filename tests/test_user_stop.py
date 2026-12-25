"""Stop and use current results, and keeping design-advice iterations out of the solve's loads."""
import json
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from gustsim import adjoint, db, geometry, monitor, progress, quality, validation
from gustsim.api import app
from gustsim.models import Primitive
from gustsim.worker import Finished, LocalExecutor

FIXTURES = Path(__file__).with_name('fixtures')
FAKE = [sys.executable, str(FIXTURES / 'fake_solver.py'), '100000', '0.002']


def running_solve():
    g = geometry.add_primitive(Primitive(shape='sphere', name='sphere'))
    job = db.enqueue(validation.defaults(g['id']).model_dump(), 'solve')
    db.update(job['id'], status='running', stage='solve')
    return job


def stop_hook(case):
    (case / 'system').mkdir(parents=True, exist_ok=True)
    (case / 'system/controlDict').write_text('functions { gustsimStop { type abort; file "gustsim.stop"; action writeNow; } }\n')


class Watcher:
    stopped = False

    def __call__(self, elapsed=None):
        return None

    def user_stop(self, reason='user'):
        self.stopped = reason


def test_finish_request_writes_the_stop_file_and_records_the_user_stop(tmp_path):
    job = running_solve()
    stop_hook(tmp_path)
    db.update(job['id'], finish=1)
    watcher = Watcher()
    LocalExecutor().run(job['id'], FAKE, tmp_path, 'solve', 60, monitor=watcher)
    assert (tmp_path / 'gustsim.stop').exists()
    assert 'Abort: stop file found' in (tmp_path / 'logs/solve.log').read_text()
    assert json.loads((tmp_path / 'results/user_stop.json').read_text())['stage'] == 'solve'
    assert watcher.stopped == 'user'


def test_a_case_without_the_stop_hook_runs_to_its_end(tmp_path):
    job = running_solve()
    db.update(job['id'], finish=1)
    LocalExecutor().run(job['id'], [sys.executable, str(FIXTURES / 'fake_solver.py'), '1500', '0.002'], tmp_path, 'solve', 60)
    assert not (tmp_path / 'gustsim.stop').exists() and not (tmp_path / 'results/user_stop.json').exists()
    assert 'Time = 1500' in (tmp_path / 'logs/solve.log').read_text()


def test_finish_ends_the_adjoint_instead_of_keeping_a_partial_sensitivity(tmp_path):
    job = running_solve()
    stop_hook(tmp_path)
    db.update(job['id'], finish=1)
    with pytest.raises(Finished):
        LocalExecutor().run(job['id'], FAKE, tmp_path, 'adjoint', 60)
    assert not (tmp_path / 'gustsim.stop').exists()


def test_finish_endpoints_accept_only_a_running_solve():
    job = running_solve()
    with TestClient(app) as client:
        assert client.post(f"/api/runs/{job['id']}/finish").json()['finish'] == 1
        db.update(job['id'], status='completed', stage='completed')
        assert client.post(f"/api/runs/{job['id']}/finish").status_code >= 400


def table(case, start, rows):
    folder = case / f'postProcessing/loads/{start}'
    folder.mkdir(parents=True, exist_ok=True)
    (folder / 'force.dat').write_text('# Time total\n' + ''.join(f'{i} (10 0 1) (8 0 0) (2 0 0)\n' for i in rows))
    (folder / 'moment.dat').write_text('# Time total\n' + ''.join(f'{i} (0 0 0) (0 0 0) (0 0 0)\n' for i in rows))


def test_adjoint_tables_stay_out_of_the_solve_history(tmp_path):
    g = geometry.add_primitive(Primitive(shape='sphere', name='sphere'))
    spec = validation.defaults(g['id'])
    table(tmp_path, 0, range(1, 423))
    baseline = adjoint.solver_tables(tmp_path)
    (tmp_path / 'results').mkdir()
    (tmp_path / 'results/solve_tables.json').write_text(json.dumps({'primal_time': '422', 'tables': baseline}))
    table(tmp_path, 422, range(423, 526))  # the adjoint's primal iterations
    # While the adjoint runs, the live charts show the solve only.
    forces, _ = monitor.history(tmp_path, spec)
    assert max(r['iteration'] for r in forces) == 422
    # Afterwards the adjoint's tables are kept, but outside postProcessing.
    moved = adjoint.park_tables(tmp_path, baseline)
    assert sorted(moved) == ['postProcessing/loads/422/force.dat', 'postProcessing/loads/422/moment.dat']
    assert (tmp_path / 'postProcessing_adjoint/loads/422/force.dat').is_file()
    assert not (tmp_path / 'postProcessing/loads/422').exists()
    assert max(r['iteration'] for r in quality.force_history(tmp_path)) == 422


def test_progress_names_design_advice_and_a_requested_stop(tmp_path):
    (tmp_path / 'logs').mkdir()
    (tmp_path / 'results').mkdir()
    (tmp_path / 'results/solve_tables.json').write_text(json.dumps({'primal_time': '422', 'tables': []}))
    (tmp_path / 'logs/adjoint.log').write_text('Time = 423\nTime = 522\n')
    run = {'status': 'running', 'stage': 'adjoint', 'kind': 'solve', 'spec': {'solver': {'iterations': 2000}, 'design': {'iterations': 400}}}
    described = progress.describe(run, tmp_path)
    assert described['label'] == 'Solve finished at iteration 422. Design advice (adjoint, experimental): iteration 100 of 400'
    assert 88 < described['percent'] < 92
    (tmp_path / 'logs/solve.log').write_text('Time = 300\n')
    run = {'status': 'running', 'stage': 'solve', 'kind': 'solve', 'finish': 1, 'spec': {'solver': {'iterations': 1000}}}
    assert progress.describe(run, tmp_path)['label'].startswith('Stopping at your request at iteration 300')
