"""Raw-pressure conventions: every derived pressure_pa is gauge Pa whatever the solver wrote."""
import numpy as np
import pytest

from gustsim import exports, pressure


def spec(**extra):
    return {'fluid': {'density': 1.204}, **extra}


def test_single_phase_pressure_is_kinematic():
    conv = pressure.convention(spec())
    assert conv['convention'] == 'kinematic' and conv['rho'] == 1.204 and conv['p_inf_pa'] == 0
    assert pressure.gauge_pa(np.array([2.0]), conv)[0] == pytest.approx(2.408)
    assert pressure.gauge_expression(conv) == 'p * 1.204'


def test_free_surface_pressure_is_already_pascals():
    # Regression: view extraction multiplied interFoam's Pa by the air density a second time.
    conv = pressure.convention(spec(free_surface={'water': {'density': 998.2}}))
    assert conv['convention'] == 'pa_gauge' and conv['rho'] == 998.2
    assert pressure.gauge_pa(250.0, conv) == 250.0
    assert pressure.gauge_expression(conv) == 'p'


def test_absolute_pressure_is_made_gauge_against_the_freestream():
    conv = {'convention': 'pa_absolute', 'rho': 1.225, 'p_inf_pa': 101325.0, 'raw_units': pressure.RAW_UNITS['pa_absolute']}
    assert pressure.gauge_pa(101400.0, conv) == pytest.approx(75.0)
    assert pressure.gauge_expression(conv) == 'p - 101325.0'
    assert pressure.gauge_pa(None, conv) is None


def test_plans_without_a_convention_are_read_as_before():
    assert pressure.legacy({'rho': 1.2})['convention'] == 'kinematic'
    assert pressure.legacy({'rho': 998.2, 'pressure_is_kinematic': False})['convention'] == 'pa_gauge'
    stored = {'convention': 'pa_absolute', 'rho': 1.0, 'p_inf_pa': 5.0, 'raw_units': 'Pa (absolute)'}
    assert pressure.legacy({'rho': 1.0, 'pressure': stored}) is stored


def test_export_units_follow_the_solver_convention():
    units, conv = exports.field_units(spec(free_surface={'water': {'density': 998.2}}))
    assert units['p'] == 'Pa' and conv['convention'] == 'pa_gauge'
    units, _ = exports.field_units(spec())
    assert units['p'] == 'm^2/s^2' and units['pressure_pa'] == 'Pa gauge'
