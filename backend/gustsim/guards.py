"""Plausibility guards: stop a solve whose flow has become physically impossible.

Residuals can look healthy while a solution is nonsense: a jet out of a badly closed cavity
reached 900 times the freestream in Slipstream's testing (docs/CONTRACT.md there, MIT; the
thresholds below follow its runner). Two signals are watched while the solver runs:

- the peak velocity magnitude in the domain (a `fieldMinMax` function object), which must not
  stay above FACTOR times the reference speed;
- the load coefficient |F| / (q A), which must stay finite and below LOAD_LIMIT.

The reference speed is the largest speed the configuration itself prescribes or implies: the free
stream, blade tips, actuator-disk wakes, inlets and openings, the Bernoulli speed of a prescribed
pressure difference and, inside a passage, the mean speed through its narrowest measured section.
Each is a speed the correct solution really reaches, so the limit widens only for setups that need it.

The startup transient can spike, so nothing is judged before max(MIN_START, START_FRACTION x
budget) iterations and the velocity verdict needs WINDOW consecutive samples above the limit.
A guard with no reference speed (still air, no rotor) is inactive, never a pass.
"""
import math

import numpy as np

FACTOR = 10.0
LOAD_LIMIT = 1e4
WINDOW = 25
MIN_START = 100
START_FRACTION = 0.4
SECTION_STATIONS = 24


class ReferenceSpeed(float):
    """The reference speed in m/s, with what the load limit needs beyond it: the largest prescribed
    gauge pressure, and the wetted area when the walls of a passage carry that pressure."""
    pressure_pa = 0.0
    area = None


def disk_wake_speed(spec, disk):
    """Fully developed slipstream speed of an actuator disk: free stream plus twice the induced speed."""
    from .elements import momentum_theory
    velocity = np.asarray(spec.flow.velocity(), float)
    axis = np.asarray(disk.axis, float)/np.linalg.norm(disk.axis)
    axial, edgewise = float(-velocity@axis), float(np.linalg.norm(velocity - (velocity@axis)*axis))
    induced = momentum_theory(disk.thrust_n, math.pi*disk.diameter_m**2/4, spec.fluid.density, axial, edgewise)
    return math.hypot(axial + 2*induced['induced_velocity_m_s'], edgewise)


def section_area(mesh, origin, normal):
    """Area enclosed by a closed surface in one plane (divergence theorem over the cut segments)."""
    from trimesh.intersections import mesh_plane
    lines, faces = mesh_plane(mesh, plane_normal=normal, plane_origin=origin, return_faces=True)
    if not len(lines):
        return 0.0
    outward = mesh.face_normals[faces]
    outward = outward - (outward@normal)[:, None]*normal
    outward /= np.maximum(np.linalg.norm(outward, axis=1), 1e-300)[:, None]
    length = np.linalg.norm(lines[:, 1] - lines[:, 0], axis=1)
    return abs(float(0.5*np.sum(length*np.einsum('ij,ij->i', lines.mean(axis=1) - origin, outward))))


def narrowest_section(mesh, inlets, outlets):
    """Smallest enclosed area of planes that separate every inlet point from every outlet point.
    The whole flow crosses each such plane, so flow rate / area is a mean speed the solution must
    reach somewhere, whatever the shape of the passage. None when no such plane exists."""
    between = outlets.mean(axis=0) - inlets.mean(axis=0)
    directions = [between, *np.eye(3)]
    areas = []
    for direction in directions:
        size = np.linalg.norm(direction)
        if size < 1e-12:
            continue
        direction = direction/size*(1 if direction@between >= 0 else -1)
        start, end = float((inlets@direction).max()), float((outlets@direction).min())
        if end - start <= 1e-9*max(1.0, abs(start), abs(end)):
            continue
        for station in np.linspace(start, end, SECTION_STATIONS + 2)[1:-1]:
            areas.append(section_area(mesh, direction*station, direction))
    largest = max(areas, default=0.0)
    areas = [a for a in areas if a > 1e-6*largest]
    return min(areas) if areas else None


def boundary_speeds(spec):
    """(speeds, pressures, wetted area) from the compiled boundary conditions."""
    from . import db, geometry
    from .foam_elements import effective_boundaries
    meta = db.geometry(spec.geometry_id)
    mesh, groups = geometry.load(spec.geometry_id)
    group_of = {p['name']: p['group'] for p in meta['patches']}
    free, speeds, pressures, flow = float(spec.flow.speed), [], [], 0.0
    ends = {'in': [], 'out': []}
    for b in effective_boundaries(spec, meta, mesh, groups):
        mask = groups == group_of[b.patch] if b.patch in group_of else None
        area = float(mesh.area_faces[mask].sum()) if mask is not None else 0.0
        speed = 0.0
        if b.kind in ('velocity_inlet', 'moving_wall'):
            speed = float(np.linalg.norm(b.velocity)) if b.velocity is not None else free
        elif b.kind in ('flow_inlet', 'flow_outlet') and area > 0:
            speed = b.flow_rate/area
        elif b.kind == 'rotating_wall' and mask is not None:
            points = mesh.triangles[mask].reshape(-1, 3) - np.asarray(b.origin, float)
            axis = np.asarray(b.axis, float)/np.linalg.norm(b.axis)
            speed = 2*math.pi*abs(b.rpm)/60*float(np.linalg.norm(points - np.outer(points@axis, axis), axis=1).max())
        speeds.append(speed)
        if b.kind in ('pressure_inlet', 'pressure_outlet', 'freestream'):
            pressures.append(float(b.pressure_pa))
        if mask is not None and b.kind in ('velocity_inlet', 'flow_inlet', 'pressure_inlet'):
            flow += speed*area
            ends['in'].append(mesh.triangles[mask].reshape(-1, 3))
        elif mask is not None and b.kind in ('pressure_outlet', 'flow_outlet'):
            ends['out'].append(mesh.triangles[mask].reshape(-1, 3))
    if spec.mode == 'internal' and flow > 0 and ends['in'] and ends['out']:
        section = narrowest_section(mesh, np.concatenate(ends['in']), np.concatenate(ends['out']))
        if section:
            speeds.append(flow/section)
    return speeds, pressures, float(mesh.area)


def reference_speed(spec):
    speeds = [float(spec.flow.speed)]
    speeds += [2*math.pi*abs(z.rpm)/60*z.blade_radius for z in spec.rotating_zones()]
    speeds += [disk_wake_speed(spec, disk) for disk in spec.elements.actuator_disks]
    pressures, wetted = [], None
    try:
        more, pressures, wetted = boundary_speeds(spec)
        speeds += more
    except Exception:
        # The guard is an aid: without readable geometry it falls back to the speeds above.
        pass
    if len(pressures) > 1 and spec.compressible is None:
        speeds.append(math.sqrt(2*(max(pressures) - min(pressures))/spec.fluid.density))
    out = ReferenceSpeed(max(speeds))
    out.pressure_pa = max((abs(p) for p in pressures), default=0.0)
    out.area = wetted if spec.mode == 'internal' else None
    return out


def peak_column(header):
    """Index of the max(...) column in a fieldMinMax.dat header, or None."""
    if not header:
        return None
    for index, name in enumerate(header):
        if name.startswith('max('):
            return index
    return None


class Guard:
    def __init__(self, speed, budget, area=None, density=None, factor=FACTOR, window=WINDOW):
        self.speed, self.budget, self.factor, self.window = float(speed or 0), float(budget), factor, window
        self.start = max(MIN_START, START_FRACTION*self.budget)
        # A passage's walls carry its gauge pressure, however slow the flow is.
        area = getattr(speed, 'area', None) or area
        pressure = getattr(speed, 'pressure_pa', 0.0)
        self.q_area = (0.5*density*self.speed**2 + pressure)*area if area and density and self.speed > 0 else None
        self.peaks = []
        self.verdict = None

    @property
    def active(self):
        return self.speed > 0

    def add_peak(self, iteration, peak):
        if not self.active or self.verdict:
            return self.verdict
        self.peaks.append(float(peak))
        self.peaks = self.peaks[-self.window:]
        if iteration < self.start or len(self.peaks) < self.window:
            return None
        limit = self.factor*self.speed
        if min(self.peaks) > limit or not all(math.isfinite(v) for v in self.peaks):
            self.verdict = {'code': 'implausible_velocity', 'iteration': iteration,
                            'detail': f'Peak velocity stayed above {self.factor:g} x the reference speed '
                                      f'({min(self.peaks):.4g} m/s against {limit:.4g} m/s) for {self.window} iterations; '
                                      'the solution is not physical. Check closure of the geometry, the boundary conditions and the mesh.'}
        return self.verdict

    def add_force(self, iteration, force):
        if self.verdict or iteration < self.start:
            return self.verdict
        values = [float(v) for v in force]
        if not all(math.isfinite(v) for v in values):
            self.verdict = {'code': 'implausible_load', 'iteration': iteration, 'detail': 'The load became non-finite; the solve diverged.'}
        elif self.q_area:
            coefficient = math.sqrt(sum(v*v for v in values))/self.q_area
            if coefficient > LOAD_LIMIT:
                self.verdict = {'code': 'implausible_load', 'iteration': iteration,
                                'detail': f'Load coefficient |F|/(qA) reached {coefficient:.3g} (limit {LOAD_LIMIT:g}); the solve diverged.'}
        return self.verdict
