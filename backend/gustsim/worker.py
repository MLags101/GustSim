"""Lane worker processes with durable attempts, cancellation and resource limits.

Each lane (compute: OpenFOAM, post: ParaView extraction and reports) runs in its own process
with its own lock and heartbeat, so a view extraction never waits behind a solve.
"""
import contextlib
import json
import os
from pathlib import Path
import queue
import shutil
import signal
import sqlite3
import subprocess
import sys
import threading
import time
import psutil
from . import config, db, foam, quality, workflow
from .models import SimulationSpec

class Cancelled(Exception):pass

class Finished(Exception):
    """The user asked to stop iterating and keep the current solution (runs.finish)."""

# Iterating stages a user stop applies to. The solvers stop through the case's abort function
# object (gustsim.stop), writing their current iteration; the adjoint is ended instead, because a
# part-converged adjoint would leave a misleading sensitivity map.
STOPPABLE=('solve_startup','solve','transient','sliding','free_surface','adjoint')

# After a stop only finishing work remains (reconstruct, analyse, extract). It gets its own allowance,
# so a solve that used its whole time limit can still deliver its results.
FINISHING_SECONDS=6*3600
STOP_REASONS={'user':'at your request','time_limit':'at the time limit'}

def stop_reason(identifier,root):
    """'user' or 'time_limit' when this attempt was asked to stop iterating, else None."""
    path=Path(root)/'results'/'user_stop.json'
    if path.is_file():
        try:return json.loads(path.read_text(encoding='utf-8')).get('reason','user')
        except (OSError,ValueError):return 'user'
    try:return 'user' if db.run(identifier).get('finish') else None
    except KeyError:return None

def has_stop_hook(cwd):
    control=Path(cwd)/'system'/'controlDict'
    return control.is_file() and 'gustsimStop' in control.read_text(errors='replace')

def early_stop(identifier,cwd,stage,monitor=None,reason='user'):
    """Ask the running solver to write its current iteration and exit normally. False when the
    case has no stop hook. Call it only once the solver is iterating: OpenFOAM's abort function
    object deletes a stop file that already exists when it is constructed."""
    if not has_stop_hook(cwd):
        if reason=='user':db.event(identifier,{'stage':stage,'level':'warning','message':'This case has no stop hook (a spec v1 case); the stage runs to its end'})
        return False
    (cwd/'results').mkdir(exist_ok=True)
    (cwd/'results'/'user_stop.json').write_text(json.dumps({'stage':stage,'requested':time.time(),'reason':reason}),encoding='utf-8')
    (cwd/'gustsim.stop').write_text(f'stop requested: {reason}\n',encoding='utf-8')
    if monitor is not None and hasattr(monitor,'user_stop'):monitor.user_stop(reason)
    db.event(identifier,{'stage':stage,**({'level':'warning'} if reason!='user' else {}),
                         'message':f'Stopping {STOP_REASONS[reason]}: the solver writes its current iteration, then the results are packaged'})
    return True

def time_limit_minutes(spec):
    """The attempt's time limit. The default value means automatic: at least two hours, and three
    times the estimated mesh and solve time for bigger cases. Any other value is used as given."""
    from .models import Solver
    configured=spec.solver.timeout_minutes
    if spec.schema_version<2 or configured!=Solver.model_fields['timeout_minutes'].default:return configured
    try:
        from .estimate import estimate
        expected=estimate(spec)['current']['runtime_min']
        return int(min(max(configured,3*(expected['mesh']+expected['solve'])),10080))
    except Exception:
        return configured

# Result fields recorded when an attempt is queued that later result writes must keep.
CARRIED_RESULT=('changes',)

# Lane of this process; heartbeats from executor and keepalive threads report against it.
CURRENT_LANE='compute'

# Every program a job may start. Arguments are typed values or paths inside GUSTSIM_DATA;
# nothing is executed through a shell.
ALLOWED_PROGRAMS={'blockMesh','surfaceFeatureExtract','snappyHexMesh','checkMesh','decomposePar','reconstructPar',
    'reconstructParMesh','renumberMesh','potentialFoam','simpleFoam','pimpleFoam','interFoam','adjointOptimisationFoam',
    'rhoSimpleFoam','rhoCentralFoam',
    'topoSet','setFields','mapFields','createBaffles','mergeOrSplitBaffles','pvbatch','ffmpeg','mpirun'}

def program_allowed(command):
    if not command:return False
    first=command[0]
    # The worker's own interpreter runs GustSim helper modules.
    if first==sys.executable:return True
    name=Path(first).name
    if name not in ALLOWED_PROGRAMS:return False
    if name=='mpirun':
        rest=list(command[1:])
        while rest and rest[0].startswith('-'):
            rest=rest[2:] if rest[0] in ('-np','-n') else rest[1:]
        return bool(rest) and Path(rest[0]).name in ALLOWED_PROGRAMS-{'mpirun'}
    return True

def lock_name(lane):
    # The compute lane keeps the historical name so an old single worker cannot run beside it.
    return 'worker.lock' if lane=='compute' else f'worker-{lane}.lock'

@contextlib.contextmanager
def worker_lock(lane='compute'):
    config.initialize()
    with (config.DATA/lock_name(lane)).open('a+b') as handle:
        handle.seek(0);handle.write(b'0');handle.flush();handle.seek(0)
        try:
            if os.name=='nt':
                import msvcrt
                msvcrt.locking(handle.fileno(),msvcrt.LK_NBLCK,1)
            else:
                import fcntl
                fcntl.flock(handle,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except OSError as e:raise RuntimeError(f'Another GustSim {lane} worker already owns this data directory') from e
        try:yield
        finally:
            if os.name=='nt':
                handle.seek(0);msvcrt.locking(handle.fileno(),msvcrt.LK_UNLCK,1)
            else:fcntl.flock(handle,fcntl.LOCK_UN)

class LocalExecutor:
    def __init__(self,memory_gb=None):
        self.memory_gb=memory_gb
        self.peak_rss=0
    def run(self,identifier,command,cwd,stage,timeout,monitor=None):
        """Run one program to completion. `monitor(elapsed)` is polled with the heartbeat;
        returning 'stop' creates <case>/gustsim.stop, which the case's abort function object
        turns into a clean write-and-exit, so the process is never killed mid-write."""
        if not program_allowed(command):raise RuntimeError(f'Program not permitted for worker jobs: {command[0] if command else ""}')
        if db.run(identifier)['cancel']:raise Cancelled()
        db.update(identifier,stage=stage)
        db.event(identifier,{'stage':stage,'message':' '.join(command)})
        (cwd/'logs').mkdir(exist_ok=True)
        env={**os.environ,'OMP_NUM_THREADS':'1','OPENBLAS_NUM_THREADS':'1'}
        process=subprocess.Popen(command,cwd=cwd,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,
            text=True,encoding='utf-8',errors='replace',env=env,start_new_session=os.name!='nt')
        lines=queue.Queue()
        def reader():
            for line in process.stdout:lines.put(line)
        thread=threading.Thread(target=reader,daemon=True);thread.start()
        start=time.monotonic();last_heartbeat=0;buffer=[];last_flush=0;stop_requested=False
        iterating=False;stop_unavailable=False;deadline=timeout
        ceiling=self.memory_gb or config.MEMORY_GB
        try:
            with (cwd/'logs'/f'{stage}.log').open('w',encoding='utf-8') as log:
                while process.poll() is None or thread.is_alive() or not lines.empty():
                    now=time.monotonic()
                    try:
                        line=lines.get(timeout=0.1);log.write(line);log.flush();buffer.append(line.rstrip())
                        # The first time step proves that the function objects exist.
                        iterating=iterating or line.startswith('Time = ')
                    except queue.Empty:pass
                    if now-last_flush>1 and buffer:
                        db.event(identifier,{'stage':stage,'message':'\n'.join(buffer[-60:])});buffer=[];last_flush=now
                    if now-last_heartbeat>2:
                        db.heartbeat(identifier,lane=CURRENT_LANE);last_heartbeat=now
                        record=db.run(identifier)
                        if record['cancel']:raise Cancelled()
                        if record.get('finish') and stage in STOPPABLE and not stop_requested and not stop_unavailable and process.poll() is None:
                            if stage=='adjoint':raise Finished()
                            if iterating:
                                stop_requested=early_stop(identifier,cwd,stage,monitor)
                                stop_unavailable=not stop_requested
                                if stop_requested:deadline=now-start+FINISHING_SECONDS
                        if now-start>deadline:
                            # A solve keeps what it has computed: stop it cleanly and package the results.
                            if iterating and stage in STOPPABLE and stage!='adjoint' and not stop_requested and not stop_unavailable and early_stop(identifier,cwd,stage,monitor,'time_limit'):
                                stop_requested=True;deadline=now-start+FINISHING_SECONDS
                            else:raise RuntimeError(f'{stage} exceeded the configured time limit')
                        try:
                            parent=psutil.Process(process.pid)
                            rss=sum(p.memory_info().rss for p in [parent,*parent.children(recursive=True)] if p.is_running())
                            self.peak_rss=max(self.peak_rss,rss)
                            if rss>ceiling*1024**3:raise RuntimeError(f'{stage} exceeded the {ceiling:g} GB process-tree memory ceiling')
                        except psutil.NoSuchProcess:pass
                        # Keep watching after a stop request: the loads and the plausibility guard still count.
                        if monitor and process.poll() is None:
                            if monitor(now-start)=='stop' and not stop_requested:
                                (cwd/'gustsim.stop').write_text('stop requested by GustSim convergence monitor\n',encoding='utf-8')
                                stop_requested=True
                                db.event(identifier,{'stage':stage,'message':'Convergence criterion met; asking the solver to write and stop'})
                if buffer:db.event(identifier,{'stage':stage,'message':'\n'.join(buffer[-60:])})
            if process.wait()!=0:raise RuntimeError(f'{stage} failed with exit code {process.returncode}; inspect logs/{stage}.log')
        finally:
            if process.poll() is None:
                if os.name!='nt':
                    with contextlib.suppress(ProcessLookupError):os.killpg(process.pid,signal.SIGTERM)
                else:
                    with contextlib.suppress(psutil.NoSuchProcess):
                        for child in psutil.Process(process.pid).children(recursive=True):child.kill()
                    process.terminate()
                try:process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    if os.name!='nt':
                        with contextlib.suppress(ProcessLookupError):os.killpg(process.pid,signal.SIGKILL)
                    else:process.kill()
                    process.wait()
            if process.stdout:process.stdout.close()

@contextlib.contextmanager
def keepalive(identifier, interval=3):
    """Keep the worker heartbeat fresh during long pure-Python phases.

    `LocalExecutor.run` beats while a subprocess is running, but case compilation, mesh
    preview, quality analysis and copying a polyMesh do not go through it. On a large
    assembly those take minutes, during which the worker is declared offline after 15 s
    and the API starts refusing new jobs with a 503 while it is in fact busy.
    """
    stop = threading.Event()
    def beat():
        while not stop.wait(interval):
            with contextlib.suppress(Exception):
                db.heartbeat(identifier,lane=CURRENT_LANE)
    thread = threading.Thread(target=beat, daemon=True)
    thread.start()
    try:
        yield
    finally:
        stop.set()
        thread.join(timeout=interval)


def runtime_check(required=('blockMesh','surfaceFeatureExtract','snappyHexMesh','checkMesh','simpleFoam','decomposePar','reconstructPar','pvbatch')):
    missing=[name for name in required if not shutil.which(name)]
    if missing:raise RuntimeError('CFD runtime unavailable: '+', '.join(missing)+'. Run the Linux worker container.')
    if required==('pvbatch',):return
    if os.environ.get('WM_PROJECT_VERSION','').lstrip('v')!=config.FOAM_VERSION:
        raise RuntimeError('Worker requires the OpenCFD v2606 environment; source its etc/bashrc')

def extract_view(job,executor,root):
    runtime_check(('pvbatch',))
    identifier=job['id']
    parent=config.DATA/'runs'/job['spec']['run_id']
    target=parent/'views'/job['spec']['view_id'];target.mkdir(parents=True,exist_ok=True)
    request=target/'request.json';request.write_text(json.dumps(job['spec']['view']))
    executor.run(identifier,['pvbatch','--force-offscreen-rendering',str(Path(__file__).with_name('postprocess.py')),str(parent),str(target),str(request)],root,'extracting',600)
    db.update(identifier,status='completed',stage='completed',result={'view_id':job['spec']['view_id'],'run_id':job['spec']['run_id']})

def process_job(job,executor=None):
    executor=executor or LocalExecutor();identifier=job['id']
    root=config.DATA/'runs'/identifier;root.mkdir(parents=True,exist_ok=True)
    spec=None
    try:
        handler=JOB_HANDLERS.get(job['kind'])
        if handler is not None:
            handler(job,executor,root)
            return
        if job['kind'] not in ('case','mesh','solve'):raise RuntimeError(f"Unknown job kind {job['kind']}")
        spec=SimulationSpec.model_validate(job['spec'])
        # A retry attempt is queued with result.changes (the settings it altered). Every later
        # result write replaces the whole result, so carry those fields forward.
        carry={k:v for k,v in (job.get('result') or {}).items() if k in CARRIED_RESULT}
        def save(**fields):
            if 'result' in fields:fields['result']={**carry,**fields['result']}
            db.update(identifier,**fields)
        db.update(identifier,stage='preparing')
        with keepalive(identifier): foam.compile_case(spec,root)
        if job['kind']=='case':
            save(status='completed',stage='completed',result={'case_available':True,'fields_available':False})
            return
        runtime_check()
        # One budget for the attempt. Passing the same limit to every stage let a
        # "120 minute" run occupy many hours.
        with keepalive(identifier): limit=time_limit_minutes(spec)
        budget=limit*60
        started=time.monotonic()
        def timeout():
            if stop_reason(identifier,root):return FINISHING_SECONDS
            left=budget-(time.monotonic()-started)
            if left<=0: raise RuntimeError(f'Attempt exceeded the configured time limit of {limit} minutes')
            return left
        reused=checked=False
        if job.get('parent_id') and job['kind']=='solve':
            parent=db.run(job['parent_id'])
            if parent['kind']=='mesh' and parent['status']=='completed':
                workflow.require_mesh(parent,spec)
                source=config.DATA/'runs'/parent['id']
                with keepalive(identifier): shutil.copytree(source/'constant/polyMesh',root/'constant/polyMesh')
                reused=True
                checked=carry_mesh_evidence(source,root)
                db.event(identifier,{'stage':'mesh_reuse','message':'Using the reviewed mesh from '+parent['id']+(' and its checks' if checked else '')})
        v2=spec.schema_version>=2
        mesh_started=time.monotonic()
        mesh_method='reused' if reused else build_mesh(identifier,executor,root,spec,timeout)
        commands=[(['checkMesh','-meshQuality'],'check'),(['checkMesh','-allTopology','-allGeometry'],'mesh_diagnostics')]
        for command,stage in [] if checked else commands:
            try: executor.run(identifier,command,root,stage,timeout())
            except RuntimeError:
                # Extended diagnostics are advisory, but only tolerate the failure when the
                # log actually shows diagnostic findings. Reading it must never raise from
                # inside the handler and mask the original error.
                tolerated=False
                if stage=='mesh_diagnostics':
                    log=root/'logs/mesh_diagnostics.log'
                    try: tolerated='Failed ' in log.read_text(errors='replace')
                    except OSError: tolerated=False
                if not tolerated: raise
                db.event(identifier,{'stage':stage,'message':'Extended diagnostics require review; explicit quality gate is evaluated separately'})
        mesh_log=(root/'logs/check.log').read_text(errors='replace')
        # Verify the mesh retained the same patch contract as the source geometry.
        import re
        boundary=(root/'constant/polyMesh/boundary').read_text(errors='replace')
        actual=set(re.findall(r'^\s*([A-Za-z][A-Za-z0-9_]*)\s*\n\s*\{',boundary,re.M))-{'FoamFile'}
        expected={b.patch for b in spec.boundaries}
        empty=re.findall(r'([A-Za-z][A-Za-z0-9_]*)\s*\{[^}]*\bnFaces\s+0\s*;',boundary,re.S)
        inspection,inspection_error={},None
        if spec.schema_version>=2:
            # What the mesh did with the model: leaks through openings, covered parts and lost ones.
            from . import leak
            known=root/'mesh-inspection.json'
            try:
                if checked and known.is_file():inspection=json.loads(known.read_text(encoding='utf-8'))
                else:
                    with keepalive(identifier): inspection=leak.run(root)
                    known.write_text(json.dumps(inspection),encoding='utf-8')
            except Exception as e:
                inspection_error=str(e)
                db.event(identifier,{'stage':'check','level':'warning','message':'The mesh could not be compared with the model: '+inspection_error})
        surfaces=inspection.get('surfaces') or {}
        gone=(expected-actual)|set(empty)
        # A part inside other parts has no faces in a correct mesh; one that vanished although the flow surrounds it was too thin for the cells.
        covered=[n for n in gone if surfaces.get(n,{'fluid':1})['fluid']<=leak.COVERED_FRACTION] if surfaces else []
        boundary_ok=not actual-expected and not gone-set(covered)
        from .mesh_preview import create as mesh_preview
        preview_ok=False
        try:
            if not (checked and (root/'mesh-preview.vtp').is_file()):
                meta=json.loads((root/'geometry.json').read_text())
                with keepalive(identifier):
                    mesh_preview(root,[(a+b)/2 for a,b in zip(*meta['bounds'])])
            preview_ok=True
        except Exception as e:
            db.event(identifier,{'stage':'mesh_preview','message':str(e),'level':'warning'})
        cell_match=re.search(r'\bcells:\s+(\d+)',mesh_log)
        # Every rotating and porous zone must exist with cells, or the physics silently vanishes.
        from .foam_elements import zone_list
        zones=zone_list(spec)
        rotation_ok=True
        empty_zones=[]
        if (root/'system'/'topoSetDict').is_file():
            executor.run(identifier,['topoSet'],root,'rotation',timeout())
        if zones:
            zone_text=(root/'constant/polyMesh/cellZones').read_text(errors='replace')
            empty_zones=[z for z in zones if not re.search(r'\b'+re.escape(z)+r'\s*\{[^}]*cellLabels\s+(?:List<label>\s+)?[1-9]\d*\s*\(',zone_text,re.S)]
            rotation_ok=not empty_zones
        summary=workflow.mesh_evidence(root,spec,boundary_ok,preview_ok,rotation_ok)
        if empty_zones:summary['empty_zones']=empty_zones
        summary['method']=mesh_method
        from .cadimport import leaves
        part_names={n:p['name'] for p in leaves(json.loads((root/'geometry.json').read_text()).get('parts')) for n in p['patches']}
        def listed(names):
            found=sorted({part_names.get(n,n) for n in names})
            return ', '.join(found[:8])+(f' and {len(found)-8} more' if len(found)>8 else '')
        if covered:
            summary['covered_surfaces']=sorted(covered)
            for finding in summary['findings']:
                if finding['code']=='mesh_boundaries' and boundary_ok:
                    finding.update(status='review',detail=f"{len(covered)} surface(s) are not in the mesh because the flow does not reach them (inside other parts, or in gaps narrower than the cells): "
                                   +listed(covered)+'. They carry no load. Leave these parts out for a simpler model.')
        lost={n:s['lost'] for n,s in surfaces.items() if s['lost']>=leak.LOST_FRACTION and n not in covered}
        if lost:
            summary['lost_surfaces']=lost
            worst=max(lost,key=lost.get)
            summary['findings'].append({'code':'mesh_lost_surfaces','status':'review','detail':
                f"Parts of the model are thinner than the {inspection['cell_m']*1000:.3g} mm surface cells and are partly missing from the mesh: {listed(lost)} "
                f"(up to {lost[worst]*100:.0f} % of {part_names.get(worst,worst)}). Their loads are not reliable. Choose a finer accuracy tier or refine the surface."})
        if not boundary_ok:
            missing=sorted(expected-actual-set(covered));empty=[n for n in empty if n not in covered]
            summary['boundary_details']={'missing':missing,'empty':empty,'unexpected':sorted(actual-expected)}
            for finding in summary['findings']:
                if finding['code']=='mesh_boundaries':
                    finding['detail']=f'{len(missing)} surfaces disappeared and {len(empty)} have no faces. Increase local body refinement; thin geometry may be smaller than the cells. For tiny CAD face patches, prepare one surface per component and reassign conditions.'
        leaked=inspection.get('leak')
        if inspection_error and not leak.closed(json.loads((root/'geometry.json').read_text())):
            leaked={'status':'review','detail':'The leak check could not run; look for cells inside the body in the mesh preview. '+inspection_error,'components':[],'checked':0}
        if leaked:summary['findings'].append({'code':'mesh_leak','status':leaked['status'],'detail':leaked['detail']});summary['leak_check']=leaked
        leak_ok=not leaked or leaked['status']!='fail'
        mesh_pass=workflow.quality_limits(mesh_log)[0] and boundary_ok and rotation_ok and leak_ok
        save(result={'case_available':True,'mesh_available':preview_ok,'fields_available':False,'mesh_check':'passed' if mesh_pass else 'failed','cell_count':int(cell_match.group(1)) if cell_match else None,'mesh_summary':summary})
        if not leak_ok:raise RuntimeError(leaked['detail'])
        if not mesh_pass:raise RuntimeError('Mesh quality, boundary, or rotor-zone check failed; solving was blocked. Inspect the mesh summary and logs.')
        if not reused and cell_match:
            from .estimate import record_mesh
            record_mesh(spec,int(cell_match.group(1)),time.monotonic()-mesh_started)
        if job['kind']=='mesh':
            db.update(identifier,status='completed',stage='completed')
            return
        solve_started=time.monotonic()
        notes=solve(identifier,executor,root,spec,timeout)
        with keepalive(identifier): result=quality.analyze(root,spec)
        result['findings'].extend(notes)
        if v2:report_mesh_concerns(result,summary)
        if v2 and cell_match and not stop_reason(identifier,root):  # a stopped solve says nothing about a full one
            from .estimate import record_solve
            iterations=max([h['iteration'] for h in result.get('history',[])] or [0])
            record_solve(spec,int(cell_match.group(1)),iterations,time.monotonic()-solve_started)
        if spec.mesh.adaptive_source is not None:
            from .amr import coefficient_change
            previous=db.run(spec.mesh.adaptive_source.run_id)['result'].get('metrics') or {}
            change=coefficient_change(previous.get('cd'), (result.get('metrics') or {}).get('cd'))
            if change is not None:
                result['amr_delta_cd']=change
                result['findings'].append({'code':'adaptive_mesh','status':'info','detail':f'Adaptive cycle changed Cd by {change*100:.2f}% relative to the previous mesh. This is not a mesh-study acceptance.'})
        result.update(case_available=True,mesh_available=preview_ok,fields_available=False,mesh_summary=summary,mesh_check='passed')
        save(result=result)
        # Execution and field extraction are distinct states: the solve has already
        # converged and its measurements are recorded, so a ParaView failure must not
        # retract them. It becomes an extraction finding on a completed run.
        db.heartbeat(identifier)
        try:
            executor.run(identifier,['pvbatch','--force-offscreen-rendering',str(Path(__file__).with_name('postprocess.py')),str(root),str(root/'results')],root,'postprocessing',timeout())
            field_summary=json.loads((root/'results/field_summary.json').read_text())
            result.update(fields_available=True,field_summary=field_summary)
            minimum=field_summary.get('min_pressure_pa')
            if spec.fluid.name=='water' and minimum is not None and minimum+spec.fluid.reference_pressure_pa<spec.fluid.vapor_pressure_pa:
                result['findings'].append({'code':'cavitation_risk','status':'fail','detail':'Estimated absolute pressure drops below vapor pressure; single-phase solution is outside its valid envelope'})
                result['numerical_status']='review_required'
        except Cancelled:
            raise
        except Exception as e:
            result.update(fields_available=False,extraction_error=str(e))
            result['findings'].append({'code':'field_extraction','status':'unavailable',
                'detail':'Solved fields were written but could not be extracted for viewing: '+str(e)+
                         '. The solve, its measurements and the raw case are preserved.'})
            db.event(identifier,{'stage':'postprocessing','level':'warning',
                'message':'Field extraction failed; the solve is preserved: '+str(e)})
        (root/'results').mkdir(parents=True,exist_ok=True)
        (root/'results/quality.json').write_text(json.dumps(result,indent=2),encoding='utf-8')
        save(status='completed',stage='completed',result=result)
        if v2:
            # The results package (layers, renders, forces, insights) runs on the post lane so
            # the compute lane is free for the next solve.
            try:
                from .jobs.package import enqueue as enqueue_package
                enqueue_package(identifier)
            except Exception as e:
                db.event(identifier,{'stage':'package','level':'warning','message':'Solve preserved; results package scheduling failed: '+str(e)})
        if spec.use_case:
            try:
                from .analysis import queue_default_views
                queue_default_views(identifier,spec)
            except Exception as e:
                db.event(identifier,{'stage':'automatic_views','level':'warning','message':'Solve preserved; automatic view scheduling failed: '+str(e)})
    except Cancelled:
        db.update(identifier,status='cancelled',stage='cancelled',error='Cancelled by user; completed artifacts preserved')
    except Exception as e:
        if spec is not None and job['kind'] in ('mesh','solve') and not db.run(identifier)['result'].get('mesh_summary'):
            with contextlib.suppress(Exception):
                evidence=workflow.mesh_evidence(root,spec,False,False,False)
                db.update(identifier,result={**db.run(identifier)['result'],'mesh_summary':evidence,'mesh_check':'failed','mesh_available':False})
        from .failures import advise
        advice=[]
        with contextlib.suppress(Exception):advice=advise(root,e)
        message=str(e)+(' Advice: '+' '.join(a['detail'] for a in advice[:2]) if advice else '')
        db.update(identifier,status='failed',error=message)
        if advice:
            with contextlib.suppress(Exception):db.merge_result(identifier,{'failure_advice':advice})
        db.event(identifier,{'message':message,'level':'error'})
        if spec is not None:
            with contextlib.suppress(Exception):schedule_retry(job,spec,e,root)
    finally:
        with contextlib.suppress(Exception):
            db.event(identifier,{'stage':db.run(identifier)['status'],'message':'Attempt '+db.run(identifier)['status']})
        if job.get('simulation_id') and job['kind'] in ('mesh','solve'):
            try:
                from .pipeline import advance
                advance(job['simulation_id'])
            except Exception as e:
                db.event(identifier,{'stage':'pipeline','level':'warning','message':'Simulation stage update failed: '+str(e)})

def remove_processor_dirs(root):
    for folder in root.glob('processor*'):
        if folder.is_dir():shutil.rmtree(folder,ignore_errors=True)

def build_mesh(identifier,executor,root,spec,timeout):
    """Background mesh, features and snappyHexMesh. v2 meshes in parallel when the attempt has
    more than one process, falling back to serial within the same attempt; the parallel log is
    kept as logs/meshing_parallel.log. Returns the method used."""
    executor.run(identifier,['blockMesh'],root,'background',timeout())
    executor.run(identifier,['surfaceFeatureExtract'],root,'features',timeout())
    method='serial'
    if spec.schema_version>=2 and spec.mesh.parallel and spec.solver.processes>1:
        try:
            executor.run(identifier,['decomposePar','-force'],root,'decompose_mesh',timeout())
            executor.run(identifier,['mpirun','-np',str(spec.solver.processes),'snappyHexMesh','-parallel','-overwrite'],root,'meshing',timeout())
            executor.run(identifier,['reconstructParMesh','-constant','-mergeTol','1e-6'],root,'reconstruct_mesh',timeout())
            method='parallel'
        except Cancelled:
            raise
        except RuntimeError as e:
            log=root/'logs/meshing.log'
            if log.exists():log.replace(root/'logs/meshing_parallel.log')
            db.event(identifier,{'stage':'meshing','level':'warning','message':'Parallel meshing failed ('+str(e)+'); meshing serially in this attempt'})
            remove_processor_dirs(root)
            executor.run(identifier,['blockMesh'],root,'background',timeout())
            method='serial_fallback'
        finally:
            remove_processor_dirs(root)
    if method!='parallel':
        executor.run(identifier,['snappyHexMesh','-overwrite'],root,'meshing',timeout())
    if spec.schema_version>=2:
        # Bandwidth reduction speeds every later solver iteration; cell zones are kept.
        executor.run(identifier,['renumberMesh','-overwrite'],root,'renumber',timeout())
    return method

# Mesh findings that limit what the loads mean. They belong with the results, not only with the mesh.
MESH_CONCERNS=('mesh_boundaries','mesh_layers','mesh_lost_surfaces','mesh_leak','mesh_budget')

def report_mesh_concerns(result,summary):
    """Add the mesh's open review items to the results. Parts missing from the mesh make the loads
    incomplete however well the solver converged, so they rule out 'checks passed'."""
    concerns=[f for f in summary.get('findings',[]) if f['code'] in MESH_CONCERNS and f['status'] in ('review','fail')]
    result['findings'].extend(dict(f) for f in concerns)
    if any(f['code']=='mesh_lost_surfaces' for f in concerns):result['numerical_status']='review_required'

MESH_LOGS=('meshing','check','mesh_diagnostics')

def carry_mesh_evidence(source,root):
    """Copy the checks of a reviewed mesh beside its copy, instead of repeating them on identical
    cells. The meshing log carries the layer coverage, which a new check could not recover.
    Returns False, copying nothing, when the mesh run has no complete checks to carry over."""
    logs=[source/'logs'/f'{name}.log' for name in MESH_LOGS]
    if not all(p.is_file() for p in logs):return False
    (root/'logs').mkdir(exist_ok=True)
    for path in logs:shutil.copy2(path,root/'logs'/path.name)
    for path in [*source.glob('mesh-*.vtp'),source/'mesh-inspection.json']:
        if path.is_file():shutil.copy2(path,root/path.name)
    return True

def solve(identifier,executor,root,spec,timeout):
    """Decompose, initialise, solve (optionally in two numerics stages) and reconstruct.
    Returns informational findings about what was actually done."""
    notes=[]
    v2=spec.schema_version>=2
    parallel=spec.solver.processes>1
    sliding=v2 and spec.time.sliding_mesh
    freesurface=v2 and spec.free_surface is not None
    compressible=v2 and spec.compressible is not None
    from .monitor import SolveMonitor
    monitor=SolveMonitor(identifier,root,spec) if v2 and not freesurface and not sliding else None
    application='simpleFoam'
    if compressible:
        from .foam_compressible import application as compressible_application
        application=compressible_application(spec)
    def solver(stage):
        command=['mpirun','-np',str(spec.solver.processes),application,'-parallel'] if parallel else [application]
        executor.run(identifier,command,root,stage,timeout(),monitor=monitor)
    if sliding:
        executor.run(identifier,['createBaffles','-overwrite'],root,'baffles',timeout())
        # The baffle sides still share their edge points; split them so the rotor can slide.
        executor.run(identifier,['mergeOrSplitBaffles','-split','-overwrite'],root,'split_baffles',timeout())
        notes.append({'code':'sliding_mesh','status':'info','detail':'Rotor interface split into a cyclicAMI pair. This is experimental; the transient propeller gate has not been run.'})
    if spec.mesh.adaptive_source is not None:
        origin=config.DATA/'runs'/spec.mesh.adaptive_source.run_id
        try:
            # Same domain and patch names on both meshes: consistent mapping needs no mapFieldsDict.
            executor.run(identifier,['mapFields','-consistent','-sourceTime','latestTime',str(origin)],root,'map_fields',timeout())
            notes.append({'code':'map_fields','status':'info','detail':'Velocity and pressure mapped from the previous adaptive cycle'})
        except Cancelled:
            raise
        except RuntimeError as e:
            notes.append({'code':'map_fields','status':'info','detail':'mapFields failed; the refined mesh starts from the uniform field: '+str(e)})
    if freesurface:
        executor.run(identifier,['setFields'],root,'set_fields',timeout())
        notes.append({'code':'free_surface','status':'info','detail':f"Water set below z = {spec.free_surface.waterline_z:.4g} m. Trim and sinkage are fixed. Experimental."})
    if parallel:executor.run(identifier,['decomposePar','-force'],root,'decomposing',timeout())
    if freesurface:
        command=['mpirun','-np',str(spec.solver.processes),'interFoam','-parallel'] if parallel else ['interFoam']
        executor.run(identifier,command,root,'free_surface',timeout())
    elif sliding:
        command=['mpirun','-np',str(spec.solver.processes),'pimpleFoam','-parallel'] if parallel else ['pimpleFoam']
        executor.run(identifier,command,root,'sliding',timeout())
    elif compressible:
        # One stage from the uniform free stream. potentialFoam and the robust restart profile
        # write incompressible fields and schemes, so neither applies here.
        if spec.solver.initialise!='uniform' or spec.solver.numerics!='standard':
            notes.append({'code':'numerics_profile','status':'info','detail':'Compressible solves start from the uniform free stream; the robust profile and potential-flow initialisation do not apply'})
        solver('solve')
        from .foam_compressible import supersonic, temperature_band
        start=(f'{spec.compressible.reconstruction} reconstruction from a uniform free-stream start' if supersonic(spec)
               else 'temperature limited to %.4g–%.4g K (fvOptions limitTemperature)'%temperature_band(spec))
        notes.append({'code':'compressible','status':'info','detail':
            f"{application}, free-stream Mach {spec.mach():.3g} at {spec.compressible.pressure_pa:.6g} Pa and {spec.compressible.temperature_k:.5g} K; {start}. Experimental."})
    elif v2 and spec.solver.initialise=='potential':
        original=root/'0.orig'
        if not parallel and not original.exists():shutil.copytree(root/'0',original)
        try:
            command=['mpirun','-np',str(spec.solver.processes),'potentialFoam','-parallel','-initialiseUBCs'] if parallel else ['potentialFoam','-initialiseUBCs']
            executor.run(identifier,command,root,'initialise',timeout())
            notes.append({'code':'initialisation','status':'info','detail':'Velocity initialised from a potential-flow solution'})
        except Cancelled:
            raise
        except RuntimeError as e:
            db.event(identifier,{'stage':'initialise','level':'warning','message':'potentialFoam failed; continuing from the uniform field: '+str(e)})
            if parallel:executor.run(identifier,['decomposePar','-force'],root,'decomposing',timeout())
            elif original.exists():
                shutil.rmtree(root/'0',ignore_errors=True);shutil.copytree(original,root/'0')
            notes.append({'code':'initialisation','status':'info','detail':'Uniform initial field (potentialFoam failed; see logs/initialise.log)'})
    if not freesurface and not sliding and not compressible:
        end=foam.end_time(spec)
        if v2 and spec.solver.numerics=='robust':
            first=200 if end>=400 else max(1,end//2)  # leave a short budget its second-order stage
            foam.write_schemes(spec,root,robust_start=True);foam.restart_control(spec,root,first)
            # The first-order stage only starts the flow: a convergence (or runaway) verdict on
            # it must not skip the second-order solve, so stop requests are held until it ends
            # and detection restarts on the second-order iterations.
            if monitor:monitor.hold=True
            try:solver('solve_startup')
            finally:
                if monitor:monitor.hold=False
            if monitor:monitor.restart_detection()
            stopped=stop_reason(identifier,root)
            if stopped:
                notes.append({'code':'numerics_profile','status':'review','detail':f'Stopped {STOP_REASONS[stopped]} during the first-order startup. '
                              'The second-order stage was skipped, so these results use first-order momentum.'})
            else:
                foam.write_schemes(spec,root);foam.restart_control(spec,root,end)
                notes.append({'code':'numerics_profile','status':'info','detail':f'Robust startup: first-order momentum for {first} iterations, then second order'})
                solver('solve')
        else:solver('solve')
    def latest_time():
        folder=root/'processor0' if parallel else root
        times=[float(p.name) for p in folder.iterdir() if p.is_dir() and p.name.replace('.','',1).isdigit()]
        return max(times) if times else None
    if monitor:
        monitor.finish(latest_time())
        if monitor.implausible:
            # The fields are kept for inspection, but they are not a solution: fail the attempt.
            # "solve failed" lets an auto-retry restart it with robust numerics as a new attempt.
            raise RuntimeError(f"solve failed: implausible flow at iteration {monitor.implausible['iteration']:g}. {monitor.implausible['detail']}")
    stopped=stop_reason(identifier,root)
    if v2 and spec.time.mode=='transient' and not sliding and not freesurface and stopped:
        notes.append({'code':'transient','status':'info','detail':f'The transient stage was skipped {STOP_REASONS[stopped]}. These results are the steady solution, not a time average.'})
    elif v2 and spec.time.mode=='transient' and not sliding and not freesurface:
        # Time-accurate continuation from the steady solution on the same mesh and case.
        from . import transient
        meta=json.loads((root/'geometry.json').read_text())
        center=[(a+b)/2 for a,b in zip(*meta['bounds'])]
        times=transient.prepare(spec,root,latest_time() or 0,center)
        command=['mpirun','-np',str(spec.solver.processes),'pimpleFoam','-parallel'] if parallel else ['pimpleFoam']
        executor.run(identifier,command,root,'transient',timeout())
        notes.append({'code':'transient','status':'info','detail':
            f"Transient pimpleFoam from the steady solution: {times['duration_s']:.4g} s "
            f"({times['flow_throughs']:.3g} domain flow-throughs), averaged from {times['average_start']-times['start']:.4g} s, "
            f"maximum Courant number {times['max_courant']:g}"})
    if parallel:
        executor.run(identifier,['reconstructPar','-latestTime'],root,'reconstructing',timeout())
        if v2 and spec.time.mode!='transient' and (root/f'{latest_time() or 0:g}'/'U').is_file():
            remove_processor_dirs(root)  # the same mesh and fields again, split per process
    if v2 and spec.design.enabled and spec.time.mode!='transient':
        _design_advice(identifier,executor,root,spec,timeout,notes)
    return notes

def _design_advice(identifier,executor,root,spec,timeout,notes):
    """Run the adjoint on the finished steady case. A failure is a finding; the steady solution stays."""
    from . import adjoint
    stopped=stop_reason(identifier,root)
    if stopped:
        notes.append({'code':'design_advice','status':'unavailable','detail':'Design advice was skipped because '+('you stopped the run' if stopped=='user' else 'the time limit was reached')+'. The steady solution is kept.'})
        return
    primal=adjoint.latest_time_name(root)
    if primal is None:
        notes.append({'code':'design_advice','status':'unavailable','detail':'Design advice found no solved time directory. The steady solution is unchanged.'})
        return
    parallel=spec.solver.processes>1
    # The adjoint re-runs primal iterations through the same function objects, which start new
    # postProcessing segments. Record the steady solve's tables so they alone feed the results.
    tables=adjoint.solver_tables(root)
    (root/'results').mkdir(parents=True,exist_ok=True)
    (root/'results'/'solve_tables.json').write_text(json.dumps({'primal_time':primal,'tables':tables}),encoding='utf-8')
    try:
        adjoint.write_sensitivity(spec,root)
        if parallel:
            executor.run(identifier,['decomposePar','-force'],root,'adjoint_decompose',timeout())
            command=['mpirun','-np',str(spec.solver.processes),'adjointOptimisationFoam','-parallel']
        else:
            command=['adjointOptimisationFoam']
        executor.run(identifier,command,root,'adjoint',timeout())
        if parallel:
            executor.run(identifier,['reconstructPar','-latestTime'],root,'adjoint_reconstruct',timeout())
        fields=adjoint.park_sensitivity(root,primal)
        (root/'results').mkdir(parents=True,exist_ok=True)
        (root/'results'/'adjoint_run.json').write_text(json.dumps({
            'fields':fields,'objective':spec.design.objective,'turbulence':adjoint.turbulence_treatment(spec)}),encoding='utf-8')
        if not fields:
            notes.append({'code':'design_advice','status':'unavailable','detail':'Adjoint finished but wrote no sensitivity field. The steady solution is unchanged.'})
        else:
            notes.append({'code':'design_advice','status':'info','detail':
                f"Adjoint design advice ({adjoint.turbulence_treatment(spec)}), objective {spec.design.objective}. "
                f"Sensitivity on time {primal}: {', '.join(fields)}. Blue is a predicted decrease for an inward move. "
                'This is not an experimental result.'})
    except Cancelled:
        raise
    except Finished:
        adjoint.discard_later_times(root,primal)
        notes.append({'code':'design_advice','status':'unavailable','detail':'Design advice was stopped at your request. The steady solution is kept.'})
        return
    except Exception as e:
        adjoint.discard_later_times(root,primal)
        notes.append({'code':'design_advice','status':'unavailable','detail':'The steady solution is kept. Design advice did not finish: '+str(e)})
    finally:
        adjoint.park_tables(root,tables)
        remove_processor_dirs(root)
    if spec.elements.design_boxes:
        try:
            from .jobs.optimise import enqueue
            queued=enqueue(identifier)
            notes.append({'code':'morph','status':'info','detail':f'Shape morphing is a separate attempt ({queued["id"]}), so this solution is not overwritten.'})
        except Exception as e:
            notes.append({'code':'morph','status':'unavailable','detail':'The steady solution is kept. Morphing was not queued: '+str(e)})

def schedule_retry(job,spec,error,root):
    """Queue an automatic new attempt when the spec allows it and a rule matches."""
    attempt=job.get('attempt') or 1
    if spec.solver.auto_retry<attempt:return None
    if job.get('simulation_id'):
        from .pipeline import is_cancelled
        if is_cancelled(job['simulation_id']):return None
    from .retry import plan
    planned=plan(job['kind'],job['spec'],error,db.run(job['id'])['result'],root)
    if not planned:return None
    reason,changes,new_spec,kind=planned
    parent=job.get('parent_id') if kind=='solve' else None
    new=db.enqueue(new_spec,kind,job.get('study_id'),parent or job['id'],simulation_id=job.get('simulation_id'),
                   attempt=attempt+1,retry_of=job['id'],retry_reason=reason)
    db.merge_result(new['id'],{'changes':changes})
    db.event(job['id'],{'stage':'retry','message':f'Automatic retry queued as attempt {attempt+1}: {reason}'})
    return new

# Job kinds handled outside the case/mesh/solve pipeline. Later phases register their
# handlers here (package, report, insights, ...); each declares its lane in db.KIND_LANES.
JOB_HANDLERS={'view':extract_view}

def register(kind):
    def decorator(handler):
        JOB_HANDLERS[kind]=handler
        return handler
    return decorator

def lane_loop(lane,poll=1.0,once=False):
    """Serve one lane until stopped. Recovery is per lane, so restarting the post lane
    never interrupts a running solve."""
    global CURRENT_LANE
    CURRENT_LANE=lane
    db.require_schema()
    from . import jobs  # registers the post-lane handlers
    with worker_lock(lane):
        db.recover(lanes=(lane,),statuses=('running',))
        capabilities=None
        if lane=='compute':
            from .capabilities import probe_runtime
            capabilities=probe_runtime()
        db.heartbeat(lane=lane,capabilities=capabilities)
        print(f'GustSim {lane} worker ready. One job at a time on this lane.',flush=True)
        memory={'post':config.POST_MEMORY_GB}.get(lane)
        if lane=='compute':
            # A stop between "stage finished" and "next stage queued" must not strand a simulation.
            from .pipeline import resume_unfinished
            with keepalive(None):resume_unfinished()
        failures=0
        while True:
            try:
                db.heartbeat(lane=lane)
                job=db.claim((lane,))
                if job:process_job(job,LocalExecutor(memory_gb=memory))
                failures=0
            except (sqlite3.OperationalError,OSError) as e:
                # A locked database or a full disk is usually temporary. The job, if one was claimed,
                # is finished off here so that it does not look like it is still running.
                failures+=1
                print(f'GustSim {lane} worker: {e}; trying again ({failures})',file=sys.stderr,flush=True)
                if once or failures>=20:raise
                time.sleep(min(30,poll*2**min(failures,5)))
                with contextlib.suppress(sqlite3.OperationalError,OSError):db.recover(lanes=(lane,),statuses=('running',))
                continue
            if job:continue
            if once:return
            time.sleep(poll)

def main(argv=None):
    import argparse
    parser=argparse.ArgumentParser(description='GustSim lane worker')
    parser.add_argument('--lanes',default=os.environ.get('GUSTSIM_WORKER_LANES','compute,post'),
                        help='Comma-separated lanes served by this container (compute, post)')
    args=parser.parse_args(argv)
    lanes=[l.strip() for l in args.lanes.split(',') if l.strip()]
    unknown=set(lanes)-{'compute','post'}
    if unknown or not lanes:raise SystemExit('Unknown worker lanes: '+', '.join(sorted(unknown)))
    if len(lanes)==1:
        return lane_loop(lanes[0])
    import multiprocessing
    def start(lane):
        process=multiprocessing.Process(target=lane_loop,args=(lane,),name=f'gustsim-{lane}');process.start()
        return process
    running={lane:start(lane) for lane in lanes};restarts=[]
    try:
        while running['compute'].is_alive() if 'compute' in running else all(p.is_alive() for p in running.values()):
            for lane,process in list(running.items()):
                if lane=='compute' or process.is_alive():continue
                # A dead post lane is replaced on its own, so a results crash never ends a running solve.
                restarts=[t for t in restarts if time.monotonic()-t<600]+[time.monotonic()]
                if len(restarts)>5:raise SystemExit(f'The GustSim {lane} worker lane keeps stopping; see the log above')
                print(f'GustSim {lane} worker stopped (exit code {process.exitcode}); restarting it',file=sys.stderr,flush=True)
                running[lane]=start(lane)
            time.sleep(2)
    finally:
        # The compute lane dying takes the container down so the orchestrator restarts it cleanly.
        processes=list(running.values())
        for process in processes:
            if process.is_alive():process.terminate()
        for process in processes:process.join(timeout=10)
    raise SystemExit('A GustSim worker lane stopped; see the log above')

if __name__=='__main__':
    # `python -m gustsim.worker` loads this file as __main__, while gustsim.jobs registers its
    # handlers on the importable gustsim.worker module. Run through that module so both share
    # one JOB_HANDLERS registry (otherwise the post lane reports "Unknown job kind package").
    from gustsim.worker import main as run_worker
    run_worker()
