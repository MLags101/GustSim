"""Typed, reviewable common-use setup generators."""
import math
import numpy as np
from . import db, geometry, validation
from .models import Boundary, Compressible, Fluid, UseCase, Rotation, References, SimulationSpec


def unit(v):
    a = np.asarray(v, dtype=float)
    if np.linalg.norm(a) < 1e-12: raise ValueError('Direction must be nonzero')
    return a / np.linalg.norm(a)


def hydraulic_diameter(mesh, mask):
    """D_h = 4A/P of one planar cap (a surface group): A its area, P the length of its boundary
    edges (edges used by exactly one of its triangles). None when it cannot be measured."""
    faces = mesh.faces[mask]
    if not len(faces):
        return None
    area = float(mesh.area_faces[mask].sum())
    edges = np.sort(np.concatenate([faces[:, [0, 1]], faces[:, [1, 2]], faces[:, [2, 0]]]), axis=1)
    unique, counts = np.unique(edges, axis=0, return_counts=True)
    rim = unique[counts == 1]
    perimeter = float(np.linalg.norm(mesh.vertices[rim[:, 0]] - mesh.vertices[rim[:, 1]], axis=1).sum())
    if area <= 0 or perimeter <= 0:
        return None
    return 4*area/perimeter


def rotor_suggestion(identifier, request):
    meta = db.geometry(identifier)
    names = {p['name']:p['group'] for p in meta['patches']}
    if not request.patches or not set(request.patches) <= names.keys(): raise ValueError('Select known rotor surfaces')
    mesh, groups = geometry.load(identifier)
    selected = np.isin(groups, [names[p] for p in request.patches])
    points = mesh.vertices[np.unique(mesh.faces[selected])]
    axis = unit(request.axis)
    delta = points - np.asarray(request.origin)
    axial = delta @ axis
    radial = np.linalg.norm(delta - np.outer(axial, axis), axis=1)
    blade = max(float(radial.max()), 1e-5)
    return {'axis':axis.tolist(), 'origin':list(request.origin), 'blade_radius':blade,
            'radius':blade*1.15, 'length':max(float(np.abs(axial).max())*2*1.2, blade*.2),
            'patches':request.patches, 'stationary_patches':sorted(set(names)-set(request.patches))}


def place_ground(spec, bounds, ride_height, length=None):
    """Put the wind tunnel's bottom face (the ground) under the model at `ride_height`. At zero
    ride height the model sinks 0.5 % of its height into the ground so contact patches (tyres)
    form proper cells instead of a zero-thickness line contact. Used by presets and by batches
    that vary the ride height, so the recorded value always matches the compiled domain."""
    lo, hi = (np.asarray(b, dtype=float) for b in bounds)
    height = float(hi[2]-lo[2])
    length = length or float(max(hi-lo))
    bottom = lo[2]-ride_height if ride_height > 0 else lo[2]+0.005*height
    minimum = list(spec.domain.minimum); minimum[2] = bottom
    maximum = list(spec.domain.maximum); maximum[2] = max(maximum[2], hi[2]+5*height)
    spec.domain.minimum = tuple(minimum); spec.domain.maximum = tuple(maximum)
    point = np.asarray(spec.domain.fluid_point, dtype=float); point[2] = bottom+min(0.5*height, length*.25)
    spec.domain.fluid_point = tuple(point)
    spec.environment.ride_height_m = ride_height


def compressible_setup(spec, request):
    """Free stream of a compressible preset: ISA altitude or (p, T); speed from the Mach number
    (for a rotor, the axial inflow Mach number; the blade tips add their own speed)."""
    if request.kind == 'pipe':
        raise ValueError('Compressible flow is available for external objects and rotors, not internal flow')
    if request.kind == 'propeller' and request.regime != 'transonic':
        raise ValueError('A rotor runs in the transonic regime only')
    if request.fluid != 'air':
        raise ValueError('Compressible flow is for air')
    atmosphere = {'altitude_m': request.altitude_m} if request.altitude_m is not None else {
        key: value for key, value in (('pressure_pa', request.pressure_pa), ('temperature_k', request.temperature_k)) if value is not None}
    block = Compressible(regime=request.regime, **atmosphere)
    if request.mach is not None:
        spec.flow.speed = request.mach*block.state()['speed_of_sound']
    spec.compressible = block
    spec.fluid = block.fluid(spec.fluid.dynamic_viscosity)
    if request.regime == 'supersonic':
        # One stage from the free stream, marched in time: early stopping does not apply.
        spec.convergence.enabled = False


def generate(request):
    meta = db.geometry(request.geometry_id)
    spec = validation.defaults(request.geometry_id)
    spec.name = meta['filename'].rsplit('.',1)[0] + ' · ' + request.kind
    spec.use_case = UseCase(kind=request.kind, force_patches=request.patches)
    spec.flow.turbulence = request.turbulence
    spec.flow.speed = request.speed
    if request.fluid == 'water': spec.fluid = Fluid(name='water', density=998.2, dynamic_viscosity=.001002, speed_of_sound=1482)
    lo, hi = np.asarray(meta['bounds'])
    center, length = (lo+hi)/2, max(float(max(hi-lo)), validation.MIN_LENGTH)
    names = {p['name'] for p in meta['patches']}
    if not set(request.patches) <= names: raise ValueError('Unknown selected component surfaces')
    if request.kind == 'pipe':
        if request.inlet == request.outlet or not {request.inlet,request.outlet} <= names:
            raise ValueError('Choose different inlet and outlet surfaces on the prepared fluid envelope')
        if request.driving in ('speed','pressure') and request.speed <= 0:
            raise ValueError('A positive inlet speed or turbulence reference speed is required')
        mesh,groups = geometry.load(request.geometry_id)
        patch = next(p for p in meta['patches'] if p['name']==request.inlet)
        mask = groups==patch['group']
        area = float(mesh.area_faces[mask].sum())
        normal = -np.sum(mesh.face_normals[mask]*mesh.area_faces[mask,None],axis=0)
        direction = unit(normal)
        if np.linalg.norm(normal)/area < .99: raise ValueError('Guided pipe inlet must be planar; choose a planar cap')
        outpatch=next(p for p in meta['patches'] if p['name']==request.outlet)
        outmask=groups==outpatch['group']
        outarea=float(mesh.area_faces[outmask].sum())
        outnormal=np.sum(mesh.face_normals[outmask]*mesh.area_faces[outmask,None],axis=0)
        if outarea<=0 or np.linalg.norm(outnormal)/outarea<.99:
            raise ValueError('Guided pipe outlet must be planar; choose a planar cap')
        speed = request.flow_rate/area if request.driving=='flow' else request.speed
        spec.flow.speed = speed
        # Inlet turbulence length scale of developed duct flow, ≈0.07 D_h with D_h = 4A/P of the
        # inlet cap, instead of a fraction of the whole model's longest dimension.
        hydraulic = hydraulic_diameter(mesh, mask)
        if hydraulic:
            spec.flow.length_scale = 0.07*hydraulic
        spec.mode='internal';spec.domain.fluid_point=tuple(center)
        inlet = Boundary(patch=request.inlet, kind={'flow':'flow_inlet','speed':'velocity_inlet','pressure':'pressure_inlet'}[request.driving],
                         velocity=tuple(direction*speed), flow_rate=request.flow_rate, pressure_pa=request.inlet_pressure_pa)
        spec.boundaries=[Boundary(patch=p,kind='wall') for p in sorted(names-{request.inlet,request.outlet})]+[inlet,Boundary(patch=request.outlet,kind='pressure_outlet',pressure_pa=request.outlet_pressure_pa)]
        spec.use_case.force_patches = sorted(names-{request.inlet,request.outlet})
    elif request.kind=='aerodynamics':
        if request.speed <= 0: raise ValueError('Travel speed must be positive')
        if not request.patches: raise ValueError('Select the force-bearing components')
        direction = -unit(request.direction)
        lift = unit(request.lift_axis)
        if abs(float(direction@lift)) > 1e-6: raise ValueError('Lift direction must be perpendicular to travel direction')
        # Frontal area must follow the chosen travel direction, otherwise Cd is wrong for
        # every setup that is not aligned with +X.
        frontal=float(max(geometry.projected_area(geometry.load(request.geometry_id)[0],direction),validation.MIN_LENGTH**2))
        spec.references = References(area=frontal,length=length,origin=tuple(center),drag_axis=tuple(direction),lift_axis=tuple(lift))
        # Open far-field faces support arbitrary travel direction.
        spec.boundaries=[Boundary(patch=p,kind='freestream') for p in validation.DOMAIN_PATCHES]
        spec.boundaries += [Boundary(patch=p,kind='wall') for p in sorted(names)]
    else:
        if request.rpm == 0: raise ValueError('Rotor RPM must be nonzero')
        suggestion = rotor_suggestion(request.geometry_id, request)
        spec.rotation=Rotation(enabled=True,rpm=request.rpm,**suggestion)
        spec.mode='rotor'
        direction=unit(request.axis)
        spec.references.thrust_axis=tuple(-direction)
        spec.references.origin=tuple(request.origin)
        spec.boundaries=[Boundary(patch=p,kind='freestream') for p in validation.DOMAIN_PATCHES]
        spec.boundaries += [Boundary(patch=p,kind='wall') for p in sorted(names)]
    spec.flow.alpha_deg=math.degrees(math.atan2(direction[2],direction[0]))
    spec.flow.beta_deg=math.degrees(math.asin(float(np.clip(direction[1],-1,1))))
    if request.regime!='incompressible':
        compressible_setup(spec,request)
    if request.kind!='pipe':
        if request.regime=='supersonic':
            from .foam_compressible import supersonic_domain
            minimum,maximum=supersonic_domain((lo,hi),direction,spec.mach(),length)
            spec.domain.minimum,spec.domain.maximum=tuple(minimum),tuple(maximum)
        else:
            spec.domain.minimum=tuple(lo-length*3-np.maximum(-direction,0)*length*5)
            spec.domain.maximum=tuple(hi+length*3+np.maximum(direction,0)*length*5)
        spec.domain.fluid_point=tuple(np.asarray(spec.domain.minimum)+length*.5)
    if request.ground!='none':
        # The ground is the bottom face of the wind tunnel, below the model by the ride height.
        # At zero ride height the model sinks 0.5 % of its height into the ground so contact
        # patches (tyres) form proper cells instead of a zero-thickness line contact.
        if request.kind!='aerodynamics':raise ValueError('A ground plane applies to objects moving through a fluid')
        if abs(float(direction[2]))>1e-9 or np.linalg.norm(np.asarray(request.lift_axis,dtype=float)-np.array([0,0,1]))>1e-9:
            raise ValueError('On the ground, travel must be horizontal and lift must point up (+Z)')
        place_ground(spec,(lo,hi),request.ride_height_m,length)
        spec.environment.ground=request.ground
    # Speed, fluid and reference length are all known only now, so size the near-wall
    # layer against the flow the user actually chose rather than the geometry alone.
    spec.mesh.first_layer_m=validation.first_layer_thickness(spec)
    from .mesh_guidance import recommend
    spec.mesh.body_level=recommend(spec,meta)['body_level']
    # Guided setups are version 2: SIMPLEC numerics, load-convergence monitoring and mesh
    # reuse across physics-only changes. A tier resolves the mesh and solver settings.
    spec.schema_version=2
    if request.tier!='custom':
        from .mesh_tiers import resolve
        spec=resolve(spec,request.tier,meta)
        # One automatic new attempt, with recorded changes, when a mesh or solve fails for a known reason.
        spec.solver.auto_retry=1
    spec = SimulationSpec.model_validate(spec.model_dump())
    return {'spec':spec.model_dump(mode='json'), 'report':validation.validate(spec),
            'review':['Confirm model dimensions in metres', 'Confirm the point lies in the intended fluid volume', 'Confirm reference directions and selected surfaces', 'Mesh presets do not guarantee accuracy']}
