"""Importing messy, large and assembled CAD: nothing is lost silently and no defect is added."""
import json

import numpy as np
import pytest
import trimesh
from fastapi.testclient import TestClient

from gustsim import cadimport, config, db, geometry, surface
from gustsim.api import app
from gustsim.models import Prepare, Primitive

box = trimesh.creation.box


def stl(mesh):
    return mesh.export(file_type='stl')


# --- surface checks -----------------------------------------------------------------------------

def test_fast_grouping_finds_the_same_surfaces(monkeypatch):
    mesh = trimesh.util.concatenate([box(), trimesh.creation.cylinder(1, 3).apply_translation((5, 0, 0)), trimesh.creation.icosphere(2)])
    slow = surface.connected_groups(mesh)
    monkeypatch.setattr(surface, 'SEQUENTIAL_FACES', 0)
    fast = surface.connected_groups(mesh)
    pairs = set(zip(slow.tolist(), fast.tolist()))
    assert len(pairs) == slow.max() + 1 == fast.max() + 1, 'the same partition, possibly numbered differently'


def test_diagnosis_matches_known_defects():
    mesh = box()
    assert surface.diagnose(mesh)['closed'] and surface.diagnose(mesh)['components'] == 1
    mesh.update_faces(np.arange(12) > 1)
    found = surface.diagnose(mesh)
    assert not found['closed'] and found['opening_count'] == 1 and found['open_edges'] == 4
    twice = trimesh.Trimesh(box().vertices, np.vstack([box().faces, box().faces[:1]]), process=False)
    assert surface.diagnose(twice)['duplicate_faces'] == 1


def test_opening_width_separates_a_slit_from_a_round_hole():
    def plate(outline):
        inner = np.column_stack([outline, np.zeros(len(outline))])
        outer = np.column_stack([outline/np.linalg.norm(outline, axis=1)[:, None]*5, np.zeros(len(outline))])
        n = len(outline); ring = np.arange(n); nxt = (ring + 1) % n
        return trimesh.Trimesh(np.vstack([inner, outer]), np.vstack([np.column_stack([ring, nxt, ring + n]), np.column_stack([nxt, nxt + n, ring + n])]), process=False)
    angle = np.linspace(0, 2*np.pi, 64, endpoint=False)
    hole = surface.openings(plate(np.column_stack([np.cos(angle), np.sin(angle)])))[1]
    slit = surface.openings(plate(np.array([(1, .01), (-1, .01), (-1, -.01), (1, -.01)])))[1]
    assert hole['width_m'] == pytest.approx(2, rel=0.01) and hole['size_m'] > 2
    assert slit['width_m'] == pytest.approx(0.04, rel=0.02) and slit['size_m'] > 2


def test_zero_area_triangles_are_removed_without_opening_the_surface():
    vertices = np.array([[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1], [.5, 0, 0]], dtype=float)
    faces = np.array([[0, 2, 4], [4, 2, 1], [0, 4, 1], [0, 1, 3], [0, 3, 2], [1, 2, 3]])
    cleaned, groups, changed = surface.clean(trimesh.Trimesh(vertices, faces, process=False), np.array([0, 0, 1, 2, 3, 4]))
    assert changed and cleaned.is_watertight and cleaned.volume == pytest.approx(1/6)
    assert surface.diagnose(cleaned)['degenerate_faces'] == 0 and len(groups) == len(cleaned.faces)


def test_sewing_joins_hairline_gaps_only():
    loose = box(); loose.unmerge_vertices()
    loose.vertices += np.random.default_rng(0).uniform(-1e-5, 1e-5, loose.vertices.shape)
    assert surface.sew(loose, 1e-4).is_watertight
    apart = trimesh.util.concatenate([box(), box().apply_translation((3, 0, 0))]); apart.update_faces(np.arange(24) > 1)
    assert surface.sew(apart, 1e-4) is None


def test_orient_fixes_twisted_and_inside_out_bodies():
    twisted = box(); twisted.faces[3] = twisted.faces[3][::-1]
    inside_out = box().apply_translation((3, 0, 0)); inside_out.invert()
    fixed = surface.orient(trimesh.util.concatenate([twisted, inside_out]))
    assert fixed.is_winding_consistent and fixed.volume == pytest.approx(2)


# --- mesh files ---------------------------------------------------------------------------------

def test_gltf_is_read_in_metres_with_z_up_and_round_trips():
    tall = box(extents=(1, 2, 3))  # in glTF, Y is up
    g = geometry.import_file('part.glb', trimesh.Scene(tall).export(file_type='glb'))
    np.testing.assert_allclose(g['dimensions'], (1, 3, 2), atol=1e-6)
    again = geometry.import_file('again.glb', geometry.export_revision(g['id'], 'glb').read_bytes())
    np.testing.assert_allclose(again['bounds'], g['bounds'], atol=1e-6)


def test_ply_and_automatic_units():
    g = geometry.import_file('part.ply', box(extents=(100, 50, 20)).export(file_type='ply'))
    np.testing.assert_allclose(g['dimensions'], (.1, .05, .02), atol=1e-9)
    with pytest.raises(ValueError, match='Units'):
        geometry.import_file('part.ply', b'', units='furlong')


def test_one_bad_component_is_named_and_the_rest_is_imported(monkeypatch):
    scene = trimesh.Scene()
    scene.add_geometry(box(), node_name='body')
    scene.add_geometry(trimesh.creation.icosphere(1).apply_translation((3, 0, 0)), node_name='broken')
    clean = surface.clean
    monkeypatch.setattr(surface, 'clean', lambda m, g: (_ for _ in ()).throw(ValueError('damaged triangles')) if len(m.faces) == 80 else clean(m, g))
    g = geometry.import_file('a.glb', scene.export(file_type='glb'))
    assert [p['name'] for p in g['parts']] == ['body']
    assert g['import_report']['skipped'] == [{'name': 'broken', 'reason': 'damaged triangles'}]
    assert 'broken' in g['import_report']['warnings'][0]


def test_a_model_with_too_many_triangles_is_simplified_and_labelled(monkeypatch):
    monkeypatch.setattr(config, 'MAX_TRIANGLES', 5000)
    mesh = trimesh.util.concatenate([trimesh.creation.icosphere(5), box().apply_translation((3, 0, 0))])
    g = geometry.import_file('dense.stl', stl(mesh), units='m')
    assert g['triangles'] <= 5000 and g['geometry_fidelity'] == 'simplified' and g['diagnostics']['closed']
    assert g['diagnostics']['volume_m3'] == pytest.approx(mesh.volume, rel=0.01)
    assert 'simplified' in g['import_report']['warnings'][0]
    child = geometry.prepare(g['id'], Prepare(scale=2))
    assert child['geometry_fidelity'] == 'simplified' and child['simplified'], 'the label follows later revisions'


def test_many_surfaces_are_grouped_and_can_be_split_again(monkeypatch):
    monkeypatch.setattr(cadimport, 'MAX_SURFACES', 10)
    scene = trimesh.Scene()
    for i in range(3):
        scene.add_geometry(box().apply_translation((2*i, 0, 0)), node_name=f'part{i}')
    g = geometry.import_file('a.glb', scene.export(file_type='glb'))
    assert len(g['patches']) == 3 and g['cad_faces_available']
    assert [p['patches'] for p in g['parts']] == [[p['name']] for p in g['patches']]
    chosen = g['parts'][1]
    split = geometry.prepare(g['id'], Prepare(split_parts=[chosen['id']]))
    assert len(split['patches']) == 8 and sorted(p['triangles'] for p in split['patches']) == [2]*6 + [12, 12]
    assert len(split['patch_mapping'][chosen['patches'][0]]) == 6
    assert len(next(p for p in split['parts'] if p['id'] == chosen['id'])['patches']) == 6
    fixed = geometry.prepare(split['id'], Prepare(repair=True))
    assert len(fixed['patches']) == 8 and fixed['cad_faces_available']


def test_component_grouping_keeps_the_faces_for_a_later_split():
    g = geometry.import_file('a.glb', trimesh.Scene(box()).export(file_type='glb'))
    grouped = geometry.prepare(g['id'], Prepare(component_surfaces=True))
    assert len(grouped['patches']) == 1
    assert len(geometry.prepare(grouped['id'], Prepare(split_parts=[grouped['parts'][0]['id']]))['patches']) == 6


def test_loose_bodies_of_an_stl_become_components_when_there_are_many_surfaces(monkeypatch):
    monkeypatch.setattr(cadimport, 'MAX_SURFACES', 10)
    mesh = trimesh.util.concatenate([box().apply_translation((2*i, 0, 0)) for i in range(4)])
    g = geometry.import_file('a.stl', stl(mesh), units='m')
    assert len(g['parts']) == len(g['patches']) == 4


# --- automatic fix ------------------------------------------------------------------------------

def test_automatic_fix_sews_before_it_wraps():
    loose = box(); loose.unmerge_vertices()
    loose.vertices += np.random.default_rng(0).uniform(-1e-5, 1e-5, loose.vertices.shape)
    g = geometry.save(loose, np.zeros(12, int), {0: 'body'}, 'loose.stl', confirmed=True)
    assert not g['diagnostics']['closed']
    fixed = geometry.prepare(g['id'], Prepare(auto=True))
    assert fixed['diagnostics']['closed'] and fixed.get('geometry_fidelity') is None
    assert [s['step'] for s in fixed['auto_fix']] == ['clean', 'sew', 'check']


def test_automatic_fix_wraps_a_small_hole_and_says_so():
    ball = trimesh.creation.icosphere(4, 0.5); ball.update_faces(np.arange(len(ball.faces)) > 1)
    g = geometry.import_file('holed.stl', stl(ball), units='m')
    fixed = geometry.prepare(g['id'], Prepare(auto=True, wrap_resolution=64))
    assert fixed['geometry_fidelity'] == 'wrapped' and fixed['diagnostics']['closed']
    assert [s['step'] for s in fixed['auto_fix']] == ['clean', 'wrap_component', 'check']


def test_automatic_fix_rebuilds_only_the_open_component():
    ball = trimesh.creation.icosphere(4, 0.5); ball.update_faces(np.arange(len(ball.faces)) > 1)
    scene = trimesh.Scene()
    scene.add_geometry(ball, node_name='open'); scene.add_geometry(box().apply_translation((3, 0, 0)), node_name='exact')
    g = geometry.import_file('a.glb', scene.export(file_type='glb'))
    fixed = geometry.prepare(g['id'], Prepare(auto=True, wrap_resolution=64))
    assert fixed['diagnostics']['closed'] and fixed['geometry_fidelity'] == 'wrapped' and fixed['wrap']['components'] == ['open']
    assert 'All other components are the imported CAD' in fixed['wrap']['detail']
    exact = next(p for p in fixed['parts'] if p['name'] == 'exact')['patches']
    assert sum(p['triangles'] for p in fixed['patches'] if p['name'] in exact) == 12
    assert fixed['diagnostics']['volume_m3'] == pytest.approx(1 + 4/3*np.pi*0.125, rel=0.01)


def test_repair_never_opens_a_closed_double_wall():
    pair = trimesh.Trimesh([[0, 0, 0], [1, 0, 0], [0, 1, 0]], [[0, 1, 2], [0, 2, 1]], process=False)
    mesh = trimesh.util.concatenate([box().apply_translation((5, 0, 0)), pair])
    g = geometry.save(mesh, np.zeros(14, int), {0: 'body'}, 'pair.stl', confirmed=True)
    assert geometry.prepare(g['id'], Prepare(repair=True))['diagnostics']['open_edges'] == 0


# --- STEP ---------------------------------------------------------------------------------------

@pytest.fixture
def occ():
    return pytest.importorskip('OCP')


def write_step(path, build):
    from OCP.IFSelect import IFSelect_RetDone
    from OCP.STEPCAFControl import STEPCAFControl_Writer
    from OCP.TCollection import TCollection_ExtendedString
    from OCP.TDocStd import TDocStd_Document
    from OCP.XCAFApp import XCAFApp_Application
    from OCP.XCAFDoc import XCAFDoc_DocumentTool
    document = TDocStd_Document(TCollection_ExtendedString('test'))
    XCAFApp_Application.GetApplication_s().InitDocument(document)
    build(XCAFDoc_DocumentTool.ShapeTool_s(document.Main()))
    writer = STEPCAFControl_Writer(); writer.Transfer(document)
    assert writer.Write(str(path)) == IFSelect_RetDone
    return path


def test_step_instances_share_one_tessellation(occ, tmp_path, monkeypatch):
    from OCP.BRepPrimAPI import BRepPrimAPI_MakeCylinder
    from OCP.gp import gp_Ax1, gp_Dir, gp_Pnt, gp_Trsf, gp_Vec
    from OCP.TopLoc import TopLoc_Location
    def assembly(tool):
        bolt = tool.AddShape(BRepPrimAPI_MakeCylinder(5, 40).Shape(), False)
        top = tool.NewShape()
        for i in range(4):
            move, turn = gp_Trsf(), gp_Trsf()
            move.SetTranslation(gp_Vec(100*i, 0, 0)); turn.SetRotation(gp_Ax1(gp_Pnt(0, 0, 0), gp_Dir(1, 0, 0)), i*0.5)
            tool.AddComponent(top, bolt, TopLoc_Location(move.Multiplied(turn)))
        tool.UpdateAssemblies()
    path = write_step(tmp_path/'bolts.step', assembly)
    calls = []
    original = cadimport.build_definition
    monkeypatch.setattr(cadimport, 'build_definition', lambda *a, **k: calls.append(1) or original(*a, **k))
    g = geometry.import_file('bolts.step', path)
    assert len(calls) == 1 and g['diagnostics']['components'] == 4 and g['diagnostics']['watertight']
    assert g['diagnostics']['volume_m3'] == pytest.approx(4*np.pi*0.005**2*0.04, rel=0.02)
    np.testing.assert_allclose(sorted(p['placement'][0][3] for p in g['parts'] if p['parent_id']), [0, .1, .2, .3], atol=1e-9)


def test_unsewn_step_faces_are_healed_and_reported(occ, tmp_path):
    from OCP.BRep import BRep_Builder
    from OCP.BRepBuilderAPI import BRepBuilderAPI_Copy
    from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
    from OCP.TopAbs import TopAbs_FACE
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopoDS import TopoDS_Compound
    def loose(tool):
        # Six separate faces that only touch, moved apart by a fraction of the sewing tolerance.
        from OCP.gp import gp_Trsf, gp_Vec
        from OCP.TopLoc import TopLoc_Location
        builder, compound = BRep_Builder(), TopoDS_Compound(); builder.MakeCompound(compound)
        faces, i = TopExp_Explorer(BRepPrimAPI_MakeBox(100, 80, 60).Shape(), TopAbs_FACE), 0
        while faces.More():
            shift = gp_Trsf(); shift.SetTranslation(gp_Vec(4e-3*(i % 2), 4e-3*(i % 3), 0))
            builder.Add(compound, BRepBuilderAPI_Copy(faces.Current()).Shape().Moved(TopLoc_Location(shift))); faces.Next(); i += 1
        tool.AddShape(compound, False)
    g = geometry.import_file('loose.step', write_step(tmp_path/'loose.step', loose))
    assert g['diagnostics']['closed'] and g['diagnostics']['volume_m3'] == pytest.approx(0.1*0.08*0.06, rel=1e-3)
    assert g['import_report']['healed'] and 'repaired' in g['import_report']['warnings'][0]


def test_step_over_the_limit_is_tessellated_more_coarsely(occ, tmp_path, monkeypatch):
    from OCP.BRepPrimAPI import BRepPrimAPI_MakeSphere
    path = write_step(tmp_path/'ball.step', lambda tool: tool.AddShape(BRepPrimAPI_MakeSphere(50).Shape(), False))
    fine = geometry.import_file('ball.step', path)
    monkeypatch.setattr(config, 'MAX_TRIANGLES', fine['triangles']//2)
    coarse = geometry.import_file('ball.step', path)
    assert coarse['triangles'] <= fine['triangles']//2 and coarse['diagnostics']['closed']
    assert 'more coarsely' in coarse['import_report']['warnings'][0]


# --- upload, jobs and display -------------------------------------------------------------------

def test_upload_limits_and_binary_scene(monkeypatch):
    with TestClient(app) as client:
        g = client.post('/api/geometry/import', files={'file': ('b.stl', stl(box()))}, data={'units': 'm'}).json()
        data = client.get(f"/api/geometry/{g['id']}/scene.bin").content
        size = int.from_bytes(data[:4], 'little'); header = json.loads(data[4:4 + size])
        points = np.frombuffer(data, '<f4', header['points']*3, 4 + size)
        faces = np.frombuffer(data, '<u4', header['triangles']*3, 4 + size + points.nbytes)
        groups = np.frombuffer(data, '<i4', header['triangles'], 4 + size + points.nbytes + faces.nbytes)
        plain = client.get(f"/api/geometry/{g['id']}/scene").json()
        np.testing.assert_allclose(points.reshape(-1, 3) + header['center'], np.reshape(plain['points'], (-1, 3)), atol=1e-6)
        assert groups.tolist() == plain['groups'] and np.reshape(plain['polys'], (-1, 4))[:, 1:].tolist() == faces.reshape(-1, 3).tolist()
        monkeypatch.setattr(config, 'MAX_UPLOAD', 100)
        assert client.post('/api/geometry/import', files={'file': ('b.stl', stl(box()))}).status_code == 413
        db.heartbeat(lane='cad')
        assert client.post('/api/geometry/import-jobs', files={'file': ('b.stl', stl(box()))}).status_code == 413
        assert client.post('/api/geometry/import', files={'file': ('b.stl', b'')}).status_code == 422
    assert not list((config.DATA/'uploads').glob('*')), 'a refused upload leaves nothing behind'


def test_a_running_cad_job_can_be_cancelled_and_reports_progress(monkeypatch):
    import threading
    import time

    from gustsim import cadworker
    g = geometry.add_primitive(Primitive(shape='sphere'))
    job = db.enqueue({'geometry_id': g['id'], 'request': Prepare(wrap=True, wrap_resolution=1024).model_dump(mode='json')}, 'prepare')
    claimed = db.claim(('cad',))
    threading.Timer(1.0, lambda: db.update(job['id'], cancel=1)).start()
    start = time.monotonic()
    cadworker.process(claimed)
    assert db.run(job['id'])['status'] == 'cancelled' and time.monotonic() - start < 15
    with TestClient(app) as client:
        db.update(job['id'], status='running', stage='wrapping', result={'progress': {'label': 'Wrapping', 'fraction': 0.4}})
        assert client.get(f"/api/jobs/{job['id']}").json()['progress'] == {'percent': 40, 'label': 'Wrapping', 'basis': 'current step'}


def test_flat_openings_are_capped_exactly_instead_of_wrapped():
    """A missing lid or tube end is closed with a flat face; nothing is rebuilt on a grid."""
    scene = trimesh.Scene()
    for name, mesh, x in (('tube', trimesh.creation.cylinder(0.05, 0.3, sections=64), 0), ('box', trimesh.creation.box((0.1, 0.1, 0.1)), 0.6)):
        mesh.update_faces(np.abs(mesh.face_normals[:, 2]) < 0.9 if name == 'tube' else mesh.face_normals[:, 2] < 0.9)
        scene.add_geometry(mesh.apply_translation((x, 0, 0)), node_name=name)
    g = geometry.import_file('open.glb', scene.export(file_type='glb'))
    fixed = geometry.prepare(g['id'], Prepare(auto=True))
    assert fixed['diagnostics']['closed'] and fixed.get('geometry_fidelity') != 'wrapped'
    assert {s['component']: s['openings'] for s in fixed['auto_fix'] if s['step'] == 'cap'} == {'tube': 2, 'box': 1}
    solid = 32*np.sin(2*np.pi/64)*0.05**2*0.3 + 0.1**3
    assert geometry.load(fixed['id'])[0].volume == pytest.approx(solid, rel=1e-6)
    # Every lid belongs to the surface it closes, so no new names appear in the setup.
    assert {p['name'] for p in fixed['patches']} <= {n for names in fixed['patch_mapping'].values() for n in names}


def test_a_tube_wall_without_its_end_ring_is_not_plugged():
    wall = trimesh.creation.annulus(0.04, 0.05, 0.3, sections=48)
    wall.update_faces(wall.face_normals[:, 2] < 0.9)
    steps = []
    piece, _ = geometry.cap_flat_openings(steps)('wall', wall)
    assert piece is wall and not steps
