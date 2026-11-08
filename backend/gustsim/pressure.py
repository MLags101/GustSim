"""Pressure conventions of the solvers GustSim runs, in one place.

Standard library only: ParaView's pvbatch imports this file beside postprocess.py and
postpackage.py without the gustsim package installed.

- ``kinematic``: incompressible single-phase solvers (simpleFoam, pimpleFoam) write p / rho
  in m^2/s^2, gauge against the outlet.
- ``pa_gauge``: interFoam writes p in Pa, gauge.
- ``pa_absolute``: compressible solvers write absolute p in Pa; gauge is p - p_inf.

Every derived ``pressure_pa`` is gauge Pa, whatever the solver wrote.
"""
KINEMATIC = 'kinematic'
PA_GAUGE = 'pa_gauge'
PA_ABSOLUTE = 'pa_absolute'
RAW_UNITS = {KINEMATIC: 'm^2/s^2 (kinematic, gauge)', PA_GAUGE: 'Pa (gauge)', PA_ABSOLUTE: 'Pa (absolute)'}


def _data(spec):
    return spec.model_dump(mode='json') if hasattr(spec, 'model_dump') else spec


def convention(spec):
    """The raw-pressure convention of a configuration (a SimulationSpec or its JSON dict):
    {'convention', 'rho', 'p_inf_pa', 'raw_units'}. ``rho`` is the density that turns a
    kinematic value into Pa and the reference density of the coefficients."""
    data = _data(spec)
    free_surface = data.get('free_surface')
    compressible = data.get('compressible')
    if compressible:
        # The spec copies the free-stream density into `fluid` (models.SimulationSpec).
        out = {'convention': PA_ABSOLUTE, 'rho': float(data['fluid']['density']), 'p_inf_pa': float(compressible['pressure_pa'])}
    elif free_surface:
        out = {'convention': PA_GAUGE, 'rho': float(free_surface['water']['density']), 'p_inf_pa': 0.0}
    else:
        out = {'convention': KINEMATIC, 'rho': float(data['fluid']['density']), 'p_inf_pa': 0.0}
    out['raw_units'] = RAW_UNITS[out['convention']]
    return out


def legacy(plan):
    """The convention of a results-package plan written before plans carried one."""
    if plan.get('pressure'):
        return plan['pressure']
    kinematic = plan.get('pressure_is_kinematic', True)
    name = KINEMATIC if kinematic else PA_GAUGE
    return {'convention': name, 'rho': float(plan['rho']), 'p_inf_pa': 0.0, 'raw_units': RAW_UNITS[name]}


def gauge_pa(p, conv):
    """Gauge pressure in Pa from raw solver pressure (a float or a numpy array); None stays None."""
    if p is None:
        return None
    if conv['convention'] == KINEMATIC:
        return p*conv['rho']
    if conv['convention'] == PA_ABSOLUTE:
        return p - conv['p_inf_pa']
    return p


def gauge_expression(conv, name='p'):
    """The ParaView Calculator expression for gauge Pa from the raw array ``name``."""
    if conv['convention'] == KINEMATIC:
        return f"{name} * {conv['rho']!r}"
    if conv['convention'] == PA_ABSOLUTE:
        return f"{name} - {conv['p_inf_pa']!r}"
    return name
