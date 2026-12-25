"""Forward-flight trim of a multirotor with actuator disks (experimental).

Unknowns: the pitch angle theta (nose down, positive in forward flight) and the thrust of the
front and rear disks. Each iteration is a full simulation at the current attitude and thrusts;
its wall loads give the next estimate from three balances in the earth frame:

- horizontal: T sin(theta) = D       (thrust tilts forward to overcome drag)
- vertical:   T cos(theta) + L = W   (thrust and body lift carry the weight)
- pitch about the centre of gravity: thrust moments cancel the aerodynamic moment

so theta = atan2(D, W - L), T = hypot(D, W - L), and the front/rear split solves the pitch
balance. The fixed-point iteration (first guess: drag = 12 % of the weight) follows Slipstream's
trim.py (MIT, see THIRD_PARTY_NOTICES.md), which balances forces only with equal thrusts; the
pitching-moment balance is added here. The geometry stays fixed and the free stream turns by
theta, so the disks keep their body-frame positions.
"""
import math

import numpy as np

FIRST_DRAG_FRACTION = 0.12
THRUST_TOLERANCE = 0.02
SPLIT_TOLERANCE = 0.05


def unit(v):
    v = np.asarray(v, dtype=float)
    return v/np.linalg.norm(v)


def body_axes(spec):
    """(forward, up, lateral) of the vehicle: forward is references.object_forward, else the
    base travel direction; up is references.object_up made orthogonal to it."""
    forward = spec.references.object_forward
    if forward is None:
        velocity = np.asarray(spec.flow.velocity(), dtype=float)
        forward = -velocity if np.linalg.norm(velocity) > 0 else np.array([1.0, 0, 0])
    forward = unit(forward)
    up = np.asarray(spec.references.object_up, dtype=float)
    up = unit(up - (up@forward)*forward)
    return forward, up, np.cross(up, forward)


def earth_axes(spec, pitch_deg):
    """Earth travel and earth up directions in body coordinates at a nose-down pitch."""
    forward, up, _ = body_axes(spec)
    theta = math.radians(pitch_deg)
    return forward*math.cos(theta) + up*math.sin(theta), up*math.cos(theta) - forward*math.sin(theta)


def groups(spec, cg):
    """(front, rear) disk counts relative to the centre of gravity, as `split` and `attitude` use them."""
    forward, _, _ = body_axes(spec)
    front = sum(1 for disk in spec.elements.actuator_disks if (np.asarray(disk.center, dtype=float) - np.asarray(cg, dtype=float))@forward > 0)
    return front, len(spec.elements.actuator_disks) - front


def split(spec, total, moment_cg, cg):
    """(front, rear) thrust per disk that sums to `total` and cancels the pitch moment about the
    centre of gravity `cg`. Returns (front, rear, balanced)."""
    forward, up, lateral = body_axes(spec)
    cg = np.asarray(cg, dtype=float)
    front, rear = [], []
    for disk in spec.elements.actuator_disks:
        arm = np.asarray(disk.center, dtype=float) - cg
        moment = float(np.cross(arm, unit(disk.axis))@lateral)
        (front if arm@forward > 0 else rear).append(moment)
    if not front or not rear:
        each = total/max(1, len(front) + len(rear))
        return each, each, False
    matrix = np.array([[len(front), len(rear)], [sum(front), sum(rear)]], dtype=float)
    target = np.array([total, -float(np.asarray(moment_cg)@lateral)])
    if abs(np.linalg.det(matrix)) < 1e-12:
        each = total/(len(front) + len(rear))
        return each, each, False
    tf, tr = np.linalg.solve(matrix, target)
    if tf < 0 or tr < 0:
        # The disks cannot cancel this moment with positive thrust: keep the total, flag it.
        tf, tr = max(tf, 0.0), max(tr, 0.0)
        scale = total/max(len(front)*tf + len(rear)*tr, 1e-12)
        return tf*scale, tr*scale, False
    return float(tf), float(tr), True


def first_guess(spec, weight):
    drag = FIRST_DRAG_FRACTION*weight if spec.flow.speed > 0 else 0.0
    pitch = math.degrees(math.atan2(drag, weight))
    total = math.hypot(drag, weight)
    return pitch, total


def step(spec, settings, pitch_deg, total, force, moment, front_n=None, rear_n=None):
    """The next (pitch, total, front, rear, balances) from one simulation's wall loads.
    `force` and `moment` are the global load vector and its moment about references.origin.
    `front_n` and `rear_n` are the per-disk thrusts that simulation used: the split must settle too."""
    travel, earth_up = earth_axes(spec, pitch_deg)
    force, moment = np.asarray(force, dtype=float), np.asarray(moment, dtype=float)
    drag = float(-force@travel) if spec.flow.speed > 0 else 0.0
    lift = float(force@earth_up)
    weight = settings.weight_n
    pitch = math.degrees(math.atan2(drag, weight - lift))
    thrust = math.hypot(drag, weight - lift)
    cg = np.asarray(settings.cg, dtype=float)
    moment_cg = moment + np.cross(np.asarray(spec.references.origin, dtype=float) - cg, force)
    front, rear, balanced = split(spec, thrust, moment_cg, cg)
    converged = abs(pitch - pitch_deg) < settings.tolerance_deg and abs(thrust - total) <= THRUST_TOLERANCE*max(total, 1e-9)
    if front_n is not None and rear_n is not None:
        # Judge the split against the mean disk thrust, so a nearly unloaded pair can still settle.
        mean = total/max(1, len(spec.elements.actuator_disks))
        n_front, n_rear = groups(spec, cg)
        changes = ([abs(front - front_n)] if n_front else []) + ([abs(rear - rear_n)] if n_rear else [])
        converged = converged and max(changes, default=0.0) <= SPLIT_TOLERANCE*max(mean, 1e-9)
    return {'pitch_deg': pitch, 'thrust_n': thrust, 'front_n': front, 'rear_n': rear, 'pitch_balanced': balanced,
            'drag_n': drag, 'lift_n': lift, 'converged': converged}


def attitude(base, pitch_deg, front, rear, settings):
    """The base configuration at a pitch and disk thrusts (a new spec dict)."""
    from .models import SimulationSpec
    travel, earth_up = earth_axes(base, pitch_deg)
    forward, _, _ = body_axes(base)
    data = base.model_dump(mode='json')
    flow = -travel if base.flow.speed > 0 else -forward
    data['flow']['alpha_deg'] = math.degrees(math.atan2(flow[2], flow[0]))
    data['flow']['beta_deg'] = math.degrees(math.asin(float(np.clip(flow[1], -1, 1))))
    data['references']['drag_axis'] = [float(v) for v in flow]
    data['references']['lift_axis'] = [float(v) for v in earth_up]
    data['references']['object_forward'] = [float(v) for v in forward]
    cg = np.asarray(settings.cg, dtype=float)
    for disk in data['elements']['actuator_disks']:
        arm = (np.asarray(disk['center'], dtype=float) - cg)@forward
        disk['thrust_n'] = float(front if arm > 0 else rear)
    return SimulationSpec.model_validate(data)
