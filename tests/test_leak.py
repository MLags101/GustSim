"""Openings in the surface and the leak check on the finished mesh."""
import numpy as np
import pytest
import trimesh

import foamcase
from gustsim import exports, geometry, leak, manifest, report_pdf, surface, validation, workflow

box = trimesh.creation.box


def holed_ball(remove=2):
    ball = trimesh.creation.icosphere(4, 0.5)
    ball.update_faces(np.arange(len(ball.faces)) >= remove)
    return ball


def test_winding_number_tells_inside_from_outside_through_a_hole():
    points = np.array([[0, 0, 0], [0.3, 0.1, 0], [2, 0, 0], [0, 0.9, 0]])
    np.testing.assert_allclose(leak.winding(points, trimesh.creation.icosphere(3, 0.5).triangles), [1, 1, 0, 0], atol=1e-9)
    np.testing.assert_allclose(leak.winding(points, holed_ball().triangles), [1, 1, 0, 0], atol=0.05)


def test_probes_lie_inside_open_bodies_and_ignore_sheets_and_closed_parts():
    sheet = trimesh.Trimesh([[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]], [[0, 1, 2], [0, 2, 3]], process=False)
    scene = trimesh.Scene()
    for name, mesh, x in (('closed', box(), -3), ('ball', holed_ball(), 0), ('sheet', sheet, 3)):
        scene.add_geometry(mesh.copy().apply_translation((x, 0, 0)), node_name=name)
    g = geometry.import_file('a.glb', scene.export(file_type='glb'))
    mesh, groups = geometry.load(g['id'])
    found = dict(leak.probes(mesh, groups, g, 0.05))
    assert set(found) == {'ball', 'sheet'} and len(found['sheet']) == 0
    assert len(found['ball']) > 20 and np.linalg.norm(found['ball'], axis=1).max() < 0.5 - 0.07


def test_leak_is_found_in_the_actual_mesh_cells(tmp_path):
    # Fluid everywhere except a block at x 1.5-2.5, y and z 0.5-1.5.
    foamcase.build(tmp_path, cells=(16, 8, 8), fields=False)
    (tmp_path/'gustsim.foam').touch()
    dataset = leak.internal_mesh(tmp_path)
    solid, fluid = np.array([[2, 1, 1], [1.7, 0.7, 1.3]]), np.array([[0.4, 1, 1], [3.3, 0.3, 1.7]])
    contains = lambda points: leak.in_mesh(dataset, points)
    assert not contains(solid).any() and contains(fluid).all()
    assert leak.judge([('block', solid)], contains, 'as_is')['status'] == 'pass'
    leaked = leak.judge([('block', np.vstack([solid, fluid]))], contains, 'as_is')
    assert leaked['status'] == 'fail' and 'block' in leaked['detail'] and leaked['components'][0]['in_fluid'] == 2
    assert leak.judge([('duct', fluid)], contains, 'flow_through')['status'] == 'review'
    assert leak.judge([('sheet', np.zeros((0, 3)))], contains, 'as_is')['status'] == 'review'


def test_surface_openings_are_reported_widest_first():
    mesh = trimesh.util.concatenate([holed_ball(2), holed_ball(40).apply_translation((2, 0, 0))])
    widths = [o['width_m'] for o in surface.diagnose(mesh)['openings']]
    assert widths == sorted(widths, reverse=True) and len(widths) >= 2


def open_ball(remove):
    """A sphere of 1 m with `remove` triangles missing, imported as CAD."""
    return geometry.import_file('ball.stl', holed_ball(remove).export(file_type='stl'), units='m')


def configured(meta, **mesh):
    spec = validation.defaults(meta['id'])
    spec.schema_version = 2
    for key, value in mesh.items():
        setattr(spec.mesh, key, value)
    return spec


def test_openings_are_graded_against_the_surface_cell():
    meta = open_ball(2)
    width = meta['diagnostics']['openings'][0]['width_m']
    coarse, fine = configured(meta, base_cells=24, surface_level=1, body_level=0), configured(meta, base_cells=60, surface_level=5)
    assert validation.layer_plan(fine)['surface_cell_m'] < width < validation.layer_plan(coarse)['surface_cell_m']
    report = validation.validate(coarse)
    assert report['valid'] and report['geometry_ready'], report['errors']
    assert next(f for f in report['findings'] if f['code'] == 'closed_surface')['status'] == 'review'
    refused = validation.validate(fine)
    assert not refused['valid'] and not refused['geometry_ready'] and 'as it is' in ' '.join(refused['errors'])
    fine.mesh.open_surfaces = 'as_is'
    assert validation.validate(fine)['valid']
    fine.domain.fluid_point = (0.05, 0.02, 0.01)
    assert any('inside the solid' in e for e in validation.validate(fine)['errors'])


def test_first_version_and_internal_configurations_still_need_a_closed_surface():
    spec = configured(open_ball(2), base_cells=24, surface_level=1, body_level=0)
    spec.schema_version = 1
    assert not validation.validate(spec)['valid']
    spec.schema_version, spec.mode = 2, 'internal'
    assert not validation.validate(spec)['valid']


def test_open_surface_choice_keeps_older_identities_and_is_labelled():
    meta = open_ball(2)
    spec = configured(meta)
    old = spec.model_dump(mode='json')
    old['mesh'].pop('open_surfaces')
    assert workflow.identity(old) == workflow.identity(spec) and workflow.mesh_identity(old) == workflow.mesh_identity(spec)
    chosen = spec.model_copy(deep=True)
    chosen.mesh.open_surfaces = 'as_is'
    assert workflow.identity(chosen) != workflow.identity(spec) and workflow.mesh_identity(chosen) != workflow.mesh_identity(spec)
    run = {'id': 'a', 'status': 'completed', 'spec': chosen.model_dump(mode='json'), 'result': {'mesh_summary': {'leak_check': {'status': 'pass'}}}}
    assert manifest.status_block(run, chosen, meta)['open_surface'] is True
    record = exports.geometry_provenance(run)
    assert record['open_surface']['leak_check'] == 'pass' and 'openings' in record['caveat']
    assert 'leak check: pass' in report_pdf.geometry_text(chosen, meta, run['result'])


def test_openings_name_the_surfaces_around_them():
    meta = open_ball(2)
    opening = meta['diagnostics']['openings'][0]
    assert opening['patches'] == [meta['patches'][0]['name']] and 'vertex' not in opening


def test_surfaces_are_sorted_into_present_covered_and_lost():
    # Fluid outside a solid ball of 0.5 m. One patch is on the ball, one inside it, one in the flow.
    ball, inner, blade = trimesh.creation.icosphere(4, 0.5), trimesh.creation.icosphere(3, 0.2), box((0.4, 0.4, 0.001)).apply_translation((2, 0, 0))
    mesh = trimesh.util.concatenate([ball, inner, blade])
    groups = np.repeat([0, 1, 2], [len(ball.faces), len(inner.faces), len(blade.faces)])
    patches = [{'name': name, 'group': i} for i, name in enumerate(('ball', 'inner', 'blade'))]
    states = leak.surface_states(mesh, groups, patches, lambda points: np.linalg.norm(points, axis=1) > 0.5, 0.1)
    assert states['ball']['fluid'] > 0.95 and states['ball']['lost'] < 0.05
    assert states['inner'] == {'fluid': 0.0, 'lost': 0.0}
    assert states['blade'] == {'fluid': 1.0, 'lost': 1.0}
