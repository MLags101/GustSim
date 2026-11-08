"""Compressible air (experimental): free-stream state, validation, compiled cases. No OpenFOAM runs."""
import math

import pytest

from gustsim import atmosphere, capabilities, foam, geometry, pressure, presets, validation, workflow
from gustsim.models import Compressible, PresetRequest, Primitive, SimulationSpec


def body():
    return geometry.add_primitive(Primitive(shape='sphere', name='body', radius=0.1))


def patches(created):
    return [p['name'] for p in created['patches']]


def preset(regime, **extra):
    created = body()
    request = PresetRequest(geometry_id=created['id'], kind='aerodynamics', patches=patches(created), regime=regime, **extra)
    out = presets.generate(request)
    spec = SimulationSpec.model_validate(out['spec'])
    spec.use_case.confirmed = True
    return SimulationSpec.model_validate(spec.model_dump()), out


@pytest.mark.parametrize('altitude, p, t', [(0, 101325.0, 288.15), (11000, 22632.06, 216.65), (20000, 5474.889, 216.65),
                                            (5000, 54019.9, 255.65), (32000, 868.0187, 228.65)])
def test_isa_matches_the_1976_standard_atmosphere(altitude, p, t):
    pressure_pa, temperature_k = atmosphere.isa(altitude)
    assert pressure_pa == pytest.approx(p, rel=2e-4) and temperature_k == pytest.approx(t, abs=1e-6)


def test_free_stream_state_is_one_consistent_perfect_gas():
    free = Compressible(altitude_m=0).state()
    assert free['density'] == pytest.approx(1.2250, rel=1e-4)
    assert free['speed_of_sound'] == pytest.approx(340.29, rel=1e-4)
    assert free['dynamic_viscosity'] == pytest.approx(1.7894e-5, rel=2e-3)
    hot = Compressible(temperature_k=400).state()
    # Slipstream kept rho = 1.225 whatever the temperature; here it follows p / (R T).
    assert hot['density'] == pytest.approx(101325/(atmosphere.R_AIR*400))


def test_spec_copies_the_free_stream_into_the_fluid():
    spec, _ = preset('transonic', mach=0.8, altitude_m=11000)
    a = math.sqrt(1.4*atmosphere.R_AIR*216.65)
    assert spec.fluid.speed_of_sound == pytest.approx(a) and spec.mach() == pytest.approx(0.8)
    assert spec.fluid.density == pytest.approx(22632.06/(atmosphere.R_AIR*216.65), rel=2e-4)
    assert spec.compressible.pressure_pa == pytest.approx(22632.06, rel=2e-4)
    again = SimulationSpec.model_validate(spec.model_dump(mode='json'))
    assert again.fluid == spec.fluid and workflow.identity(again) == workflow.identity(spec)


def test_validation_by_regime():
    spec, out = preset('transonic', mach=0.8)
    report = validation.validate(spec)
    assert report['valid'], report['errors']
    assert report['physics_maturity'] == 'experimental' and 'compressible_transonic' in report['experimental_features']
    assert any(f['code'] == 'experimental_physics' and f['status'] == 'review' for f in report['findings'])
    supersonic, _ = preset('supersonic', mach=2.0)
    assert validation.validate(supersonic)['valid']
    low = supersonic.model_copy(deep=True)
    low.flow.speed = 1.0*low.fluid.speed_of_sound
    assert any('Supersonic needs Mach 1.05' in e for e in validation.validate(low)['errors'])
    fast = spec.model_copy(deep=True)
    fast.flow.speed = 1.3*fast.fluid.speed_of_sound
    assert any('beyond the transonic regime' in e for e in validation.validate(fast)['errors'])
    plain = spec.model_copy(deep=True)
    plain.compressible = None
    plain = SimulationSpec.model_validate(plain.model_dump())
    assert any('use the transonic or supersonic regime' in e for e in validation.validate(plain)['errors'])


def test_compressible_rejects_water_rotors_and_early_stop_when_supersonic():
    created = body()
    with pytest.raises(ValueError, match='for air'):
        presets.generate(PresetRequest(geometry_id=created['id'], kind='aerodynamics', patches=patches(created), regime='transonic', fluid='water'))
    supersonic, _ = preset('supersonic', mach=2.0)
    supersonic.convergence.enabled = True
    assert any('Early stopping is not available' in e for e in validation.validate(supersonic)['errors'])
    with pytest.raises(ValueError, match='inviscid'):
        SimulationSpec.model_validate({**supersonic.model_dump(), 'compressible': {**supersonic.compressible.model_dump(), 'inviscid': True}})


def test_transonic_case_dictionaries(tmp_path):
    spec, _ = preset('transonic', mach=0.8, tier='basic')
    case = foam.compile_case(spec, tmp_path)
    thermo = (case/'constant/thermophysicalProperties').read_text()
    assert 'hePsiThermo' in thermo and 'perfectGas' in thermo and 'energy sensibleEnthalpy' in thermo and 'transport sutherland' in thermo
    assert not (case/'constant/transportProperties').exists()
    p = (case/'0/p').read_text()
    assert 'dimensions [1 -1 -2 0 0 0 0]' in p and 'internalField uniform 101325' in p and 'freestreamPressure' in p
    t = (case/'0/T').read_text()
    assert 'inletOutlet' in t and 'internalField uniform 288.15' in t
    assert 'freestreamVelocity' in (case/'0/U').read_text() and 'value uniform (0 0 0);' in (case/'0/U').read_text()
    assert 'compressible::alphatWallFunction' in (case/'0/alphat').read_text()
    solution = (case/'system/fvSolution').read_text()
    assert 'transonic yes' in solution and 'pMinFactor 0.1' in solution and 'rho 0.05' in solution
    assert 'div(phid,p)' in (case/'system/fvSchemes').read_text()
    control = (case/'system/controlDict').read_text()
    assert 'application rhoSimpleFoam;' in control
    assert f'rho rho; rhoInf {spec.fluid.density!r}; pRef 101325.0;' in control
    assert 'pInf 101325.0' in control and 'totalPressureCoefficient' not in control
    assert 'fields (U p h k omega)' in control
    assert 'limitT { type limitTemperature; active yes; selectionMode all; min 86.445; max 864.45; }' in (case/'constant/fvOptions').read_text()


def test_supersonic_case_marches_in_time_with_a_shock_cone(tmp_path):
    spec, _ = preset('supersonic', mach=2.0, tier='basic')
    case = foam.compile_case(spec, tmp_path)
    assert 'energy sensibleInternalEnergy' in (case/'constant/thermophysicalProperties').read_text()
    schemes = (case/'system/fvSchemes').read_text()
    assert 'fluxScheme Kurganov;' in schemes and 'reconstruct(U) upwind' in schemes
    control = (case/'system/controlDict').read_text()
    assert 'application rhoCentralFoam;' in control and 'adjustTimeStep yes; maxCo 0.4;' in control
    assert 'writeControl adjustableRunTime' in control
    # Travel along +X: the free stream flows towards -X, so it enters through the x-max face
    # (named `outlet` in the tunnel block) and every other face extrapolates.
    p = (case/'0/p').read_text()
    assert 'outlet { type fixedValue; value uniform 101325.0; }' in p and 'inlet { type zeroGradient; }' in p
    assert 'outlet { type fixedValue; value uniform 288.15; }' in (case/'0/T').read_text()
    snappy = (case/'system/snappyHexMeshDict').read_text()
    assert 'shockCone { type searchableCone;' in snappy and 'shockCone { mode inside;' in snappy
    assert 'fields (U e)' in control or 'fields (U e k omega)' in control


def test_supersonic_reconstruction_is_first_order_unless_asked(tmp_path):
    spec, _ = preset('supersonic', mach=2.0, tier='basic')
    case = foam.compile_case(spec, tmp_path/'upwind')
    assert 'internalField uniform (0 0 0);' not in (case/'0/U').read_text()
    assert 'reconstruct(U) upwind;' in (case/'system/fvSchemes').read_text()
    second = SimulationSpec.model_validate({**spec.model_dump(), 'compressible': {**spec.compressible.model_dump(), 'reconstruction': 'vanLeer'}})
    case = foam.compile_case(second, tmp_path/'vanleer')
    assert 'reconstruct(U) vanLeerV;' in (case/'system/fvSchemes').read_text()


def test_supersonic_domain_is_compact_and_follows_the_mach_angle():
    lo, hi = (-0.1, -0.1, -0.1), (0.1, 0.1, 0.1)
    minimum, maximum = presets_domain = __import__('gustsim.foam_compressible', fromlist=['x']).supersonic_domain((lo, hi), (1, 0, 0), 2.0, 0.2)
    assert minimum[0] == pytest.approx(-0.1 - 0.2) and maximum[0] == pytest.approx(0.1 + 0.6)
    half = maximum[1]
    assert half >= 0.45*4*0.2*math.tan(math.asin(0.5)) - 1e-9


def test_pressure_convention_and_capability_labels():
    spec, _ = preset('transonic', mach=0.8)
    conv = pressure.convention(spec)
    assert conv['convention'] == 'pa_absolute' and conv['p_inf_pa'] == pytest.approx(101325)
    assert conv['rho'] == pytest.approx(spec.fluid.density)
    assert capabilities.capabilities_used(spec)[0] == 'compressible_transonic'
    assert capabilities.CAPABILITIES['compressible_supersonic']['maturity'] == 'experimental'


def test_results_package_derives_mach_total_pressure_and_gauge_pressure(tmp_path):
    import numpy as np
    from vtkmodules.util import numpy_support
    from vtkmodules.vtkCommonDataModel import vtkPolyData
    from gustsim.postpackage import Package
    gamma, gas, t_inf, p_inf, mach_inf = 1.4, atmosphere.R_AIR, 288.15, 101325.0, 2.0
    a_inf = math.sqrt(gamma*gas*t_inf)
    rho_inf = p_inf/(gas*t_inf)
    plan = {'pressure': {'convention': 'pa_absolute', 'rho': rho_inf, 'p_inf_pa': p_inf, 'raw_units': 'Pa (absolute)'},
            'u_inf': [mach_inf*a_inf, 0, 0], 'reference_length': 0.2,
            'compressible': {'gamma': gamma, 'gas_constant': gas, 'pressure_pa': p_inf, 'temperature_k': t_inf, 'density': rho_inf,
                             'mach': mach_inf, 'speed_of_sound': a_inf}}
    package = Package(tmp_path/'case', tmp_path/'out', plan)
    poly = vtkPolyData()
    attributes = poly.GetPointData()
    # Free stream, and the state behind a normal shock at Mach 2 (p2/p1 = 4.5, T2/T1 = 1.6875, M2 = 0.5774).
    u = np.array([[mach_inf*a_inf, 0, 0], [0.57735*math.sqrt(gamma*gas*t_inf*1.6875), 0, 0]])
    for name, values in (('U', u), ('p', np.array([p_inf, 4.5*p_inf])), ('T', np.array([t_inf, 1.6875*t_inf]))):
        array = numpy_support.numpy_to_vtk(np.ascontiguousarray(values, dtype=float), deep=1)
        array.SetName(name)
        attributes.AddArray(array)
    package.derive_volume(attributes)
    get = lambda name: numpy_support.vtk_to_numpy(attributes.GetArray(name)).astype(float)
    assert get('Ma') == pytest.approx([2.0, 0.57735], rel=1e-4)
    assert get('pressure_pa') == pytest.approx([0.0, 3.5*p_inf], rel=1e-5)
    assert get('Cp')[0] == pytest.approx(0.0, abs=1e-9)
    assert get('rho')[0] == pytest.approx(rho_inf, rel=1e-6)
    # The normal shock at Mach 2 keeps 72.09 % of the total pressure.
    assert get('p0_ratio') == pytest.approx([1.0, 0.7209], rel=2e-3)
    assert attributes.GetArray('Cpt') is None


def test_shock_references_match_published_values():
    from gustsim import benchmarks
    # NACA 1135 charts / Anderson, Modern Compressible Flow.
    assert benchmarks.oblique_shock_angle(5.0, 15.0) == pytest.approx(24.32, abs=0.02)
    assert benchmarks.oblique_shock_angle(2.0, 10.0) == pytest.approx(39.31, abs=0.02)
    assert benchmarks.conical_shock_angle(2.0, 15.0) == pytest.approx(33.91, abs=0.05)
    # A very slender cone's shock tends to the Mach angle, asin(1/M) = 30 degrees at Mach 2.
    assert benchmarks.conical_shock_angle(2.0, 0.5) == pytest.approx(30.0, abs=0.1)
    # At equal deflection a cone's shock is weaker (closer to the Mach angle) than a wedge's.
    assert benchmarks.conical_shock_angle(3.0, 20.0) < benchmarks.oblique_shock_angle(3.0, 20.0)
    with pytest.raises(ValueError, match='detaches'):
        benchmarks.oblique_shock_angle(1.5, 30.0)


def test_shock_angle_is_measured_from_the_outermost_compression():
    import numpy as np
    from gustsim import benchmarks
    beta = math.radians(33.91)
    x, r = np.meshgrid(np.linspace(0.01, 1, 60), np.linspace(0, 1, 200))
    density = np.where(r < x*math.tan(beta), 1.6, 1.0)
    assert benchmarks.shock_angle_from_samples(x.ravel(), r.ravel(), density.ravel(), 1.0) == pytest.approx(33.91, abs=0.5)


def test_compressible_gate_evaluators():
    from gustsim import benchmarks
    passed = benchmarks.evaluate({'benchmark': 'oblique_shock_wedge', 'gate': 'oblique_shock_wedge', 'mach': 5, 'wedge_deg': 15, 'shock_angle_deg': 24.54})
    assert passed['passed'] and passed['normalized_errors']['shock_angle'] == pytest.approx(0.009, abs=0.001)
    cone = benchmarks.evaluate({'benchmark': 'conical_shock_cone', 'mach': 2, 'cone_half_angle_deg': 15, 'shock_angle_deg': 32.72})
    assert cone['passed']  # Slipstream's published cone (-3.5 %) is inside the 4 % gate
    trend = benchmarks.evaluate({'benchmark': 'prandtl_glauert_trend', 'points': [
        {'mach': 0.2, 'cl': 0.22}, {'mach': 0.4, 'cl': 0.22*math.sqrt(1-0.04)/math.sqrt(1-0.16)}, {'mach': 0.6, 'cl': 0.30}]})
    assert not trend['passed'] and trend['normalized_errors']['M=0.4 cl'] == pytest.approx(0, abs=1e-12)
    low = benchmarks.evaluate({'benchmark': 'low_mach_consistency', 'incompressible': {'cd': 0.100}, 'compressible': {'cd': 0.1015}})
    assert low['passed']


def test_mesh_identity_follows_the_supersonic_mach_number():
    spec, _ = preset('supersonic', mach=2.0)
    faster = spec.model_copy(deep=True)
    faster.flow.speed *= 1.5
    assert workflow.mesh_identity(spec) != workflow.mesh_identity(faster)
    transonic, _ = preset('transonic', mach=0.7)
    quicker = transonic.model_copy(deep=True)
    quicker.flow.speed *= 1.1
    assert workflow.mesh_identity(transonic) == workflow.mesh_identity(quicker)


def test_transonic_rotor_compiles_mrf_with_rhosimplefoam(tmp_path):
    created = body()
    request = PresetRequest(geometry_id=created['id'], kind='propeller', patches=patches(created), rpm=-20000,
                            regime='transonic', mach=0.3, altitude_m=0)
    spec = SimulationSpec.model_validate(presets.generate(request)['spec'])
    spec.use_case.confirmed = True
    report = validation.validate(spec)
    assert report['valid'], report['errors']
    assert 'compressible_mrf' in report['experimental_features']
    assert any('Blade-tip Mach' in w for w in report['warnings'])
    # Inflow 0.3 a plus a 0.1 m tip at 20 000 rpm (209 m/s) gives a tip Mach near 0.92.
    assert report['estimated_mach'] == pytest.approx(0.3 + 2*math.pi*20000/60*spec.rotation.blade_radius/spec.fluid.speed_of_sound, rel=1e-6)
    case = foam.compile_case(spec, tmp_path)
    assert (case/'constant/MRFProperties').is_file()
    assert 'application rhoSimpleFoam;' in (case/'system/controlDict').read_text()
    hover = spec.model_copy(deep=True)
    hover.flow.speed = 0
    assert any('small axial inflow' in e for e in validation.validate(hover)['errors'])
    with pytest.raises(ValueError, match='transonic regime only'):
        presets.generate(PresetRequest(geometry_id=created['id'], kind='propeller', patches=patches(created), rpm=-3000,
                                       regime='supersonic', mach=1.5))


def test_rotor_consistency_gate():
    from gustsim import benchmarks
    result = benchmarks.evaluate({'benchmark': 'compressible_rotor_consistency',
                                  'incompressible': {'thrust_n': 10.0, 'torque_nm': 0.2},
                                  'compressible': {'thrust_n': 10.2, 'torque_nm': 0.21}})
    assert not result['passed'] and result['normalized_errors']['thrust_n'] == pytest.approx(0.02)
