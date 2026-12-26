"""A solve on a reviewed mesh carries that mesh's evidence over instead of repeating the checks."""
from gustsim import worker


def mesh_run(tmp_path, *logs):
    source = tmp_path/'mesh'
    (source/'logs').mkdir(parents=True)
    for name in logs:
        (source/'logs'/f'{name}.log').write_text(name)
    (source/'mesh-preview.vtp').write_text('section')
    (source/'mesh-inspection.json').write_text('{}')
    return source


def test_reviewed_mesh_evidence_is_carried_over(tmp_path):
    source, root = mesh_run(tmp_path, *worker.MESH_LOGS), tmp_path/'solve'
    root.mkdir()
    assert worker.carry_mesh_evidence(source, root)
    # Without the meshing log the solve reported its layer coverage as unknown.
    assert {p.stem for p in (root/'logs').iterdir()} == {'meshing', 'check', 'mesh_diagnostics'}
    assert (root/'mesh-preview.vtp').read_text() == 'section' and (root/'mesh-inspection.json').is_file()


def test_incomplete_mesh_evidence_is_checked_again(tmp_path):
    source, root = mesh_run(tmp_path, 'meshing', 'check'), tmp_path/'solve'
    root.mkdir()
    assert not worker.carry_mesh_evidence(source, root)
    assert not list(root.iterdir())


def test_case_export_leaves_out_the_split_copy_of_a_reconstructed_solve():
    import zipfile
    from gustsim import config, db, exports, geometry, validation
    from gustsim.models import Primitive
    spec = validation.defaults(geometry.add_primitive(Primitive(shape='sphere', name='ball', radius=.1))['id'])
    run = db.enqueue(spec.model_dump(mode='json'), 'case')
    root = config.DATA/'runs'/run['id']
    for name in ('100/U', 'processor0/100/U'):
        (root/name).parent.mkdir(parents=True)
        (root/name).write_text('field')
    (root/'simulation.json').write_text('{}')

    def names(status, mode='steady'):
        record = {**db.run(run['id']), 'status': status}
        record['spec'] = {**record['spec'], 'time': {**(record['spec'].get('time') or {}), 'mode': mode}}
        with zipfile.ZipFile(exports.export_run(record, 'case')) as archive:
            return set(archive.namelist())
    assert 'case/100/U' in names('completed') and 'case/processor0/100/U' not in names('completed')
    assert 'case/processor0/100/U' in names('failed')
    assert 'case/processor0/100/U' in names('completed', 'transient')


def test_parts_missing_from_the_mesh_are_reported_with_the_loads():
    lost = {'code': 'mesh_lost_surfaces', 'status': 'review', 'detail': 'propeller'}
    layers = {'code': 'mesh_layers', 'status': 'review', 'detail': 'thin'}
    passed = {'code': 'mesh_budget', 'status': 'pass', 'detail': ''}
    result = {'findings': [], 'numerical_status': 'checks_passed'}
    worker.report_mesh_concerns(result, {'findings': [layers, passed]})
    assert result['findings'] == [layers] and result['numerical_status'] == 'checks_passed'
    worker.report_mesh_concerns(result, {'findings': [lost]})
    assert result['findings'][-1] == lost and result['numerical_status'] == 'review_required'
