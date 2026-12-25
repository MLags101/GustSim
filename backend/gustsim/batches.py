"""Batch runs: variants, sweeps and grids over whitelisted setup paths.

Each member is an ordinary simulation (own snapshots, own evidence). Members whose volume mesh
would be identical share one mesh: the first meshes, the others wait for its review and solve
on it, which is what makes a speed or RPM sweep cheap.
"""
import hashlib
import itertools
import json
import math
import time
from . import db, mesh_tiers, pipeline, validation, workflow
from .models import Batch, SimulationSpec


def assign(data, path, value):
    if path == 'geometry_id':
        data['geometry_id'] = value
        return
    section, key = path.split('.')
    if path == 'mesh.tier':
        value = str(value)
    elif not isinstance(value, (int, float)):
        raise ValueError(f'{path} needs a number')
    data[section][key] = value


FLOW_ANGLES = ('flow.alpha_deg', 'flow.beta_deg')
ALIGNED_DEG = 0.5


def follow_flow(base, data):
    """Turn the wind axes of `data` with its flow angles. Drag is the load along the flow, so a
    configuration whose drag axis followed the flow must keep doing so at another angle; axes the
    user pointed elsewhere on purpose stay. The body axes keep the base attitude."""
    import numpy as np
    from .models import Flow
    before = np.asarray(Flow.model_validate({**base['flow'], 'speed': 1}).velocity(), dtype=float)
    after = np.asarray(Flow.model_validate({**data['flow'], 'speed': 1}).velocity(), dtype=float)
    references = data['references']
    drag, lift = (np.asarray(references[k], dtype=float) for k in ('drag_axis', 'lift_axis'))
    drag, lift = drag/np.linalg.norm(drag), lift/np.linalg.norm(lift)
    if np.allclose(before, after) or float(drag@before) < math.cos(math.radians(ALIGNED_DEG)):
        return data
    axis, cosine = np.cross(before, after), float(before@after)
    if cosine < -1 + 1e-9:  # reversed flow: half a turn about the lift axis
        matrix = 2*np.outer(lift, lift) - np.eye(3)
    else:
        skew = np.array([[0, -axis[2], axis[1]], [axis[2], 0, -axis[0]], [-axis[1], axis[0], 0]])
        matrix = np.eye(3) + skew + skew@skew/(1 + cosine)
    if data.get('schema_version', 1) >= 2 and references.get('object_forward') is None:
        references['object_forward'] = [float(v) for v in -before]
    references['drag_axis'] = [float(v) for v in matrix@drag]
    references['lift_axis'] = [float(v) for v in matrix@lift]
    return data


def expand(batch: Batch):
    base = batch.base.model_dump(mode='json')
    members = []
    if batch.kind == 'variants':
        for variant in batch.variants:
            data = json.loads(json.dumps(base))
            for path, value in variant.overrides.items():
                assign(data, path, value)
            members.append((variant.label, dict(variant.overrides), data))
    else:
        for combination in itertools.product(*[p.values for p in batch.parameters]):
            data = json.loads(json.dumps(base))
            values = {}
            for parameter, value in zip(batch.parameters, combination):
                assign(data, parameter.path, value)
                values[parameter.path] = value
            label = ', '.join(f'{k.split(".")[-1]}={v}' for k, v in values.items())
            members.append((label, values, data))
    out = []
    for label, values, data in members:
        if any(path in values for path in FLOW_ANGLES):
            follow_flow(base, data)
        data['name'] = f'{batch.name} · {label}'
        spec = SimulationSpec.model_validate(data)
        if 'environment.ride_height_m' in values:
            # The ride height is geometry, not a label: move the ground (bottom face) for this member.
            if spec.environment.ground == 'none':
                raise ValueError('Ride height applies only on a ground plane; choose On ground or Moving ground first')
            from .presets import place_ground
            place_ground(spec, db.geometry(spec.geometry_id)['bounds'], float(values['environment.ride_height_m']))
        spec = mesh_tiers.apply(spec)
        out.append((label, values, spec))
    return out


def level_spec(batch: Batch, level):
    """The base configuration refined to `level` (1 = the base mesh): background cells times
    ratio^(level-1); every octree level follows the background, so the mesh refines throughout."""
    base = mesh_tiers.apply(batch.base)
    ratio = batch.mesh_study.ratio**(level - 1)
    data = base.model_dump(mode='json')
    data['name'] = f'{batch.name} · mesh {level}'
    data['mesh'].update(tier='custom', base_cells=max(4, int(round(base.mesh.base_cells*ratio))),
                        max_cells=int(min(base.mesh.max_cells*ratio**3, max(mesh_tiers.memory_cells(), base.mesh.max_cells))))
    return mesh_tiers.off_grid(SimulationSpec.model_validate(data))


def create_mesh_study(batch: Batch, project_id=None):
    """Create the study and its first level; later levels are queued by advance_mesh_study."""
    spec = level_spec(batch, 1)
    report = validation.validate(spec)
    if not report['valid']:
        raise ValueError('; '.join(report['errors']))
    if any(f['status'] == 'review' for f in report['findings']) and not batch.acknowledge_review:
        raise ValueError('The mesh study has setup findings to review; acknowledge them for the batch or configure it individually')
    study_id = db.create_study(batch.name, batch.model_dump(mode='json'), kind='batch', definition_version=2)
    queue_level(study_id, batch, 1, project_id)
    return detail(study_id)


def member_id(study_id, kind, number):
    """One simulation per study step: queueing the same step twice returns the first one."""
    return hashlib.sha256(f'{study_id}:{kind}:{number}'.encode()).hexdigest()[:32]


def study_row(study_id):
    with db.connection() as c:
        row = c.execute('SELECT spec,error FROM studies WHERE id=?', (study_id,)).fetchone()
    return (json.loads(row['spec']), row['error']) if row else (None, None)


def set_study_error(study_id, message):
    with db.connection() as c:
        c.execute('UPDATE studies SET error=? WHERE id=?', (message, study_id))


def queue_step(study_id, queue):
    """Queue the next step of a sequential study. A step that cannot be set up ends the study with
    its reason on the study page; it is not an error of the finished simulation that led to it."""
    try:
        queue()
    except ValueError as e:
        set_study_error(study_id, str(e))
    else:
        set_study_error(study_id, None)


def queue_level(study_id, batch, level, project_id=None):
    spec = level_spec(batch, level)
    report = validation.validate(spec)
    if not report['valid']:
        raise ValueError(f'Mesh level {level}: ' + '; '.join(report['errors']))
    plan = {'auto_review': batch.auto_review, 'study_id': study_id, 'label': f'mesh {level}', 'level': level,
            'values': {'mesh.base_cells': spec.mesh.base_cells}, 'mesh_study': True,
            'acknowledged_configuration_id': report['configuration_id'] if batch.acknowledge_review else None}
    return pipeline.create(spec, plan=plan, project_id=project_id or spec.project_id, name=spec.name,
                           identifier=member_id(study_id, 'level', level), tags=[*batch.tags, f'batch:{study_id[:8]}'])


def study_members(study_id):
    with db.connection() as c:
        ids = [r[0] for r in c.execute("SELECT id FROM simulations WHERE json_extract(plan,'$.study_id')=? ORDER BY created", (study_id,))]
    return [pipeline.get(i) for i in ids]


def mesh_study_state(study_id, definition, error=None):
    from . import mesh_study
    batch = Batch.model_validate(definition)
    settings = batch.mesh_study
    metric = mesh_study.metric_for(batch.base, settings.metric)
    members = []
    for simulation in sorted(study_members(study_id), key=lambda s: s['plan'].get('level', 0)):
        summary = simulation['summary']
        members.append({'id': simulation['id'], 'level': simulation['plan'].get('level'), 'status': simulation['status'],
                        'base_cells': (simulation['plan'].get('values') or {}).get('mesh.base_cells'),
                        'cells': summary.get('cells'), 'value': (summary.get('headline') or {}).get(metric),
                        'numerical': summary.get('numerical_status'),
                        'converged': summary.get('numerical_status') == 'checks_passed'})
    verdict = mesh_study.assess(members, settings.tolerance, settings.max_levels)
    if error and verdict['state'] == 'continue':
        verdict = {**verdict, 'state': 'stopped', 'reason': error}
    return {'metric': metric, 'label': mesh_study.METRIC_LABELS.get(metric, metric), 'settings': settings.model_dump(mode='json'),
            'members': members, **verdict, 'measurements': mesh_study.measurements(members, metric, verdict['used'])}


def advance_mesh_study(study_id):
    """Queue the next level when the finished levels do not yet agree. Idempotent: a level is
    queued once (its simulation records the level), so repeated calls after a restart are safe."""
    definition, _ = study_row(study_id)
    if definition is None:
        return None
    state = mesh_study_state(study_id, definition)
    if state['state'] == 'continue':
        level = max([m['level'] or 0 for m in state['members']] + [0]) + 1
        queue_step(study_id, lambda: queue_level(study_id, Batch.model_validate(definition), level))
        state = mesh_study_state(study_id, *study_row(study_id))
    return state


def queue_trim_iteration(study_id, batch, iteration, pitch_deg, front, rear, project_id=None):
    from . import trim
    base = mesh_tiers.apply(batch.base)
    spec = trim.attitude(base, pitch_deg, front, rear, batch.trim)
    spec.name = f'{batch.name} · trim {iteration}'
    report = validation.validate(spec)
    if not report['valid']:
        raise ValueError(f'Trim iteration {iteration}: ' + '; '.join(report['errors']))
    plan = {'auto_review': batch.auto_review, 'study_id': study_id, 'label': f'trim {iteration}', 'iteration': iteration,
            'values': {'pitch_deg': pitch_deg, 'front_n': front, 'rear_n': rear}, 'trim': True,
            'acknowledged_configuration_id': report['configuration_id'] if batch.acknowledge_review else None}
    return pipeline.create(spec, plan=plan, project_id=project_id or spec.project_id, name=spec.name,
                           identifier=member_id(study_id, 'trim', iteration), tags=[*batch.tags, f'batch:{study_id[:8]}'])


def create_trim(batch: Batch, project_id=None):
    """Create the trim study and its first iteration (drag guessed as 12 % of the weight)."""
    from . import trim
    base = mesh_tiers.apply(batch.base)
    report = validation.validate(base)
    if not report['valid']:
        raise ValueError('; '.join(report['errors']))
    if any(f['status'] == 'review' for f in report['findings']) and not batch.acknowledge_review:
        raise ValueError('The trim has setup findings to review; acknowledge them for the batch or configure it individually')
    pitch, total = trim.first_guess(base, batch.trim.weight_n)
    count = len(base.elements.actuator_disks)
    study_id = db.create_study(batch.name, batch.model_dump(mode='json'), kind='batch', definition_version=2)
    queue_trim_iteration(study_id, batch, 1, pitch, total/count, total/count, project_id)
    return detail(study_id)


def trim_state(study_id, definition, error=None):
    """Each iteration's attitude, thrusts and measured loads, and the next estimate."""
    from . import trim
    batch = Batch.model_validate(definition)
    base = mesh_tiers.apply(batch.base)
    n_front, n_rear = trim.groups(base, batch.trim.cg)
    iterations = []
    for simulation in sorted(study_members(study_id), key=lambda s: s['plan'].get('iteration', 0)):
        values = simulation['plan'].get('values') or {}
        entry = {'id': simulation['id'], 'iteration': simulation['plan'].get('iteration'), 'status': simulation['status'],
                 'pitch_deg': values.get('pitch_deg'), 'front_n': values.get('front_n'), 'rear_n': values.get('rear_n'),
                 'numerical': simulation['summary'].get('numerical_status'), 'next': None}
        run_id = simulation['summary'].get('results_run_id')
        if simulation['status'] == 'completed' and run_id:
            metrics = db.run(run_id)['result'].get('metrics') or {}
            if metrics.get('force_n') is not None and metrics.get('moment_nm') is not None:
                total = n_front*entry['front_n'] + n_rear*entry['rear_n']
                entry['next'] = trim.step(base, batch.trim, entry['pitch_deg'], total, metrics['force_n'], metrics['moment_nm'],
                                          entry['front_n'], entry['rear_n'])
        iterations.append(entry)
    last, reason = iterations[-1] if iterations else None, None
    if last is None or last['status'] in pipeline.ACTIVE + ('meshing', 'solving', 'postprocessing', 'awaiting_review'):
        state = 'running'
    elif last['status'] != 'completed' or last['next'] is None:
        state = 'stopped'
        reason = f"Iteration {last['iteration']} did not complete with loads; the trim stops here"
    elif last['next']['converged'] and (last['next']['pitch_balanced'] or not (n_front and n_rear)):
        state = 'trimmed'
    elif last['next']['converged']:
        # The same estimate would come back every time: more iterations cannot balance the moment.
        state = 'stopped'
        reason = 'The disks cannot cancel the pitching moment with positive thrust, so this configuration has no trimmed state'
    elif len(iterations) >= batch.trim.max_iterations:
        state = 'not_trimmed'
    elif error:
        state, reason = 'stopped', error
    else:
        state = 'continue'
    return {'state': state, 'reason': reason, 'settings': batch.trim.model_dump(mode='json'), 'iterations': iterations,
            'result': last['next'] if last and last['next'] else None,
            'note': 'Trim from steady loads with actuator disks: uniform momentum sources, no blade forces or swirl. '
                    'Ideal induced power is a momentum-theory estimate.'}


def advance_trim(study_id):
    definition, _ = study_row(study_id)
    if definition is None:
        return None
    state = trim_state(study_id, definition)
    if state['state'] == 'continue':
        last = state['iterations'][-1]
        guess = last['next']
        queue_step(study_id, lambda: queue_trim_iteration(study_id, Batch.model_validate(definition), last['iteration'] + 1,
                                                          guess['pitch_deg'], guess['front_n'], guess['rear_n']))
        state = trim_state(study_id, *study_row(study_id))
    return state


def create(batch: Batch, project_id=None):
    if batch.kind == 'mesh_study':
        return create_mesh_study(batch, project_id)
    if batch.kind == 'trim':
        return create_trim(batch, project_id)
    members = expand(batch)
    reports = []
    for label, _, spec in members:
        report = validation.validate(spec)
        if not report['valid']:
            raise ValueError(f'{label}: ' + '; '.join(report['errors']))
        if any(f['status'] == 'review' for f in report['findings']) and not batch.acknowledge_review:
            raise ValueError(f'{label} has setup findings to review; acknowledge them for the batch or configure it individually')
        reports.append(report)
    study_id = db.create_study(batch.name, batch.model_dump(mode='json'), kind='batch', definition_version=2)
    created, mesh_owner = [], {}
    for (label, values, spec), report in zip(members, reports):
        identity = workflow.mesh_identity(spec) if spec.schema_version >= 2 else report['configuration_id']
        plan = {'auto_review': batch.auto_review, 'study_id': study_id, 'label': label, 'values': values,
                'acknowledged_configuration_id': report['configuration_id'] if batch.acknowledge_review else None}
        owner = mesh_owner.get(identity)
        if owner:
            plan['mesh_from'] = owner
        simulation = pipeline.create(spec, plan=plan, project_id=project_id or spec.project_id, name=spec.name,
                                     tags=[*batch.tags, f'batch:{study_id[:8]}'], queue_mesh=owner is None)
        mesh_owner.setdefault(identity, simulation['id'])
        created.append(simulation)
    return detail(study_id)


def detail(study_id):
    with db.connection() as c:
        row = c.execute('SELECT * FROM studies WHERE id=?', (study_id,)).fetchone()
        if row is None:
            raise KeyError('Batch not found')
        ids = [r[0] for r in c.execute("SELECT id FROM simulations WHERE json_extract(plan,'$.study_id')=? ORDER BY created", (study_id,))]
    definition = json.loads(row['spec'])
    members = [pipeline.describe(pipeline.refresh(i)) for i in ids]
    for member, simulation_id in zip(members, ids):
        member['batch'] = {k: pipeline.get(simulation_id)['plan'].get(k) for k in ('label', 'values', 'mesh_from')}
    series = []
    parameters = [p['path'] for p in definition.get('parameters', [])]
    for path in parameters[:1]:
        for metric in ('cd', 'drag_n', 'cl', 'lift_n'):
            points = [{'x': m['batch']['values'].get(path), 'y': m['headline'].get(metric), 'simulation_id': m['id']}
                      for m in members if m['headline'].get(metric) is not None]
            if points:
                series.append({'x': path, 'y': metric, 'points': sorted(points, key=lambda p: (str(type(p['x'])), p['x']))})
    out = {'id': study_id, 'name': row['name'], 'kind': row['kind'], 'created': row['created'], 'definition': definition,
           'members': members, 'series': series,
           'shared_meshes': sorted({m['batch']['mesh_from'] for m in members if m['batch'].get('mesh_from')})}
    if definition.get('kind') == 'mesh_study':
        out['mesh_study'] = mesh_study_state(study_id, definition, row['error'])
    if definition.get('kind') == 'trim':
        out['trim'] = trim_state(study_id, definition, row['error'])
    return out


def listing():
    with db.connection() as c:
        return [{'id': r['id'], 'name': r['name'], 'created': r['created'], 'kind': r['kind']}
                for r in c.execute("SELECT id,name,created,kind FROM studies WHERE kind='batch' ORDER BY created DESC")]
