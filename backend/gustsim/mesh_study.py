"""Mesh-independence study: systematically refined meshes, an auto-stop verdict and GCI.

Each level multiplies the background cell count by a constant ratio r. Every octree level is
relative to the background, so the whole mesh is refined systematically (the accuracy tiers
are not a constant-ratio family and are not used). The study stops when the monitored load
changes by less than the tolerance between the two finest *numerically converged* members,
or when the levels run out. Unconverged members are reported but never enter the verdict.

The grid-convergence index follows Celik et al. (2008), "Procedure for estimation and
reporting of uncertainty due to discretization in CFD applications", J. Fluids Eng. 130:
three grids give the observed order p, the Richardson extrapolate and GCI with Fs = 1.25;
two grids use the formal order 2 with Fs = 3. The idea of an auto-stopping coarse-to-fine
sweep follows Slipstream's MeshSweepController (MIT, see THIRD_PARTY_NOTICES.md).
"""
import math

METRIC_LABELS = {'cd': 'Cd', 'drag_n': 'Drag', 'thrust_n': 'Thrust', 'torque_nm': 'Torque', 'pressure_drop_pa': 'Pressure drop', 'cl': 'Cl'}


def metric_for(spec, requested='auto'):
    if requested != 'auto':
        return requested
    kind = spec.use_case.kind if spec.use_case else ('propeller' if spec.rotation.enabled else 'aerodynamics')
    return {'propeller': 'thrust_n', 'pipe': 'pressure_drop_pa'}.get(kind, 'cd')


def observed_order(f1, f2, f3, r21, r32, iterations=200):
    """Observed order p (fixed-point iteration of Celik et al., eq. 3) and the sign s of the
    error ratio (s < 0: oscillatory convergence). Grid 1 is the finest. None when undefined."""
    e21, e32 = f2 - f1, f3 - f2
    if e21 == 0 or e32 == 0:
        return None, 0
    s = 1 if e32/e21 > 0 else -1
    p = 2.0
    for _ in range(iterations):
        try:
            q = math.log((r21**p - s)/(r32**p - s))
            following = abs(math.log(abs(e32/e21)) + q)/math.log(r21)
        except (ValueError, ZeroDivisionError):
            return None, s
        if abs(following - p) < 1e-10:
            return following, s
        p = following
    return p, s


def gci(cells, values):
    """GCI for the finest grid from two or three (cells, value) pairs, finest first."""
    if len(values) < 2 or any(v is None for v in values[:3]):
        return None
    if values[0] == 0:
        return None
    r21 = (cells[0]/cells[1])**(1/3)
    ea21 = abs((values[0] - values[1])/values[0])
    if len(values) >= 3:
        r32 = (cells[1]/cells[2])**(1/3)
        p, s = observed_order(values[0], values[1], values[2], r21, r32)
        if p is not None and 0.5 <= p <= 6 and s > 0:
            extrapolated = (r21**p*values[0] - values[1])/(r21**p - 1)
            return {'grids': 3, 'order': p, 'safety_factor': 1.25, 'extrapolated': extrapolated,
                    'relative_error': ea21, 'gci_fine': 1.25*ea21/(r21**p - 1), 'refinement_ratio': r21,
                    'note': 'Monotonic convergence; observed order from three grids'}
        note = ('Oscillatory convergence' if s < 0 else 'Observed order outside 0.5-6') + '; formal order 2 with Fs = 3 instead'
    else:
        note = 'Two grids: formal order 2 with Fs = 3'
    return {'grids': min(len(values), 3), 'order': 2.0, 'safety_factor': 3.0, 'extrapolated': None,
            'relative_error': ea21, 'gci_fine': 3.0*ea21/(r21**2 - 1), 'refinement_ratio': r21, 'note': note}


def assess(members, tolerance, max_levels):
    """members: [{'level', 'cells', 'value', 'converged', 'status'}] in level order.

    Returns the study state: 'running' (a member is active), 'continue' (queue the next level),
    'independent', 'budget' (levels exhausted) or 'stopped' (a member failed or produced no
    value), with the change between the two finest converged members and the GCI."""
    if any(m['status'] not in ('completed', 'failed', 'cancelled') for m in members):
        return {'state': 'running', 'change': None, 'gci': None, 'used': []}
    last = members[-1] if members else None
    if last is None:
        return {'state': 'continue', 'change': None, 'gci': None, 'used': []}
    if last['status'] != 'completed' or last.get('value') is None:
        return {'state': 'stopped', 'change': None, 'gci': None, 'used': [],
                'reason': f"Level {last['level']} did not complete with a value; the study stops here"}
    used = [m for m in members if m['status'] == 'completed' and m['converged'] and m.get('value') is not None and m.get('cells')]
    change = None
    if len(used) >= 2:
        a, b = used[-2]['value'], used[-1]['value']
        change = abs(b - a)/abs(b) if b else None
    finest_first = list(reversed(used))
    index = gci([m['cells'] for m in finest_first[:3]], [m['value'] for m in finest_first[:3]]) if len(used) >= 2 else None
    if change is not None and change < tolerance:
        state = 'independent'
    elif len(members) >= max_levels:
        state = 'budget'
    else:
        state = 'continue'
    return {'state': state, 'change': change, 'gci': index, 'used': [m['level'] for m in used]}


def measurements(members, metric, used):
    """Input for `python -m gustsim.benchmarks` (kind mesh_study) once three converged levels exist."""
    chosen = [m for m in members if m['level'] in used][-3:]
    if len(chosen) < 3:
        return None
    return {'benchmark': 'mesh_study', 'gate': 'mesh_study', 'metrics': [metric],
            'resolutions': [{metric: m['value'], 'cells': m['cells']} for m in chosen],
            'provenance': {'method': 'GustSim mesh study (constant-ratio background refinement)',
                           'simulations': [m['id'] for m in chosen]}}
