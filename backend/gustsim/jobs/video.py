"""Post-lane job: an MP4 of a packaged result (slice sweep, orbit or transient animation).

The request is resolved into a plan that names files of the results package only, so a video can
be made without the raw case. pvbatch renders the frames (videoframes.py) and ffmpeg encodes them.
Every frame carries the run's status, because a video travels without the page around it.
"""
import json
import shutil
from pathlib import Path
from .. import config, db
from ..worker import register
from .package import signal_exit, write_json

FPS = 24
SIZES = {'720p': (1280, 720), '1080p': (1920, 1080)}
RATES = {720: '8M', 1080: '14M'}  # dense streamlines would otherwise need 60 Mbit/s
FOLDER = 'results/videos'
# Control points of the viewer's colormaps (src/lib/colormaps.ts).
def _even(*stops):
    return [[i/(len(stops) - 1), *(int(c[k:k+2], 16)/255 for k in (0, 2, 4))] for i, c in enumerate(stops)]


COLORMAPS = {
    'cool_to_warm': [[0, .231, .298, .753], [.25, .552, .69, .996], [.5, .865, .865, .865], [.75, .957, .604, .482], [1, .706, .016, .15]],
    'rainbow': _even('1f3cbf', '1e88e5', '22c3d7', '3fbf5f', 'd6d322', 'f59524', 'd7301f'),
    'viridis': _even('440154', '414487', '2a788e', '22a884', '7ad151', 'fde725'),
    'reds': _even('fff5f0', 'fcbba1', 'fb6a4a', 'cb181d', '67000d'),
    'advice': _even('4053c5', 'd7d5f7', 'f6d4e6', 'ba1b2f'),
    'mach': [[0, .07, .19, .45], [.3, .2, .5, .85], [.48, .75, .88, .98], [.5, .98, .98, .98], [.52, .99, .9, .55], [.7, .96, .55, .18], [1, .6, .05, .08]],
    'schlieren': [[0, .97, .97, .97], [.05, .78, .78, .78], [.15, .5, .5, .5], [.35, .24, .24, .24], [1, .03, .03, .03]],
}
NUMERICAL = {'checks_passed': 'Numerical checks passed', 'review_required': 'Numerical review required'}
GEOMETRY = {'wrapped': 'Rebuilt geometry (approximation)', 'morphed': 'Morphed geometry', 'simplified': 'Simplified geometry'}


def plain(text):
    """Text the renderer's font can draw; '$' would start a formula."""
    for symbol, word in (('∇', 'grad '), ('∞', 'inf'), ('$', ''), ('\n', ' ')):
        text = text.replace(symbol, word)
    return text


def status_line(status):
    """The labels of the results page, for every frame."""
    parts = [NUMERICAL.get(status.get('numerical'), 'Numerical checks unavailable'), 'not experimentally validated']
    if status.get('physics_maturity') == 'experimental':
        parts.append('EXPERIMENTAL physics')
    if status.get('geometry') in GEOMETRY:
        parts.append(GEOMETRY[status['geometry']])
    if status.get('open_surface'):
        parts.append('Open surface')
    return ' · '.join(parts)


def _layer(manifest, identifier):
    found = next((x for x in manifest['layers'] if x['id'] == identifier), None)
    if found is None:
        raise ValueError(f'This result has no layer called {identifier}')
    return found


def _field(layer, name, limits, defaults):
    """Label, unit, range and colours of an array of `layer`; the request wins over the defaults."""
    arrays = {a['name']: a for a in layer.get('arrays', []) if not a.get('categorical')}
    if name and name not in arrays:
        raise ValueError(f"{name} is not available on this layer; choose from {', '.join(sorted(arrays)) or 'none'}")
    name = name or next((n for n in defaults if n in arrays), None)
    if name is None:
        return None
    entry = arrays[name]
    low, high = limits or entry.get('default_range') or entry.get('range') or (0, 1)
    if not limits and entry.get('diverging') and low < 0 < high:
        low, high = -max(-low, high), max(-low, high)
    if not high > low:
        high = low + (abs(low) or 1)*1e-3
    return {'name': name, 'label': entry.get('label') or name, 'unit': entry.get('unit'), 'range': [float(low), float(high)],
            'points': COLORMAPS.get(entry.get('colormap'), COLORMAPS['rainbow'])}


def plan(request, manifest, case, name):
    """Everything videoframes.py needs. Raises ValueError for a request this result cannot show."""
    case = Path(case)
    width, height = SIZES[request.size]
    surface = _layer(manifest, 'surface')
    body, presets = str(case/surface['url']), manifest['camera_presets']
    out = {'kind': request.kind, 'width': width, 'height': height, 'frames': int(round(request.seconds*FPS)),
           'title': plain(name)[:80], 'status': status_line(manifest['status'])}
    camera = request.camera.model_dump() if request.camera else None
    limits = list(request.range) if request.range else None
    if request.kind == 'slice_sweep':
        layer = _layer(manifest, f'sections_{request.axis}')
        field = _field(layer, request.field, limits, ('U_mag', 'Cp', 'Ma'))
        items = sorted(layer['items'], key=lambda i: i['position_m'])
        out.update(object=body, axis_name=request.axis, items=[{'path': str(case/i['url']), 'position_m': i['position_m']} for i in items])
        out['camera'] = camera or presets['iso']
    elif request.kind == 'animation':
        layer = _layer(manifest, request.layer or next((x['id'] for x in manifest['layers'] if x['kind'] == 'animation'), 'animation'))
        if not layer.get('frames'):
            raise ValueError('This layer has no time steps; choose an animation layer of a transient run')
        frames = layer['frames']
        known = {**next((a for a in layer.get('arrays', []) if a['name'] == frames['array']), {}), 'name': frames['array']}
        if frames.get('range') and not known.get('default_range'):
            known['range'] = frames['range']
        field = _field({'arrays': [known]}, request.field, limits, (frames['array'],))
        section = 'section' in layer['id']
        out.update(base=str(case/layer['url']), data=str(case/frames['url']), steps=frames['count'], times_s=frames['times_s'], object=body if section else None)
        out['camera'] = camera or presets['left' if section else 'iso']
    else:
        chosen = []
        if request.layer == 'streamlines':
            chosen = [x for x in manifest['layers'] if x['kind'] == 'streamlines' and x.get('orientation') == 'horizontal']
            if not chosen:
                raise ValueError('This result has no streamlines')
        elif request.layer and request.layer != 'surface':
            chosen = [_layer(manifest, request.layer)]
            if not chosen[0].get('url') or chosen[0]['kind'] == 'animation':
                raise ValueError(f'{request.layer} cannot be shown in an orbit video')
        field = _field(chosen[0] if chosen else surface, request.field, limits, ('U_mag',) if chosen else ('Cp', 'pressure_pa'))
        actors = [{'path': body, 'coloured': not chosen}]
        for layer in chosen:
            lines = layer['kind'] in ('streamlines', 'lines')
            has = field and any(a['name'] == field['name'] for a in layer.get('arrays', []))
            actors.append({'path': str(case/layer['url']), 'coloured': bool(has), 'colour': [.86, .18, .2],
                           'opacity': 1 if lines or has else .55, 'width': 1.6 if lines else None})
        lift = manifest['reference']['frames']['wind']['lift']
        out.update(actors=actors, axis=lift, caption=plain(chosen[0]['id'].replace('_', ' ')) if len(chosen) == 1 else '')
        out['camera'] = camera or presets['iso']
    out['field'], out['fit'] = field, camera is None
    out['subtitle'] = plain(field['label'] + (f" [{field['unit']}]" if field['unit'] not in (None, '1') else '')) if field else ''
    return out


def read_manifest(run):
    path = config.DATA/'runs'/run['id']/'results/package/manifest.json'
    if run['kind'] != 'solve' or run['status'] != 'completed' or not path.is_file():
        raise ValueError('A video needs a completed solve with its results package')
    return json.loads(path.read_text(encoding='utf-8'))


def title(run):
    return (run.get('spec') or {}).get('name') or 'GustSim result'


def enqueue(run_id, request):
    """Queue a video. The same request returns the video that already exists or is being made."""
    run = db.run(run_id)
    manifest = read_manifest(run)
    plan(request, manifest, config.DATA/'runs'/run_id, title(run))
    settings = request.model_dump(mode='json')
    for job in db.runs(kinds=('video',), parent_id=run_id, limit=500):
        same = job['spec'].get('settings') == settings and job['spec'].get('generated') == manifest.get('generated')
        if same and (job['status'] in ('queued', 'running') or job['status'] == 'completed' and output(run_id, job['id']).is_file()):
            return job
    return db.enqueue({'run_id': run_id, 'settings': settings, 'generated': manifest.get('generated')}, 'video', parent_id=run_id)


def output(run_id, identifier):
    return config.DATA/'runs'/run_id/FOLDER/f'{identifier}.mp4'


def listing(run_id):
    db.run(run_id)
    out = []
    for job in db.runs(compact=True, kinds=('video',), parent_id=run_id, limit=500):
        ready = job['status'] == 'completed' and output(run_id, job['id']).is_file()
        out.append({'id': job['id'], 'kind': job['spec']['settings']['kind'], 'status': job['status'], 'created': job['created'],
                    'url': f'/api/runs/{run_id}/files/{FOLDER}/{job["id"]}.mp4' if ready else None, 'bytes': job['result'].get('bytes'), 'error': job['error'],
                    'settings': job['spec']['settings']})
    return out


def render(executor, identifier, root, frames, count):
    """Frames with pvbatch. As in jobs/package.py, a crash while it exits keeps complete frames,
    and a crash before that is retried once."""
    def progress(_):
        done = sum(1 for _ in frames.glob('*.png'))
        db.merge_result(identifier, {'progress': {'label': f'Rendering frame {min(done + 1, count)} of {count}', 'fraction': .05 + .85*done/count}})
    command = ['pvbatch', '--force-offscreen-rendering', str(Path(__file__).resolve().parents[1]/'videoframes.py'), str(root/'plan.json'), str(frames)]
    for attempt in (1, 2):
        try:
            return executor.run(identifier, command, root, 'video_frames', 3600, monitor=progress)
        except RuntimeError as error:
            if (frames/'frames.json').is_file():
                return None
            if attempt == 2 or not signal_exit(error):
                raise


@register('video')
def video_job(job, executor, root):
    from ..models import VideoRequest
    identifier, run_id = job['id'], job['spec']['run_id']
    run = db.run(run_id)
    work = plan(VideoRequest.model_validate(job['spec']['settings']), read_manifest(run), config.DATA/'runs'/run_id, title(run))
    frames = root/'frames'
    shutil.rmtree(frames, ignore_errors=True)
    frames.mkdir(parents=True)
    write_json(root/'plan.json', work)
    try:
        render(executor, identifier, root, frames, work['frames'])
        db.merge_result(identifier, {'progress': {'label': 'Encoding the video', 'fraction': .92}})
        executor.run(identifier, ['ffmpeg', '-y', '-loglevel', 'warning', '-framerate', str(FPS), '-i', str(frames/'%05d.png'), '-c:v', 'libx264',
                                  '-preset', 'medium', '-crf', '20', '-maxrate', RATES[work['height']], '-bufsize', '24M', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', str(root/'video.mp4')],
                     root, 'video_encode', 1800)
        target = output(run_id, identifier)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(root/'video.mp4'), str(target))
    finally:
        shutil.rmtree(frames, ignore_errors=True)
    db.update(identifier, status='completed', stage='completed',
              result={'run_id': run_id, 'bytes': target.stat().st_size, 'frames': work['frames'], 'fps': FPS, 'width': work['width'], 'height': work['height']})
