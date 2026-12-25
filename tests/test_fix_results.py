"""Result, package, estimate, comparison and report fixes. No OpenFOAM runs; field values are prescribed."""
import json
import math
import types

import numpy as np
import pytest
from test_compare_batches import solved_run
from test_results_package import box_case, force_tables, solved  # noqa: F401  (solved is a fixture)

from gustsim import adjoint, atmosphere, compare, db, estimate, forces, insights, manifest, quality, report_pdf, transient
from gustsim.models import Compressible, FreeSurface, TimeControl


def solve_log(case, name, times, residual, converged=False):
    (case/'logs').mkdir(parents=True, exist_ok=True)
    lines = []
    for time in times:
        lines.append(f'Time = {time}\n')
        for field in ('Ux', 'Uy', 'Uz', 'p', 'k', 'omega'):
            lines.append(f'smoothSolver:  Solving for {field}, Initial residual = {residual:g}, Final residual = 1e-12, No Iterations 2')
    if converged:
        lines.append(f'\nSIMPLE solution converged in {times[-1]} iterations\n')
    (case/'logs'/name).write_text('\n'.join(lines))


# ---- numbers and residuals (finding 15) -----------------------------------------------------

def test_non_finite_tokens_are_values_not_missing_columns(tmp_path):
    table = tmp_path/'force.dat'
    table.write_text('# Time total pressure viscous\n299 (1 2 3) (1 2 3) (0 0 0)\n300 (nan nan nan) (-nan inf -inf) (0 0 0)\n')
    rows = quality.numeric_rows(table)
    assert [len(r) for r in rows] == [10, 10]
    assert not np.isfinite(rows[1][1:7]).any() and rows[1][7:] == [0, 0, 0]
    # Words that contain the letters stay words.
    import re
    text = 'DICPCG nanotube_inlet Solving for Uinf, info inflow banana patch_nan 1.5 -2e-3'
    assert re.findall(quality.NUMBER, text) == ['1.5', '-2e-3']
    log = 'Time = 7\n\nGAMG:  Solving for p, Initial residual = nan, Final residual = 1e-3, No Iterations 4\n'
    parsed = quality.parse_log(log)
    assert parsed[0]['field'] == 'p' and math.isnan(parsed[0]['initial'])


def test_a_diverged_load_is_reported_as_missing_not_as_zero(tmp_path):
    _, spec, _ = box_case()
    case = tmp_path/'case'; (case/'results').mkdir(parents=True)
    force_tables(case, spec, rows=300)
    for name in ('force', 'moment'):
        with (case/f'postProcessing/loads/0/{name}.dat').open('a') as f:
            f.write(''.join(f'{i} (nan nan nan) (nan nan nan) (0 0 0)\n' for i in range(301, 401)))
    solve_log(case, 'solve.log', range(1, 401), 1e-3)
    result = quality.analyze(case, spec)
    json.dumps(result, allow_nan=False)
    assert result['numerical_status'] == 'review_required'
    assert result['metrics']['drag_n'] is None and result['metrics']['cd'] is None, 'no zero-filled mean'
    assert result['history'][-1]['force'] == [None, None, None]


def test_residual_convergence_is_judged_on_the_final_stage(tmp_path):
    _, spec, _ = box_case()
    for case, last in ((tmp_path/'stalled', 1e-2), (tmp_path/'good', 1e-9)):
        (case/'results').mkdir(parents=True)
        force_tables(case, spec, rows=300)
        solve_log(case, 'solve_startup.log', range(1, 101), 1e-9, converged=True)
        solve_log(case, 'solve.log', range(101, 301), last)
        result = quality.analyze(case, spec)
        status = {f['code']: f['status'] for f in result['findings']}
        assert result['termination'] != 'residual_control', 'the first-order start converged, not the solution'
        assert (status['residuals'] == 'pass') == (last < 1e-5)
        assert {r['iteration'] for r in result['residuals']} >= {50, 200}, 'the plot keeps both stages'


@pytest.mark.parametrize('content, expected', [({'reason': 'user'}, 'user_stopped'), ({'stage': 'solve'}, 'user_stopped'),
                                               ({'reason': 'time_limit'}, 'time_limit')])
def test_an_early_end_takes_precedence_over_residual_control(tmp_path, content, expected):
    _, spec, _ = box_case()
    (tmp_path/'results').mkdir()
    force_tables(tmp_path, spec, rows=300)
    solve_log(tmp_path, 'solve.log', range(1, 301), 1e-9, converged=True)
    assert quality.analyze(tmp_path, spec)['termination'] == 'residual_control'
    (tmp_path/'results/user_stop.json').write_text(json.dumps(content))
    result = quality.analyze(tmp_path, spec)
    assert result['termination'] == expected
    finding = next(f for f in result['findings'] if f['code'] == 'solver_termination')
    assert finding['status'] != 'pass' and 'averaged over what was solved' in finding['detail']


# ---- time averages over unequal steps (finding 11) ------------------------------------------

def test_transient_means_weight_samples_by_time():
    # 1 s at value 10 in ten steps, then 1 s at value 20 in a thousand steps.
    t = np.concatenate([np.linspace(0.1, 1, 10), 1 + np.linspace(0.001, 1, 1000)])
    y = np.where(t <= 1, 10.0, 20.0)
    mean, std, basis = transient.averaged(t, y, transient.TimeWindow((0, 2)))
    assert mean == pytest.approx(15, rel=0.01) and std == pytest.approx(5, rel=0.01) and basis == 'window_mean'
    assert transient.averaged(t, y, (0, 2))[0] == pytest.approx(y.mean()), 'iterations stay unweighted'


def test_transient_loads_are_time_means_everywhere(tmp_path):
    _, spec, _ = box_case()
    spec.time = TimeControl(mode='transient', duration_s=4.0, frames=20, average_after_fraction=0.5)
    (tmp_path/'results').mkdir()
    (tmp_path/transient.PLAN).write_text(json.dumps(transient.plan(spec, 100)))
    folder = tmp_path/'postProcessing/loads/0'; folder.mkdir(parents=True)
    drag = np.asarray(spec.references.drag_axis)
    # The averaging window is 102-104 s: coarse steps at 10 N, then fine steps at 20 N.
    times = np.concatenate([100 + np.arange(1, 301)*0.01, 103 + np.arange(1, 5001)*0.0002])
    vec = lambda v: ' '.join(f'{x:.12g}' for x in v)
    with (folder/'force.dat').open('w') as f, (folder/'moment.dat').open('w') as m:
        for t in times:
            total = (10 if t <= 103 + 1e-9 else 20)*drag
            f.write(f'{t:.9f} ({vec(total)}) ({vec(total)}) (0 0 0)\n'); m.write(f'{t:.9f} (0 0 0) (0 0 0) (0 0 0)\n')
    stats = transient.analyse(tmp_path, spec)
    assert stats['statistics']['drag_n']['mean'] == pytest.approx(15, rel=0.01)
    (tmp_path/'results/transient.json').write_text(json.dumps(stats))
    wind = forces.breakdown(tmp_path, spec, frontal_area=1.0)['frames']['wind']['total']
    assert wind['force_n']['drag'] == pytest.approx(15, rel=0.01)


# ---- wall shear of compressible runs (finding 6) --------------------------------------------

def package_of(tmp_path, compressible):
    from vtkmodules.util import numpy_support
    from vtkmodules.vtkCommonDataModel import vtkPolyData
    from gustsim.postpackage import Package
    rho = 0.4
    plan = {'pressure': {'convention': 'kinematic', 'rho': rho, 'p_inf_pa': 0, 'raw_units': 'm2/s2'}, 'u_inf': [100, 0, 0],
            'reference_length': 1.0, 'sensitivity_scale': 1000.0}
    if compressible:
        plan.update(pressure={'convention': 'pa_absolute', 'rho': rho, 'p_inf_pa': 101325.0, 'raw_units': 'Pa (absolute)'},
                    compressible={'gamma': 1.4, 'gas_constant': atmosphere.R_AIR, 'pressure_pa': 101325.0, 'temperature_k': 288.15,
                                  'density': rho, 'mach': 0.3, 'speed_of_sound': 340.0})
    package = Package(tmp_path/'case', tmp_path/'out', plan)
    poly = vtkPolyData()
    attributes = poly.GetCellData()
    for name, values in (('wallShearStress', np.array([[-5.0, 0, 0]])), ('faceSensNormalgustsim', np.array([0.25]))):
        array = numpy_support.numpy_to_vtk(values, deep=1); array.SetName(name); attributes.AddArray(array)
    package.derive_surface(attributes)
    return lambda name: numpy_support.vtk_to_numpy(attributes.GetArray(name)).astype(float)


def test_compressible_wall_shear_is_already_in_pascal(tmp_path):
    get = package_of(tmp_path, compressible=True)
    assert get('wall_shear_pa')[0] == pytest.approx([5, 0, 0])
    assert get('Cf')[0] == pytest.approx(5/(0.5*0.4*100**2))


def test_incompressible_wall_shear_is_multiplied_by_density(tmp_path):
    assert package_of(tmp_path, compressible=False)('wall_shear_pa')[0] == pytest.approx([2, 0, 0])


# ---- adjoint units (finding 18) -------------------------------------------------------------

def test_sensitivity_is_scaled_to_newtons_per_cubic_metre(tmp_path):
    assert package_of(tmp_path, compressible=False)('sensitivity')[0] == pytest.approx(250)
    g, spec, _ = box_case()
    plan = manifest.plan(spec, db.geometry(g['id']))
    assert plan['sensitivity_scale'] == pytest.approx(0.5*spec.fluid.density*spec.flow.speed**2*spec.references.area)
    assert manifest.ARRAYS['sensitivity']['unit'] == 'N/m³'


def test_design_estimate_does_not_depend_on_the_number_of_faces():
    _, spec, _ = box_case()
    spec.design.enabled = True

    def faces(n):
        x = (np.arange(n) + 0.5)/n*0.1
        return {'centroid': np.column_stack([x, np.zeros(n), np.zeros(n)]), 'normal': np.tile([0.0, 0, 1], (n, 1)),
                'area': np.full(n, 0.02/n), 'part_index': np.zeros(n), 'Cp': np.zeros(n), 'pressure_pa': np.zeros(n),
                'sensitivity': np.full(n, -100.0)}
    for n in (4, 40):
        # -100 N/m^3 over 0.02 m^2, moved 1 mm: -0.002 N.
        summary = adjoint.summarise(faces(n), spec)['summary']
        assert summary['inward_delta_n_per_mm'] == pytest.approx(-0.002) and summary['min_n_per_m3'] == -100
        advice = next(i for i in insights.generate(faces(n), spec)['insights'] if i['rule'] == 'design_advice_v1')
        assert advice['evidence']['delta_n_per_mm']['value'] == pytest.approx(-0.002)


# ---- decimated surfaces and parts (findings 12, 14) -----------------------------------------

def test_decimated_surface_keeps_part_and_face_data(solved, monkeypatch):  # noqa: F811
    import vtk
    from vtk.util.numpy_support import vtk_to_numpy
    from gustsim import postpackage
    from gustsim.jobs import package as package_job
    g, spec, run, case = solved
    monkeypatch.setattr(postpackage, 'SURFACE_BUDGET_TRIANGLES', 100)
    out = package_job.build(run['id'], in_process=True)
    layer = next(l for l in out['layers'] if l['id'] == 'surface')
    reader = vtk.vtkXMLPolyDataReader(); reader.SetFileName(str(case/layer['url'])); reader.Update()
    surface = reader.GetOutput()
    faces = np.load(case/'results/package/surface/object_faces.npz')
    assert 0 < surface.GetNumberOfCells() < len(faces['area']), 'the surface was decimated'
    cells = surface.GetCellData()
    names = {cells.GetArrayName(i) for i in range(cells.GetNumberOfArrays())}
    assert {'part_index', 'patch_index', 'Cp'} <= names, names
    # Every triangle carries the patch of the side of the box it lies on.
    points = vtk_to_numpy(surface.GetPoints().GetData())
    centres = points[vtk_to_numpy(surface.GetPolys().GetConnectivityArray()).reshape(-1, 3)].mean(axis=1)
    patches = vtk_to_numpy(cells.GetArray('patch_index'))
    for centre, patch in zip(centres, patches):
        same = faces['centroid'][faces['patch_index'] == patch]
        assert np.abs(same - centre).max(axis=0).min() < 1e-6, 'centre lies in the plane of its patch'


def test_surfaces_outside_every_part_get_their_own_index():
    meta = {'patches': [{'name': n} for n in ('a', 'b', 'c', 'loose')]}
    parts = [{'id': str(i), 'name': n, 'patches': [n]} for i, n in enumerate(('a', 'b', 'c'))]
    original = manifest.leaf_parts
    try:
        manifest.leaf_parts = lambda _: parts
        # Part 'a' has no surface in the results, so the kept indices are 1 and 2.
        table, of = manifest.part_table(meta, ['b', 'c', 'loose'])
    finally:
        manifest.leaf_parts = original
    indices = [p['index'] for p in table]
    assert len(set(indices)) == 3 and of['b'] == 1 and of['c'] == 2 and of['loose'] not in (1, 2)


def test_equally_named_parts_keep_their_own_loads():
    _, spec, _ = box_case()
    n = 40
    x = np.concatenate([np.linspace(0, 0.4, n), np.linspace(5, 5.4, n)])
    faces = {'centroid': np.column_stack([x, np.zeros(2*n), np.zeros(2*n)]), 'normal': np.tile([0.0, 0, 1], (2*n, 1)),
             'area': np.full(2*n, 0.01), 'part_index': np.repeat([0, 1], n), 'Cp': np.zeros(2*n), 'pressure_pa': np.zeros(2*n)}
    part = lambda group, share: {'name': 'Wheel', 'group': group, 'share_of_drag': share, 'wind': {'drag_n': 10*share, 'pressure_drag_n': 9*share, 'viscous_drag_n': share}}
    found = insights.generate(faces, spec, forces={'parts': [part('part_0', 0.7), part('part_1', 0.3)]}, part_names={0: 'Wheel', 1: 'Wheel'})
    ranked = [i for i in found['insights'] if i['rule'] == 'part_ranking_v1']
    assert len(ranked) == 2
    first = next(i for i in ranked if i['evidence']['share_of_drag']['value'] == 0.7)
    assert first['anchor']['point'][0] < 1, 'the larger load points at the first wheel'


# ---- comparison ------------------------------------------------------------------------------

def test_comparison_survives_a_run_without_force_tables():
    a, case = solved_run(10.0, 'no loads')
    b, _ = solved_run(12.0, 'complete')
    (case/'results/forces.json').unlink()
    body = compare.compare([a['id'], b['id']])
    assert len(body['rows']) == 2 and body['rows'][0]['values']


def test_wind_axes_that_turn_with_the_flow_are_the_same_references():
    _, spec, _ = box_case()
    base = spec.model_dump(mode='json')

    def turned(degrees, axes):
        data = json.loads(json.dumps(base))
        data['flow']['alpha_deg'] += degrees
        if axes:
            velocity = np.asarray(type(spec.flow).model_validate(data['flow']).velocity())
            data['references']['drag_axis'] = (velocity/np.linalg.norm(velocity)).tolist()
            lift = np.asarray(base['references']['lift_axis'], float)
            lift = lift - lift@velocity*velocity/(velocity@velocity)
            data['references']['lift_axis'] = (lift/np.linalg.norm(lift)).tolist()
        return data
    assert compare.same_references(base, turned(5, True))
    assert not compare.same_references(base, turned(5, True) | {'references': {**turned(5, True)['references'], 'area': 9}})
    assert compare.same_references(base, turned(5, False)), 'equal axes are equal references'
    assert not compare.same_references(turned(5, False), turned(5, True)), 'one set of axes did not follow the flow'


# ---- estimates (finding 2 support) ----------------------------------------------------------

def transonic(spec, regime='transonic', speed=250.0):
    spec = spec.model_copy(deep=True)
    spec.flow.speed = speed
    spec.compressible = Compressible(regime=regime, altitude_m=0)
    spec.fluid = spec.compressible.fluid(spec.fluid.dynamic_viscosity)
    return spec


def test_only_steady_incompressible_solves_calibrate_the_estimate():
    _, spec, _ = box_case()
    marching = spec.model_copy(deep=True); marching.time.mode = 'transient'
    for other in (transonic(spec, 'supersonic', 700), marching):
        for _ in range(3):
            estimate.record_solve(other, 1e6, 0.02, 3600)
    assert estimate.seconds_per_cell_iteration(spec.flow.turbulence)[1] is False
    assert estimate.expected_iterations(spec) >= 1
    for _ in range(3):
        estimate.record_solve(spec, 1e6, 500, 3600)
    assert estimate.seconds_per_cell_iteration(spec.flow.turbulence)[1] is True


def test_supersonic_time_comes_from_time_steps():
    _, spec, _ = box_case()
    fast = transonic(spec, 'supersonic', 700)
    now = estimate.estimate(fast)['current']
    assert now['time_steps'] and now['time_steps'] > 100
    finer = fast.model_copy(deep=True); finer.compressible.max_courant = fast.compressible.max_courant/2
    halved = estimate.estimate(finer)['current']
    assert halved['time_steps'] == pytest.approx(2*now['time_steps'], rel=0.01)
    assert halved['runtime_min']['solve'] > now['runtime_min']['solve']


# ---- report (finding 16) --------------------------------------------------------------------

def test_report_names_the_solver_that_ran():
    _, spec, _ = box_case()
    text = report_pdf.solver_text
    assert 'simpleFoam' in text(spec) and 'pimpleFoam' not in text(spec)
    assert 'rhoSimpleFoam' in text(transonic(spec)) and 'rhoCentralFoam' in text(transonic(spec, 'supersonic', 700))
    water = spec.model_copy(deep=True); water.free_surface = FreeSurface(waterline_z=0.5)
    assert 'interFoam' in text(water)
    marching = spec.model_copy(deep=True); marching.time.mode = 'transient'
    assert 'simpleFoam, then pimpleFoam' in text(marching)
    marching.time.sliding_mesh = True
    assert 'simpleFoam, then' not in text(marching) and 'sliding' in text(marching)


def test_report_tolerates_missing_forces():
    _, spec, _ = box_case()
    empty = {'drag': None, 'side': None, 'lift': None, 'x': None, 'y': None, 'z': None}
    block = {'total': {'pressure_n': empty, 'viscous_n': empty, 'force_n': empty}}
    seen = []
    page = types.SimpleNamespace(spec=spec, transient=None, table=lambda figure, rect, rows, *a: seen.extend(rows), paragraph=lambda *a, **k: 0,
                                 forces={'frames': {'wind': block, 'object': block}, 'averaging': {'start': 1, 'end': 2, 'basis': 'trailing_mean'},
                                         'coefficients': dict.fromkeys(('cd', 'cda_m2', 'cl', 'cl_front', 'cl_rear', 'l_over_d')),
                                         'reference': {'area_m2': 1.0, 'dynamic_pressure_pa': 1.0}})
    report_pdf.Report.performance(page, None)
    assert seen[0] == ['Drag (Fx)', '—', '—', '—', '—']
