"""Compressible air (experimental): transonic rhoSimpleFoam and supersonic rhoCentralFoam.

Runs after the base compiler, like foam_multiphase, and replaces what compressibility changes:
thermophysics instead of transportProperties, absolute pressure in Pa with temperature (and
alphat for turbulent runs), the numerics, and the controlDict. pressure.py records the
convention: raw p is absolute; every derived pressure_pa is gauge against p_inf.

Numerics follow Slipstream's v2606 templates (MIT, see THIRD_PARTY_NOTICES.md): SIMPLE with
`transonic` above Mach 0.7, pMin/pMaxFactor and strongly relaxed density (unrelaxed density
drove T negative in their tests); Kurganov flux with vanLeer reconstruction and an acoustic
Courant limit of 0.4 for rhoCentralFoam. Differences, each deliberate:

- Far field: every GustSim tunnel face is a free-stream face so the flow may come from any
  direction. Transonic faces use the freestreamVelocity / freestreamPressure / inletOutlet
  set of OpenFOAM's rhoSimpleFoam aerofoil tutorial. Supersonic faces are classified by the
  sign of U_inf . n: inflow faces fix p, T and U, outflow faces extrapolate (zeroGradient).
- rhoCentralFoam uses sensibleInternalEnergy, as OpenFOAM's rhoCentralFoam tutorials do, and
  first-order (upwind) reconstruction by default: vanLeer failed on snappyHexMesh meshes on the
  pinned image from every start tried, including a fully developed flow (docs/VALIDATION.md).
- The free stream is one (p, T) pair, from the ISA atmosphere or explicit values; density,
  viscosity (Sutherland by default) and the speed of sound are derived from it.
- Supersonic meshes get a refinement cone along the Mach cone from the nose.
"""
import math

import numpy as np

from .foam import vector, write

# Outward unit normals of the background block's faces (system/blockMeshDict in foam.py).
FACE_NORMALS = {'inlet': (-1, 0, 0), 'outlet': (1, 0, 0), 'front': (0, -1, 0), 'back': (0, 1, 0),
                'ground': (0, 0, -1), 'top': (0, 0, 1)}
WALLS = ('wall', 'moving_wall', 'rotating_wall')
SUPPORTED_KINDS = ('freestream', 'velocity_inlet', 'pressure_outlet', 'wall', 'slip', 'symmetry')


def supersonic(spec):
    return spec.compressible is not None and spec.compressible.regime == 'supersonic'


def application(spec):
    return 'rhoCentralFoam' if supersonic(spec) else 'rhoSimpleFoam'


def energy_field(spec):
    return 'e' if supersonic(spec) else 'h'


def solver_fields(spec):
    fields = ['U', energy_field(spec)] if supersonic(spec) else ['U', 'p', 'h']
    if spec.flow.turbulence != 'laminar':
        fields += ['k', 'omega']
    return fields


def thermophysical(spec):
    c = spec.compressible
    free = c.state(spec.fluid.dynamic_viscosity)
    energy = 'sensibleInternalEnergy' if supersonic(spec) else 'sensibleEnthalpy'
    if c.inviscid:
        transport_type, transport = 'const', 'mu 0; Pr 1;'
    elif c.transport == 'sutherland':
        from .atmosphere import SUTHERLAND_AS, SUTHERLAND_TS
        transport_type, transport = 'sutherland', f'As {SUTHERLAND_AS:.10g}; Ts {SUTHERLAND_TS:.10g};'
    else:
        transport_type, transport = 'const', f'mu {spec.fluid.dynamic_viscosity:.10g}; Pr {c.prandtl:.10g};'
    return (f'thermoType {{ type hePsiThermo; mixture pureMixture; transport {transport_type}; thermo hConst; '
            f'equationOfState perfectGas; specie specie; energy {energy}; }}\n'
            f'mixture {{ specie {{ molWeight {free["mol_weight"]:.10g}; }} thermodynamics {{ Cp {free["cp"]:.10g}; Hf 0; }} '
            f'transport {{ {transport} }} }}')


def inflow(spec, patch):
    """True when the free stream enters the domain through this tunnel face."""
    normal = FACE_NORMALS.get(patch)
    return normal is not None and float(np.dot(spec.flow.velocity(), normal)) < -1e-9*max(spec.flow.speed, 1e-12)


def field_entries(spec, boundary):
    """{'U', 'p', 'T', 'alphat'} boundary entries for one boundary."""
    c, kind = spec.compressible, boundary.kind
    p_inf, t_inf = c.pressure_pa, c.temperature_k
    u = vector(boundary.velocity if boundary.velocity is not None else spec.flow.velocity())
    fixed_p, fixed_t, fixed_u = (f'type fixedValue; value uniform {p_inf!r};', f'type fixedValue; value uniform {t_inf!r};',
                                 f'type fixedValue; value uniform {u};')
    zero = 'type zeroGradient;'
    alphat = 'type calculated; value uniform 0;'
    if kind == 'symmetry':
        return dict.fromkeys(('U', 'p', 'T', 'alphat'), 'type symmetryPlane;')
    if kind in WALLS:
        # fixedValue, as in GustSim's incompressible MRF cases: MRF imposes the rotating-wall
        # velocity on fixed-value walls inside its zone.
        wall_u = 'type slip;' if c.inviscid else 'type fixedValue; value uniform (0 0 0);'
        return {'U': wall_u, 'p': zero, 'T': zero,
                'alphat': f'type compressible::alphatWallFunction; Prt {c.prandtl_turbulent!r}; value uniform 0;'}
    if kind == 'slip':
        return {'U': 'type slip;', 'p': zero, 'T': zero, 'alphat': alphat}
    if supersonic(spec):
        if kind == 'velocity_inlet' or (kind == 'freestream' and inflow(spec, boundary.patch)):
            return {'U': fixed_u, 'p': fixed_p, 'T': fixed_t, 'alphat': alphat}
        # Supersonic outflow (and faces the flow runs along): every characteristic leaves.
        return {'U': zero, 'p': zero, 'T': zero, 'alphat': alphat}
    if kind == 'velocity_inlet':
        return {'U': fixed_u, 'p': zero, 'T': fixed_t, 'alphat': alphat}
    if kind == 'pressure_outlet':
        p_out = p_inf + boundary.pressure_pa
        return {'U': 'type inletOutlet; inletValue uniform (0 0 0); value uniform (0 0 0);',
                'p': f'type fixedValue; value uniform {p_out!r};',
                'T': f'type inletOutlet; inletValue uniform {t_inf!r}; value uniform {t_inf!r};', 'alphat': alphat}
    return {'U': f'type freestreamVelocity; freestreamValue uniform {u}; value uniform {u};',
            'p': f'type freestreamPressure; freestreamValue uniform {p_inf!r}; value uniform {p_inf!r};',
            'T': f'type inletOutlet; inletValue uniform {t_inf!r}; value uniform {t_inf!r};', 'alphat': alphat}


def schemes(spec):
    if supersonic(spec):
        # First-order (upwind) reconstruction by default: see models.Compressible.reconstruction.
        rho, u, t = (('vanLeer', 'vanLeerV', 'vanLeer') if spec.compressible.reconstruction == 'vanLeer'
                     else ('upwind', 'upwind', 'upwind'))
        return ('fluxScheme Kurganov;\nddtSchemes { default Euler; }\ngradSchemes { default Gauss linear; }\n'
                'divSchemes { default none; div(tauMC) Gauss linear; div(phi,k) Gauss upwind; div(phi,omega) Gauss upwind; }\n'
                'laplacianSchemes { default Gauss linear corrected; }\n'
                f'interpolationSchemes {{ default linear; reconstruct(rho) {rho}; reconstruct(U) {u}; reconstruct(T) {t}; }}\n'
                'snGradSchemes { default corrected; }\nwallDist { method meshWave; }')
    return ('ddtSchemes { default steadyState; }\ngradSchemes { default cellLimited Gauss linear 1; }\n'
            'divSchemes { default none; div(phi,U) bounded Gauss linearUpwind grad(U); div(phi,h) bounded Gauss upwind; '
            'div(phi,e) bounded Gauss upwind; div(phi,K) bounded Gauss upwind; div(phi,Ekp) bounded Gauss upwind; '
            'div(phi,k) bounded Gauss upwind; div(phi,omega) bounded Gauss upwind; div(phid,p) Gauss upwind; div(phiMRF,p) Gauss upwind; '
            'div(((rho*nuEff)*dev2(T(grad(U))))) Gauss linear; }\n'
            'laplacianSchemes { default Gauss linear limited 0.5; }\ninterpolationSchemes { default linear; }\n'
            'snGradSchemes { default limited 0.5; }\nwallDist { method meshWave; }')


def solution(spec):
    if supersonic(spec):
        return ('solvers { "(rho|rhoU|rhoE)" { solver diagonal; } '
                '"(U|e|h|k|omega)" { solver smoothSolver; smoother GaussSeidel; nSweeps 2; tolerance 1e-9; relTol 0.01; } }')
    target = spec.solver.residual_target
    transonic = 'yes' if spec.mach() > 0.7 else 'no'
    return ('solvers { p { solver GAMG; smoother GaussSeidel; tolerance 1e-8; relTol 0.01; } '
            '"(U|h|e|k|omega)" { solver smoothSolver; smoother symGaussSeidel; tolerance 1e-8; relTol 0.1; nSweeps 1; } '
            'rho { solver diagonal; } }\n'
            f'SIMPLE {{ nNonOrthogonalCorrectors 1; consistent no; transonic {transonic}; pMinFactor 0.1; pMaxFactor 2.0; '
            f'residualControl {{ p {target}; U {target}; h {target}; "(k|omega)" {target}; }} }}\n'
            'relaxationFactors { fields { p 0.3; rho 0.05; } equations { U 0.3; h 0.3; "(k|omega)" 0.7; } }')


def temperature_band(spec):
    """(min, max) K of the transonic temperature limiter: 0.3 and 3 times the free stream, well
    outside the stagnation (1 + 0.2 M²) and expansion temperatures of a transonic flow."""
    t = spec.compressible.temperature_k
    return max(50.0, 0.3*t), 3.0*t


def end_time_s(spec):
    """Supersonic simulated time: flow-throughs of the domain length along the free stream."""
    direction = np.asarray(spec.flow.velocity(), float)
    direction = direction/max(np.linalg.norm(direction), 1e-300)
    extent = np.abs(np.asarray(spec.domain.maximum, float) - np.asarray(spec.domain.minimum, float))
    return spec.compressible.flow_throughs*float(extent@np.abs(direction))/spec.flow.speed


def control(spec, functions, end, start_from='startTime'):
    """controlDict body. The transonic solve iterates like simpleFoam; the supersonic one marches
    in time with an adaptive, Courant-limited step to a settled state."""
    common = ('writeFormat binary; writePrecision 10; writeCompression off; timeFormat general; timePrecision 10;\n'
              f'runTimeModifiable false;\nfunctions {{ {functions} }}')
    if not supersonic(spec):
        return (f'application rhoSimpleFoam;\nstartFrom {start_from}; startTime 0; stopAt endTime; endTime {end}; deltaT 1;\n'
                f'writeControl timeStep; writeInterval {spec.solver.write_interval}; purgeWrite 0;\n' + common)
    duration = end_time_s(spec)
    return (f'application rhoCentralFoam;\nstartFrom {start_from}; startTime 0; stopAt endTime; endTime {duration:.8g}; '
            f'deltaT {duration*1e-6:.8g};\nadjustTimeStep yes; maxCo {spec.compressible.max_courant:g}; maxDeltaT {duration/100:.8g};\n'
            f'writeControl adjustableRunTime; writeInterval {duration/10:.8g}; purgeWrite 0;\n' + common)


def shock_refinement(spec, meta):
    """Supersonic: [(name, geometry entry, refinement entry)] for a cone along the Mach cone from
    the nose to the domain exit. The bow or oblique shock lies near this cone, so it is resolved
    without refining the whole domain."""
    if not supersonic(spec):
        return []
    direction = np.asarray(spec.flow.velocity(), float)
    direction = direction/np.linalg.norm(direction)
    lo, hi = (np.asarray(b, float) for b in meta['bounds'])
    center = (lo + hi)/2
    corners = np.array([[x, y, z] for x in (lo[0], hi[0]) for y in (lo[1], hi[1]) for z in (lo[2], hi[2])])
    along = (corners - center)@direction
    lateral = float(np.max(np.linalg.norm((corners - center) - np.outer(along, direction), axis=1)))
    nose = center + direction*float(along.min())
    low, high = np.asarray(spec.domain.minimum, float), np.asarray(spec.domain.maximum, float)
    box = np.array([[x, y, z] for x in (low[0], high[0]) for y in (low[1], high[1]) for z in (low[2], high[2])])
    start = nose - direction*0.05*spec.references.length
    length = float(np.max((box - start)@direction))
    angle = math.asin(min(1.0, 1/spec.mach()))
    radius1 = 1.1*lateral
    # Near a blunt body the shock stands off at a steeper angle than the Mach angle: 1.25 margin.
    radius2 = radius1 + 1.25*length*math.tan(angle)
    level = max(1, spec.mesh.surface_level - spec.mesh.wake_level_offset - 1)
    end = start + direction*length
    geometry = (f'shockCone {{ type searchableCone; point1 {vector(start)}; radius1 {radius1:.8g}; innerRadius1 0; '
                f'point2 {vector(end)}; radius2 {radius2:.8g}; innerRadius2 0; }}')
    return [('shockCone', geometry, f'shockCone {{ mode inside; levels ((1e15 {level})); }}')]


def supersonic_domain(bounds, direction, mach, length):
    """(minimum, maximum) of a compact supersonic domain: one length upstream, three downstream,
    and laterally wide enough for the Mach cone over most of the run (after Slipstream's
    supersonic_bounds; waves leave through the zeroGradient faces instead of reflecting)."""
    lo, hi = (np.asarray(b, float) for b in bounds)
    direction = np.asarray(direction, float)/np.linalg.norm(direction)
    size = hi - lo
    lateral_size = float(max(np.linalg.norm(size - (size@np.abs(direction))*np.abs(direction)), 1e-6))
    half = max(0.45*4*length*math.tan(math.asin(min(1.0, 1/mach))), 0.9*lateral_size)
    margin = max(half - lateral_size/2, 0.5*length)
    weight = np.abs(direction)
    upstream, downstream = 1.0*length, 3.0*length
    lower = margin*(1 - weight) + weight*np.where(direction > 0, upstream, downstream)
    upper = margin*(1 - weight) + weight*np.where(direction > 0, downstream, upstream)
    return lo - lower, hi + upper


def prepare(spec, folder, boundaries):
    """Overwrite the incompressible transport, fields, numerics and controlDict."""
    c = spec.compressible
    unsupported = sorted({b.kind for b in boundaries} - set(SUPPORTED_KINDS))
    if unsupported:
        raise ValueError('Compressible cases do not support these boundary kinds: ' + ', '.join(unsupported))
    (folder/'constant'/'transportProperties').unlink(missing_ok=True)
    write(folder, 'constant/thermophysicalProperties', thermophysical(spec))
    # A uniform free-stream start: with first-order reconstruction it reaches the free stream ahead
    # of the body within half a flow-through and stays stable; a start from rest was slower and failed
    # after one flow-through with vanLeer (docs/VALIDATION.md).
    fields = {'U': ('[0 1 -1 0 0 0 0]', vector(spec.flow.velocity()), 'volVectorField'),
              'p': ('[1 -1 -2 0 0 0 0]', repr(c.pressure_pa), 'volScalarField'),
              'T': ('[0 0 0 1 0 0 0]', repr(c.temperature_k), 'volScalarField')}
    if spec.flow.turbulence != 'laminar':
        fields['alphat'] = ('[1 -1 -1 0 0 0 0]', '0', 'volScalarField')
    entries = {name: '' for name in fields}
    for boundary in boundaries:
        values = field_entries(spec, boundary)
        for name in fields:
            entries[name] += f'{boundary.patch} {{ {values[name]} }}\n'
    for name, (dimensions, value, cls) in fields.items():
        write(folder, '0/' + name, f'dimensions {dimensions};\ninternalField uniform {value};\nboundaryField\n{{\n{entries[name]}}}', cls)
    write(folder, 'system/fvSchemes', schemes(spec))
    from .foam import GRADIENT_CACHE
    write(folder, 'system/fvSolution', solution(spec) + GRADIENT_CACHE)
    if not supersonic(spec):
        # rhoSimpleFoam's first SIMPLE iterations from a uniform Mach 0.8 start drove T negative
        # (iteration 50 on the pinned image); a temperature band far outside the physical range
        # kept every tried case running (docs/VALIDATION.md). It acts only on cells outside it.
        low, high = temperature_band(spec)
        write(folder, 'constant/fvOptions', f'limitT {{ type limitTemperature; active yes; selectionMode all; min {low:.6g}; max {high:.6g}; }}')
    free = c.state(spec.fluid.dynamic_viscosity)
    return {'solver': application(spec), 'regime': c.regime, 'mach': spec.mach(), 'pressure_pa': c.pressure_pa,
            'temperature_k': c.temperature_k, 'density': free['density'], 'speed_of_sound': free['speed_of_sound']}
