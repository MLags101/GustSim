"""Free-stream state of compressible air: ISA 1976 atmosphere, perfect gas, Sutherland viscosity.

Standard library only (imported by the spec model and by pvbatch scripts). Every compressible
consumer derives density, speed of sound and viscosity here, from one (p, T) pair, so no part
of a run uses a density that disagrees with its temperature.
"""
import math

G0 = 9.80665              # m/s², standard gravity
R_AIR = 287.05287         # J/(kg K), ISA specific gas constant of dry air
R_UNIVERSAL = 8314.462618  # J/(kmol K)
# ISA 1976 layers up to 47 km (geopotential altitude): base height m, base T K, lapse K/m, base p Pa.
LAYERS = ((0.0, 288.15, -0.0065, 101325.0), (11000.0, 216.65, 0.0, 22632.06),
          (20000.0, 216.65, 0.001, 5474.889), (32000.0, 228.65, 0.0028, 868.0187))
TOP = 47000.0
# Sutherland's law for air (White, Viscous Fluid Flow): mu = As T^1.5 / (T + Ts).
SUTHERLAND_TS = 110.4
SUTHERLAND_AS = 1.716e-5*(273.15 + SUTHERLAND_TS)/273.15**1.5


def isa(altitude_m):
    """(pressure Pa, temperature K) of the 1976 standard atmosphere, -500 m to 47 km geopotential."""
    h = float(altitude_m)
    if not -500.0 <= h <= TOP:
        raise ValueError('ISA altitude must lie between -500 m and 47 km')
    base, t0, lapse, p0 = LAYERS[0]
    for layer in LAYERS:
        if h >= layer[0]:
            base, t0, lapse, p0 = layer
    t = t0 + lapse*(h - base)
    if lapse == 0:
        p = p0*math.exp(-G0*(h - base)/(R_AIR*t0))
    else:
        p = p0*(t/t0)**(-G0/(R_AIR*lapse))
    return p, t


def sutherland(temperature_k):
    return SUTHERLAND_AS*temperature_k**1.5/(temperature_k + SUTHERLAND_TS)


def state(pressure_pa, temperature_k, gamma=1.4, gas_constant=R_AIR, transport='sutherland', viscosity=None):
    """Derived free-stream properties of a perfect gas."""
    density = pressure_pa/(gas_constant*temperature_k)
    mu = sutherland(temperature_k) if transport == 'sutherland' or viscosity is None else viscosity
    return {'pressure_pa': pressure_pa, 'temperature_k': temperature_k, 'density': density,
            'speed_of_sound': math.sqrt(gamma*gas_constant*temperature_k), 'dynamic_viscosity': mu,
            'cp': gamma*gas_constant/(gamma - 1), 'mol_weight': R_UNIVERSAL/gas_constant, 'gamma': gamma}


def total_pressure_ratio(mach, gamma=1.4):
    """p0/p for isentropic flow at this Mach number."""
    return (1 + 0.5*(gamma - 1)*mach*mach)**(gamma/(gamma - 1))
