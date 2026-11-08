"""Plausibility guards: stop a solve whose flow has become physically impossible.

Residuals can look healthy while a solution is nonsense: a jet out of a badly closed cavity
reached 900 times the freestream in Slipstream's testing (docs/CONTRACT.md there, MIT; the
thresholds below follow its runner). Two signals are watched while the solver runs:

- the peak velocity magnitude in the domain (a `fieldMinMax` function object), which must not
  stay above FACTOR times the reference speed (freestream or blade tip, whichever is larger);
- the load coefficient |F| / (q A), which must stay finite and below LOAD_LIMIT.

The startup transient can spike, so nothing is judged before max(MIN_START, START_FRACTION x
budget) iterations and the velocity verdict needs WINDOW consecutive samples above the limit.
A guard with no reference speed (still air, no rotor) is inactive, never a pass.
"""
import math

FACTOR = 10.0
LOAD_LIMIT = 1e4
WINDOW = 25
MIN_START = 100
START_FRACTION = 0.4


def reference_speed(spec):
    tip = max([2*math.pi*abs(z.rpm)/60*z.blade_radius for z in spec.rotating_zones()] + [0.0])
    return max(float(spec.flow.speed), tip)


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
        self.q_area = 0.5*density*self.speed**2*area if area and density and self.speed > 0 else None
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
