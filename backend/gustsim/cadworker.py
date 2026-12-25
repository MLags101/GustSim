"""CAD lane: geometry import and heavy preparation as durable jobs.

OCP (STEP/IGES) lives in the API image, not the OpenFOAM worker, so this lane runs from the
API image as its own Compose service. Uploads are kept until the import succeeds, so a retry
can reuse them.

Every job runs in a process of its own: Open CASCADE cannot be interrupted from Python, so this
is what makes Cancel work, keeps the lane's heartbeat going, and turns a crash or an
out-of-memory kill in a CAD library into a failed job instead of a dead lane.
"""
import multiprocessing
import shutil
import time
from . import config, db, geometry
from .models import Prepare
from .worker import Cancelled, worker_lock

UPLOADS = 'uploads'


def upload_dir(job_id):
    return config.DATA / UPLOADS / job_id


def reporter(identifier, stage):
    """Progress callback that records the current step on the job (at most twice a second)."""
    last = [0.0]
    def report(message, fraction=None):
        if time.monotonic() - last[0] < 0.5:
            return
        last[0] = time.monotonic()
        db.merge_result(identifier, {'progress': {'label': message, 'fraction': fraction}})
        db.event(identifier, {'stage': stage, 'message': message, 'fraction': fraction})
    return report


def import_job(job):
    identifier = job['id']
    spec = job['spec']
    folder = upload_dir(spec.get('upload_job') or identifier)
    source = folder / spec['stored_name']
    if not source.is_file():
        raise RuntimeError('The uploaded file is no longer available; upload it again')
    db.update(identifier, stage='importing')
    db.event(identifier, {'stage': 'importing', 'message': f"Importing {spec['filename']}"})
    meta = geometry.import_file(spec['filename'], source, spec.get('units', 'auto'), spec.get('deflection', 'auto'),
                                progress=reporter(identifier, 'importing'))
    db.update(identifier, status='completed', stage='completed',
              result={'geometry_id': meta['id'], 'triangles': meta['triangles'], 'patches': len(meta['patches']),
                      'warnings': (meta.get('import_report') or {}).get('warnings', [])})
    shutil.rmtree(folder, ignore_errors=True)


def prepare_job(job):
    identifier = job['id']
    request = Prepare.model_validate(job['spec']['request'])
    stage = 'wrapping' if request.wrap else 'preparing'
    db.update(identifier, stage=stage)
    db.event(identifier, {'stage': stage, 'message': 'Preparing a new geometry revision'})
    meta = geometry.prepare(job['spec']['geometry_id'], request, progress=reporter(identifier, stage))
    db.update(identifier, status='completed', stage='completed',
              result={'geometry_id': meta['id'], 'parent_id': job['spec']['geometry_id']})


HANDLERS = {'import': import_job, 'prepare': prepare_job}


def run_job(identifier, data):
    """The child process: one job, its result and its error recorded in the database."""
    config.DATA = data
    job = db.run(identifier)
    try:
        HANDLERS[job['kind']](job)
    except MemoryError:
        db.update(identifier, status='failed', error='This model needs more memory than the CAD service has; export it with a coarser tessellation')
    except Exception as e:
        db.update(identifier, status='failed', error=str(e) or type(e).__name__)


def process(job):
    identifier = job['id']
    # Forking keeps start-up instant in the Linux image; Windows development spawns.
    methods = multiprocessing.get_all_start_methods()
    child = multiprocessing.get_context('fork' if 'fork' in methods else 'spawn').Process(
        target=run_job, args=(identifier, config.DATA), name='gustsim-cad-job')
    try:
        if db.run(identifier)['cancel']:
            raise Cancelled()
        child.start()
        beat = 0.0
        while child.is_alive():
            child.join(0.25)
            if time.monotonic() - beat > 2:
                beat = time.monotonic()
                db.heartbeat(identifier, lane='cad')
            if child.is_alive() and db.run(identifier)['cancel']:
                raise Cancelled()
        if db.run(identifier)['status'] not in db.TERMINAL:
            reason = 'it ran out of memory' if child.exitcode in (-9, 137) else f'exit code {child.exitcode}'
            db.update(identifier, status='failed', error=f'The CAD process stopped unexpectedly ({reason}). The file is kept; try again or simplify it.')
    except Cancelled:
        db.update(identifier, status='cancelled', stage='cancelled', error='Cancelled by user')
    except Exception as e:
        db.update(identifier, status='failed', error=str(e))
    finally:
        if child.pid and child.is_alive():
            child.terminate()
            child.join(5)
            if child.is_alive():
                child.kill()
        record = db.run(identifier)
        if record['status'] == 'failed':
            db.event(identifier, {'message': record['error'], 'level': 'error'})
        db.event(identifier, {'stage': record['status'], 'message': 'Job ' + record['status']})


def main(poll=1.0, once=False):
    from . import worker
    worker.CURRENT_LANE = 'cad'
    db.require_schema()
    with worker_lock('cad'):
        db.recover(lanes=('cad',), statuses=('running',))
        print('GustSim CAD worker ready.', flush=True)
        while True:
            db.heartbeat(lane='cad')
            job = db.claim(('cad',))
            if job:
                process(job)
            elif once:
                return
            else:
                time.sleep(poll)


if __name__ == '__main__':
    main()
