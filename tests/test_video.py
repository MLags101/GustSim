"""Result videos: the request is resolved against the packaged result before anything is queued."""
import json

import pytest
from fastapi.testclient import TestClient

from gustsim import api, config, db, geometry, validation
from gustsim.jobs import video
from gustsim.models import Primitive, VideoRequest

CP = {'name': 'Cp', 'association': 'point', 'range': [-2, 1], 'default_range': [-1, 1], 'diverging': True, 'label': 'Pressure coefficient', 'unit': '1', 'colormap': 'cool_to_warm'}
SPEED = {'name': 'U_mag', 'association': 'point', 'range': [0, 30], 'label': 'Velocity magnitude', 'unit': 'm/s', 'colormap': 'rainbow'}
CAMERA = {'position': [3, 0, 0], 'focal_point': [0, 0, 0], 'view_up': [0, 0, 1]}


def manifest(**status):
    base = 'results/package/'
    return {'generated': 1.0, 'status': {'numerical': 'review_required', 'geometry': 'imported', 'physics_maturity': 'core', **status},
            'reference': {'frames': {'wind': {'lift': [0, 0, 1]}}}, 'camera_presets': {'iso': CAMERA, 'left': CAMERA},
            'layers': [{'id': 'surface', 'kind': 'surface', 'url': base+'surface.vtp', 'arrays': [CP]},
                       {'id': 'sections_x', 'kind': 'section_stack', 'arrays': [SPEED, CP],
                        'items': [{'position_m': p, 'url': f'{base}sections/x/{i}.vtp'} for i, p in enumerate((.2, -.1))]},
                       {'id': 'rake_h_0', 'kind': 'streamlines', 'orientation': 'horizontal', 'url': base+'rakes/h_00.vtp', 'arrays': [SPEED]},
                       {'id': 'animation_section', 'kind': 'animation', 'url': base+'animation/section.vtp', 'arrays': [SPEED],
                        'frames': {'array': 'U_mag', 'url': base+'a.f32', 'count': 3, 'times_s': [0, .1, .2], 'range': [1, 20]}}]}


def make(tmp_path, data=None, **request):
    return video.plan(VideoRequest(**request), data or manifest(), tmp_path, 'My $car$')


def test_slices_run_in_order_with_the_fields_own_label_and_range(tmp_path):
    plan = make(tmp_path, kind='slice_sweep', seconds=5)
    assert [i['position_m'] for i in plan['items']] == [-.1, .2] and plan['frames'] == 120
    assert plan['field']['name'] == 'U_mag' and plan['field']['range'] == [0, 30] and plan['subtitle'] == 'Velocity magnitude [m/s]'
    assert plan['title'] == 'My car'
    assert make(tmp_path, kind='slice_sweep', field='Cp', range=(-3, 1))['field']['range'] == [-3, 1]


def test_orbit_colours_the_body_or_the_chosen_layer(tmp_path):
    assert [a['coloured'] for a in make(tmp_path, kind='orbit')['actors']] == [True]
    lines = make(tmp_path, kind='orbit', layer='streamlines')
    assert [a['coloured'] for a in lines['actors']] == [False, True] and lines['field']['name'] == 'U_mag'


def test_animation_uses_the_recorded_times(tmp_path):
    plan = make(tmp_path, kind='animation')
    assert plan['steps'] == 3 and plan['times_s'] == [0, .1, .2] and plan['field']['range'] == [1, 20] and plan['object']


@pytest.mark.parametrize('request_', [{'kind': 'slice_sweep', 'axis': 'y'}, {'kind': 'slice_sweep', 'field': 'yPlus'},
                                      {'kind': 'orbit', 'layer': 'nothing'}, {'kind': 'animation', 'layer': 'surface'}])
def test_a_video_the_result_cannot_show_is_refused(tmp_path, request_):
    with pytest.raises(ValueError):
        make(tmp_path, **request_)


def test_every_frame_carries_the_status_labels(tmp_path):
    text = make(tmp_path, manifest(physics_maturity='experimental', geometry='wrapped', open_surface=True), kind='orbit')['status']
    for words in ('Numerical review required', 'not experimentally validated', 'EXPERIMENTAL', 'Rebuilt geometry', 'Open surface'):
        assert words in text


def test_queueing_listing_and_reuse():
    client = TestClient(api.app)
    spec = validation.defaults(geometry.add_primitive(Primitive(shape='sphere', name='ball', radius=.1))['id'])
    run = db.enqueue(spec.model_dump(mode='json'), 'solve')
    assert client.post(f"/api/runs/{run['id']}/videos", json={'kind': 'orbit'}).status_code >= 400  # nothing solved yet
    db.update(run['id'], status='completed')
    folder = config.DATA/'runs'/run['id']/'results/package'
    folder.mkdir(parents=True)
    (folder/'manifest.json').write_text(json.dumps(manifest()))
    first = client.post(f"/api/runs/{run['id']}/videos", json={'kind': 'orbit'})
    assert first.status_code == 202 and first.json()['kind'] == 'video' and first.json()['lane'] == 'post'
    assert client.post(f"/api/runs/{run['id']}/videos", json={'kind': 'orbit'}).json()['id'] == first.json()['id']
    listed = client.get(f"/api/runs/{run['id']}/videos").json()
    assert listed[0]['url'] is None and listed[0]['settings']['kind'] == 'orbit'
    target = video.output(run['id'], first.json()['id'])
    target.parent.mkdir(parents=True)
    target.write_bytes(b'mp4')
    db.update(first.json()['id'], status='completed')
    url = client.get(f"/api/runs/{run['id']}/videos").json()[0]['url']
    assert client.get(url).content == b'mp4'


@pytest.mark.parametrize('body', [{'kind': 'orbit', 'seconds': 60}, {'kind': 'orbit', 'range': [1, 1]}, {'kind': 'orbit', 'layer': '../x'},
                                  {'kind': 'orbit', 'camera': {**CAMERA, 'view_up': [1, 0, 0]}}])
def test_unusable_requests_are_rejected(body):
    with pytest.raises(ValueError):
        VideoRequest(**body)
