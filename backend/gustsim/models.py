"""SI configuration contract. No raw solver text is accepted by the API."""
import math
from typing import Literal
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

Vec3 = tuple[float, float, float]
Name = str

class Model(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

class Fluid(Model):
    name: Literal["air", "water", "custom"] = "air"
    density: float = Field(default=1.204, gt=0)
    dynamic_viscosity: float = Field(default=1.825e-5, gt=0)
    temperature_k: float = Field(default=293.15, gt=0)
    reference_pressure_pa: float = Field(default=101325, gt=0)
    vapor_pressure_pa: float = Field(default=2339, ge=0)
    speed_of_sound: float = Field(default=343, gt=0)

class Flow(Model):
    speed: float = Field(default=20, ge=0, le=2000)
    alpha_deg: float = Field(default=0, ge=-180, le=180)
    beta_deg: float = Field(default=0, ge=-90, le=90)
    turbulence: Literal["kOmegaSST", "laminar"] = "kOmegaSST"
    intensity: float = Field(default=0.01, gt=0, le=1)
    length_scale: float = Field(default=0.05, gt=0)

    def velocity(self) -> Vec3:
        a, b = math.radians(self.alpha_deg), math.radians(self.beta_deg)
        return (self.speed * math.cos(a) * math.cos(b), self.speed * math.sin(b), self.speed * math.sin(a) * math.cos(b))

class Domain(Model):
    minimum: Vec3 = (-3, -3, -3)
    maximum: Vec3 = (8, 3, 3)
    fluid_point: Vec3 = (-2, 0, 0)

    @model_validator(mode="after")
    def valid_bounds(self):
        if any(a >= b for a, b in zip(self.minimum, self.maximum)):
            raise ValueError("Each domain maximum must exceed its minimum")
        if any(not a < p < b for a, p, b in zip(self.minimum, self.fluid_point, self.maximum)):
            raise ValueError("Fluid point must lie strictly inside the domain")
        return self

class Boundary(Model):
    patch: str = Field(pattern=r"^[A-Za-z][A-Za-z0-9_]{0,80}$")
    kind: Literal["velocity_inlet", "flow_inlet", "pressure_inlet", "pressure_outlet", "flow_outlet", "wall", "moving_wall", "rotating_wall", "slip", "symmetry", "freestream"]
    velocity: Vec3 | None = None
    pressure_pa: float = 0
    flow_rate: float = Field(default=0.01, gt=0)
    origin: Vec3 = (0, 0, 0)
    axis: Vec3 = (1, 0, 0)
    rpm: float = 0

    @model_validator(mode="after")
    def axis_valid(self):
        if self.kind == "rotating_wall" and sum(x*x for x in self.axis) < 1e-12:
            raise ValueError("Rotating wall axis must be nonzero")
        return self

class Rotation(Model):
    enabled: bool = False
    origin: Vec3 = (0, 0, 0)
    axis: Vec3 = (1, 0, 0)
    rpm: float = Field(default=2000, ge=-100000, le=100000)
    radius: float = Field(default=0.6, gt=0)
    length: float = Field(default=0.5, gt=0)
    blade_radius: float = Field(default=0.5, gt=0)
    patches: list[str] = Field(default_factory=list)
    stationary_patches: list[str] = Field(default_factory=list)

    @model_validator(mode="after")
    def valid_rotation(self):
        mag = math.sqrt(sum(v*v for v in self.axis))
        if mag < 1e-12:
            raise ValueError("Rotation axis must be nonzero")
        self.axis = tuple(v / mag for v in self.axis)
        if self.enabled and (not self.patches or self.rpm == 0):
            raise ValueError("Select rotor surfaces and a nonzero RPM")
        if self.radius <= self.blade_radius:
            raise ValueError("Rotating region must extend beyond the blade tips")
        if set(self.patches) & set(self.stationary_patches):
            raise ValueError("Rotor and stationary surfaces cannot overlap")
        return self

class Mesh(Model):
    body_level: int = Field(default=0, ge=0, le=10)
    preset: Literal["draft", "standard", "refined"] = "standard"
    base_cells: int = Field(default=24, ge=8, le=200)
    surface_level: int = Field(default=2, ge=1, le=6)
    feature_level: int = Field(default=3, ge=1, le=7)
    layers: int = Field(default=3, ge=0, le=15)
    first_layer_m: float = Field(default=0.001, gt=0)
    expansion_ratio: float = Field(default=1.2, ge=1, le=2)
    max_cells: int = Field(default=2000000, ge=10000, le=30000000)
    wall_treatment: Literal["wall_function", "resolved"] = "wall_function"
    # v2. Defaults reproduce the v1 case exactly; a `tier` other than custom is resolved
    # into the numeric fields above by mesh_tiers.apply before validation and launch.
    tier: Literal["basic", "regular", "advanced", "custom"] = "custom"
    parallel: bool = True
    quality_profile: Literal["standard", "relaxed"] = "standard"
    n_cells_between_levels: int = Field(default=3, ge=1, le=10)
    nested_wake_boxes: int = Field(default=1, ge=0, le=3)
    wake_length_factor: float = Field(default=5, ge=1, le=20)
    # Levels between the surface and the first wake box; 1 is the v1 compiler.
    wake_level_offset: int = Field(default=1, ge=1, le=4)
    adaptive_cycles: int = Field(default=0, ge=0, le=3)
    adaptive_source: "AdaptiveSource | None" = None
    # Openings wider than a surface cell (leak.py): refuse them, mesh the surface as it is with a
    # leak check, or also accept flow inside open parts. External flow only.
    open_surfaces: Literal["refuse", "as_is", "flow_through"] = "refuse"

class Solver(Model):
    processes: int = Field(default=4, ge=1, le=64)
    iterations: int = Field(default=1000, ge=10, le=100000)
    write_interval: int = Field(default=100, ge=1, le=10000)
    residual_target: float = Field(default=1e-5, gt=0, le=0.1)
    timeout_minutes: int = Field(default=120, ge=1, le=10080)
    numerics: Literal["standard", "robust"] = "standard"
    initialise: Literal["uniform", "potential"] = "uniform"
    auto_retry: int = Field(default=0, ge=0, le=3)

class References(Model):
    area: float = Field(default=1, gt=0)
    length: float = Field(default=1, gt=0)
    origin: Vec3 = (0, 0, 0)
    drag_axis: Vec3 = (1, 0, 0)
    lift_axis: Vec3 = (0, 0, 1)
    thrust_axis: Vec3 = (-1, 0, 0)
    # v2: object frame (forces in model coordinates), axles for the front/rear lift split,
    # and named part groups whose loads are reported separately.
    object_forward: Vec3 | None = None
    object_up: Vec3 = (0, 0, 1)
    front_axle: Vec3 | None = None
    rear_axle: Vec3 | None = None
    force_groups: list["ForceGroup"] = Field(default_factory=list)

    @model_validator(mode="after")
    def axes(self):
        for field in ("drag_axis", "lift_axis", "thrust_axis"):
            vec = getattr(self, field)
            length = math.sqrt(sum(x*x for x in vec))
            if length < 1e-12:
                raise ValueError("Reference axes must be nonzero")
            setattr(self, field, tuple(x/length for x in vec))
        if abs(sum(a*b for a,b in zip(self.drag_axis, self.lift_axis))) > 1e-6:
            raise ValueError("Lift and drag axes must be orthogonal")
        return self

class Primitive(Model):
    shape: Literal["box", "cylinder", "tube", "sphere"] = "box"
    role: Literal["solid", "enclosure", "refinement", "rotation"] = "solid"
    name: str = Field(default="primitive", pattern=r"^[A-Za-z][A-Za-z0-9_]{0,40}$")
    center: Vec3 = (0, 0, 0)
    dimensions: Vec3 = (1, 1, 1)
    radius: float = Field(default=0.5, gt=0)
    inner_radius: float = Field(default=0.4, gt=0)
    length: float = Field(default=1, gt=0)
    axis: Vec3 = (1, 0, 0)

    @model_validator(mode="after")
    def valid_shape(self):
        if min(self.dimensions) <= 0 or sum(x*x for x in self.axis) < 1e-12:
            raise ValueError("Dimensions must be positive and axis nonzero")
        if self.shape == "tube" and self.inner_radius >= self.radius:
            raise ValueError("Tube inner radius must be smaller than outer radius")
        if self.role == "rotation" and self.shape != "cylinder":
            raise ValueError("Rotating regions must be cylinders")
        return self

class AdaptiveSource(Model):
    """Refinement surface derived from a solved attempt (adaptive mesh refinement)."""
    run_id: str = Field(pattern=r"^[a-f0-9]{32}$")
    sha256: str = Field(pattern=r"^[a-f0-9]{64}$")
    level: int = Field(default=1, ge=1, le=10)
    distance_m: float = Field(gt=0)


class ForceGroup(Model):
    name: str = Field(pattern=r"^[A-Za-z][A-Za-z0-9_]{0,40}$")
    patches: list[str] = Field(min_length=1)


def unit_vector(v, message="Direction must be nonzero"):
    length = math.sqrt(sum(x*x for x in v))
    if length < 1e-12:
        raise ValueError(message)
    return tuple(x/length for x in v)


class Environment(Model):
    """Ground plane under the model (bottom domain face). 'none' keeps the v1 far field."""
    ground: Literal["none", "static", "moving", "slip"] = "none"
    ride_height_m: float = Field(default=0, ge=-1, le=10)
    yaw_deg: float = Field(default=0, ge=-180, le=180)


class RotatingZone(Model):
    """An additional MRF zone. The legacy `rotation` block remains the zone named 'rotor'."""
    name: str = Field(pattern=r"^[A-Za-z][A-Za-z0-9_]{0,30}$")
    kind: Literal["propeller", "fan", "rim"] = "propeller"
    origin: Vec3 = (0, 0, 0)
    axis: Vec3 = (1, 0, 0)
    rpm: float = Field(ge=-100000, le=100000)
    radius: float = Field(gt=0)
    length: float = Field(gt=0)
    blade_radius: float = Field(gt=0)
    patches: list[str] = Field(min_length=1)

    @model_validator(mode="after")
    def valid_zone(self):
        self.axis = unit_vector(self.axis, "Rotating zone axis must be nonzero")
        if self.name == "rotor":
            raise ValueError("Zone name 'rotor' is reserved for the primary rotating region")
        if self.rpm == 0:
            raise ValueError("Rotating zones need a nonzero RPM")
        if self.radius <= self.blade_radius:
            raise ValueError("Rotating zone must extend beyond the blade tips")
        return self


class Wheel(Model):
    name: str = Field(pattern=r"^[A-Za-z][A-Za-z0-9_]{0,30}$")
    patches: list[str] = Field(min_length=1)
    center: Vec3
    axis: Vec3
    radius: float = Field(gt=0)
    rotating: bool = True

    @model_validator(mode="after")
    def valid_axis(self):
        self.axis = unit_vector(self.axis, "Wheel axis must be nonzero")
        return self


class ActuatorDisk(Model):
    """A propeller as a momentum source (experimental): a cylinder of cells that adds `thrust_n`
    to the air along -`axis`, so the vehicle is pushed along +`axis`. Uniform loading, no swirl;
    works in hover. Cheap for whole multirotors; MRF resolves the blades instead."""
    name: str = Field(pattern=r"^[A-Za-z][A-Za-z0-9_]{0,30}$")
    center: Vec3
    axis: Vec3 = (0, 0, 1)
    diameter_m: float = Field(gt=0, le=100)
    thickness_m: float | None = Field(default=None, gt=0)
    thrust_n: float = Field(ge=0, le=1e7)

    @field_validator("axis")
    @classmethod
    def axis_nonzero(cls, v):
        if sum(x*x for x in v) < 1e-12:
            raise ValueError("Disk axis must be nonzero")
        return v

    def thickness(self):
        return self.thickness_m or 0.15*self.diameter_m


class PorousZone(Model):
    """Heat-exchanger-like resistance from two measured (velocity m/s, pressure drop Pa) points."""
    name: str = Field(pattern=r"^[A-Za-z][A-Za-z0-9_]{0,30}$")
    center: Vec3
    axis: Vec3 = (1, 0, 0)
    up: Vec3 = (0, 0, 1)
    width_m: float = Field(gt=0)
    height_m: float = Field(gt=0)
    thickness_m: float = Field(gt=0)
    curve: tuple[tuple[float, float], tuple[float, float]]
    # Sideways resistance as a multiple of the through-flow one. explicitPorositySource puts the
    # tensor trace on the matrix diagonal, so large factors slow convergence (1000 needed thousands
    # of iterations on the v2606 smoke case; 10 converges in a few hundred and still channels the flow).
    transverse_factor: float = Field(default=10, ge=2, le=1e6)

    @model_validator(mode="after")
    def valid_zone(self):
        self.axis = unit_vector(self.axis, "Porous flow axis must be nonzero")
        up = unit_vector(self.up, "Porous up vector must be nonzero")
        if abs(sum(a*b for a, b in zip(self.axis, up))) > 0.99:
            raise ValueError("Porous up vector must not be parallel to the flow axis")
        (v1, p1), (v2, p2) = self.curve
        if not 0 < v1 < v2 or not 0 < p1 < p2:
            raise ValueError("Porous curve needs two points with increasing positive velocity and pressure drop")
        return self


class Opening(Model):
    patch: str = Field(pattern=r"^[A-Za-z][A-Za-z0-9_]{0,80}$")
    kind: Literal["inflow_velocity", "inflow_flow_rate", "total_pressure", "outflow_flow_rate", "outflow_pressure"]
    value: float


class DesignBox(Model):
    name: str = Field(pattern=r"^[A-Za-z][A-Za-z0-9_]{0,30}$")
    center: Vec3
    dimensions: Vec3
    control_points: tuple[int, int, int] = (6, 4, 4)
    free_axes: tuple[bool, bool, bool] = (True, True, True)
    max_displacement_m: float = Field(gt=0)

    @model_validator(mode="after")
    def valid_box(self):
        if min(self.dimensions) <= 0:
            raise ValueError("Design box dimensions must be positive")
        if not all(3 <= n <= 20 for n in self.control_points):
            raise ValueError("Design boxes need 3-20 control points per direction")
        if not any(self.free_axes):
            raise ValueError("Free at least one design-box displacement direction")
        return self


class Elements(Model):
    rotating_zones: list[RotatingZone] = Field(default_factory=list)
    wheels: list[Wheel] = Field(default_factory=list)
    porous: list[PorousZone] = Field(default_factory=list)
    openings: list[Opening] = Field(default_factory=list)
    design_boxes: list[DesignBox] = Field(default_factory=list)
    actuator_disks: list[ActuatorDisk] = Field(default_factory=list, max_length=16)

    @model_validator(mode="after")
    def unique_names(self):
        names = ([z.name for z in self.rotating_zones] + [w.name for w in self.wheels] + [p.name for p in self.porous]
                 + [b.name for b in self.design_boxes] + [d.name for d in self.actuator_disks])
        if len(set(names)) != len(names):
            raise ValueError("Element names must be unique")
        if len({o.patch for o in self.openings}) != len(self.openings):
            raise ValueError("Each opening surface can be configured once")
        return self


class Convergence(Model):
    """Force-history convergence detection and averaging (a stop condition when enabled).

    `tolerance` bounds the fitted change of each normalised load across the last third of the
    history (0.01 = 1 %); `averaging_tolerance` bounds the difference between the full and the
    first-half running mean of the averaging window."""
    enabled: bool = False
    min_iterations: int = Field(default=200, ge=20, le=100000)
    check_every: int = Field(default=10, ge=1, le=1000)
    tolerance: float = Field(default=0.01, gt=0, le=1)
    averaging_tolerance: float = Field(default=0.005, gt=0, le=1)
    averaging_min: int = Field(default=200, ge=10, le=100000)
    averaging_max: int = Field(default=2000, ge=10, le=100000)
    cap: int = Field(default=6000, ge=50, le=100000)
    stability_factor: float = Field(default=2.0, gt=0, le=100)
    monitor: Literal["auto", "drag", "lift", "thrust", "torque", "pressure_drop"] = "auto"

    @model_validator(mode="after")
    def ordered(self):
        if self.averaging_min > self.averaging_max:
            raise ValueError("Minimum averaging length exceeds the maximum")
        return self


class TimeControl(Model):
    mode: Literal["steady", "transient"] = "steady"
    duration_s: float | None = Field(default=None, gt=0)
    flow_throughs: float = Field(default=8, gt=0, le=100)
    max_courant: float = Field(default=2, gt=0, le=50)
    average_after_fraction: float = Field(default=0.3, ge=0, le=0.9)
    frames: int = Field(default=60, ge=0, le=300)
    scale_resolving: bool = False
    # Transient rotors use a sliding mesh instead of MRF. Steady runs ignore this.
    sliding_mesh: bool = False


class Compressible(Model):
    """Compressible air (experimental): transonic rhoSimpleFoam or supersonic rhoCentralFoam.

    The free stream is one (p, T) pair: the ISA 1976 atmosphere at `altitude_m` when given,
    otherwise the explicit values. SimulationSpec copies the derived density, viscosity and
    speed of sound into `fluid`, so coefficients, the Reynolds number and the loads all use one
    consistent state. `inviscid` solves the Euler equations (slip walls, no viscosity); it is
    for shock-angle checks, not for drag."""
    regime: Literal["transonic", "supersonic"] = "transonic"
    altitude_m: float | None = Field(default=None, ge=-500, le=47000)
    pressure_pa: float = Field(default=101325, gt=0, le=1e7)
    temperature_k: float = Field(default=288.15, ge=100, le=1000)
    gamma: float = Field(default=1.4, gt=1, le=1.67)
    gas_constant: float = Field(default=287.05287, gt=0)
    prandtl: float = Field(default=0.71, gt=0, le=10)
    prandtl_turbulent: float = Field(default=0.85, gt=0, le=10)
    transport: Literal["sutherland", "const"] = "sutherland"
    inviscid: bool = False
    # Supersonic (time-marching rhoCentralFoam): simulated time in domain flow-throughs, and
    # the acoustic Courant limit of the adaptive time step.
    flow_throughs: float = Field(default=3, gt=0, le=50)
    max_courant: float = Field(default=0.4, gt=0, le=1)
    # Supersonic reconstruction of the Kurganov flux. Second-order vanLeer failed on snappyHexMesh
    # meshes on the pinned v2606 image every way it was tried (docs/VALIDATION.md); first order is
    # stable and smears shocks over more cells.
    reconstruction: Literal["upwind", "vanLeer"] = "upwind"

    @model_validator(mode="after")
    def resolve_atmosphere(self):
        if self.altitude_m is not None:
            from .atmosphere import isa
            self.pressure_pa, self.temperature_k = isa(self.altitude_m)
        return self

    def state(self, viscosity=None):
        from .atmosphere import state
        return state(self.pressure_pa, self.temperature_k, self.gamma, self.gas_constant, self.transport, viscosity)

    def fluid(self, viscosity=None, vapor_pressure_pa=2339):
        """The free stream as a Fluid. Constant transport keeps the given viscosity."""
        free = self.state(viscosity)
        return Fluid(name="air", density=free["density"], dynamic_viscosity=free["dynamic_viscosity"],
                     temperature_k=free["temperature_k"], reference_pressure_pa=free["pressure_pa"],
                     vapor_pressure_pa=vapor_pressure_pa, speed_of_sound=free["speed_of_sound"])


class FreeSurface(Model):
    waterline_z: float
    water: Fluid = Field(default_factory=lambda: Fluid(name="water", density=998.2, dynamic_viscosity=1.002e-3, speed_of_sound=1482))
    air: Fluid = Field(default_factory=Fluid)
    gravity: Vec3 = (0, 0, -9.80665)
    symmetry_y0: bool = False


class DesignAdvice(Model):
    """Adjoint sensitivity on a finished steady solution, and optional shape morphing.

    Both are experimental. Morphing runs only when design boxes are also set. Neither
    result is a validated design change."""
    enabled: bool = False
    objective: Literal["drag", "lift"] = "drag"
    iterations: int = Field(default=400, ge=50, le=2000)
    cycles: int = Field(default=8, ge=1, le=20)


class Outputs(Model):
    sections_per_axis: tuple[int, int, int] = (21, 11, 11)
    rakes: tuple[int, int] = (7, 7)
    q_levels: tuple[float, ...] = (10.0, 100.0)
    noise: bool = True
    friction_lines: bool = True
    renders: bool = True

    @model_validator(mode="after")
    def bounded(self):
        if not all(0 <= n <= 60 for n in self.sections_per_axis) or not all(0 <= n <= 25 for n in self.rakes):
            raise ValueError("At most 60 sections per axis and 25 streamline rakes per direction")
        if not 0 < len(self.q_levels) <= 4 or any(q <= 0 for q in self.q_levels):
            raise ValueError("Give one to four positive normalized Q-criterion levels")
        return self


class UseCase(Model):
    kind: Literal['pipe', 'aerodynamics', 'propeller']
    version: Literal[1] = 1
    confirmed: bool = False
    force_patches: list[str] = Field(default_factory=list)
    references_confirmed: bool = False

class SimulationSpec(Model):
    project_id: str | None = Field(default=None, pattern=r'^[a-f0-9]{32}$')
    schema_version: Literal[1, 2] = 1
    name: str = Field(default="Untitled study", min_length=1, max_length=120)
    geometry_id: str = Field(pattern=r"^[a-f0-9]{32}$")
    mode: Literal["external", "internal", "rotor"] = "external"
    fluid: Fluid = Field(default_factory=Fluid)
    flow: Flow = Field(default_factory=Flow)
    domain: Domain = Field(default_factory=Domain)
    boundaries: list[Boundary] = Field(default_factory=list)
    rotation: Rotation = Field(default_factory=Rotation)
    mesh: Mesh = Field(default_factory=Mesh)
    solver: Solver = Field(default_factory=Solver)
    references: References = Field(default_factory=References)
    regions: list[Primitive] = Field(default_factory=list)
    use_case: UseCase | None = None
    # v2 additions; defaults reproduce v1 behaviour.
    environment: Environment = Field(default_factory=Environment)
    elements: Elements = Field(default_factory=Elements)
    convergence: Convergence = Field(default_factory=Convergence)
    time: TimeControl = Field(default_factory=TimeControl)
    free_surface: FreeSurface | None = None
    design: DesignAdvice = Field(default_factory=DesignAdvice)
    outputs: Outputs = Field(default_factory=Outputs)
    compressible: Compressible | None = None

    def mach(self):
        """Free-stream Mach number (inflow speed over the speed of sound)."""
        return self.flow.speed/self.fluid.speed_of_sound

    def rotating_zones(self):
        """All MRF zones: the legacy region as 'rotor', then the additional zones."""
        zones = []
        if self.rotation.enabled:
            r = self.rotation
            zones.append(RotatingZone.model_construct(name="rotor", kind="propeller", origin=r.origin, axis=r.axis, rpm=r.rpm,
                                                      radius=r.radius, length=r.length, blade_radius=r.blade_radius, patches=list(r.patches)))
        return zones + list(self.elements.rotating_zones)

    @model_validator(mode="after")
    def unique_patches(self):
        names = [b.patch for b in self.boundaries]
        if len(set(names)) != len(names):
            raise ValueError("Each patch must have exactly one boundary condition")
        if self.mode == "rotor" and not self.rotation.enabled:
            raise ValueError("Rotor mode requires an enabled MRF region")
        if any(r.role != "refinement" for r in self.regions):
            raise ValueError("Only refinement objects belong in regions; add solids to geometry and configure domain/rotation separately")
        if self.free_surface is not None and self.mode != "external":
            raise ValueError("Free-surface simulations use the external domain")
        if self.compressible is not None:
            if self.fluid.name != "air":
                raise ValueError("Compressible simulations are for air")
            if self.compressible.inviscid and self.flow.turbulence != "laminar":
                raise ValueError("An inviscid (Euler) simulation has no turbulence model; choose laminar")
            # The fluid is the free stream: one consistent (p, T, rho, mu, a) for every consumer.
            # Constant transport keeps the given viscosity (comparison with simpleFoam at low Mach).
            self.fluid = self.compressible.fluid(self.fluid.dynamic_viscosity, self.fluid.vapor_pressure_pa)
        return self

class Prepare(Model):
    component_surfaces: bool = False
    units: Literal["m", "mm", "cm", "in"] = "m"
    scale: float = Field(default=1, gt=0, le=1e6)
    rotation_deg: Vec3 = (0, 0, 0)
    translation: Vec3 = (0, 0, 0)
    repair: bool = False
    group_angle_deg: float = Field(default=35, gt=0, lt=180)
    merge_patches: list[str] = Field(default_factory=list)
    keep_patches: list[str] = Field(default_factory=list)
    merged_name: str = Field(default="selected", pattern=r"^[A-Za-z][A-Za-z0-9_]{0,40}$")
    cap_loops: list[int] = Field(default_factory=list)
    # Shrink-wrap: an approximation of last resort for assemblies conservative repair
    # cannot close. The resulting revision is labelled geometry_fidelity="wrapped".
    wrap: bool = False
    wrap_resolution: int = Field(default=256, ge=32, le=1024)
    wrap_close_gaps: int = Field(default=2, ge=0, le=64)
    # Clean, sew hairline gaps, and wrap only if the surface is still not closed.
    auto: bool = False
    # Show these components as their separate CAD faces again (inlets, outlets, rotor faces).
    split_parts: list[str] = Field(default_factory=list, max_length=50)

class ViewSpec(Model):
    kind: Literal["surface", "slice", "clip", "streamlines", "glyphs", "line", "probe"] = "surface"
    field: Literal["pressure_pa", "U", "vorticity", "yPlus"] = "pressure_pa"
    origin: Vec3 = (0, 0, 0)
    normal: Vec3 = (0, 0, 1)
    end: Vec3 = (1, 0, 0)
    seed_radius: float = Field(default=0.2, gt=0)
    resolution: int = Field(default=100, ge=2, le=2000)
    color_range: tuple[float, float] | None = None
    patches: list[str] = Field(default_factory=list)

    @field_validator('normal', check_fields=False)
    @classmethod
    def nonzero_normal(cls, v):
        if sum(x*x for x in v) < 1e-12: raise ValueError('Normal must be nonzero')
        return v

class Camera(Model):
    position: Vec3
    focal_point: Vec3
    view_up: Vec3

    @model_validator(mode='after')
    def usable(self):
        view = [a - b for a, b in zip(self.focal_point, self.position)]
        up = self.view_up
        cross = (view[1]*up[2] - view[2]*up[1], view[2]*up[0] - view[0]*up[2], view[0]*up[1] - view[1]*up[0])
        if sum(x*x for x in cross) <= 1e-12*sum(x*x for x in view)*sum(x*x for x in up):
            raise ValueError('The camera needs a viewing direction and an up direction that differ')
        return self


class VideoRequest(Model):
    """An MP4 of a packaged result. `layer` is a layer id of the results manifest; an orbit also
    takes 'streamlines' for all horizontal streamlines."""
    kind: Literal['slice_sweep', 'orbit', 'animation']
    layer: str | None = Field(default=None, pattern=r'^[A-Za-z0-9_.-]{1,60}$')
    axis: Literal['x', 'y', 'z'] = 'x'
    field: str | None = Field(default=None, pattern=r'^[A-Za-z0-9_]{1,40}$')
    range: tuple[float, float] | None = None
    seconds: float = Field(default=8, ge=4, le=20)
    camera: Camera | None = None
    size: Literal['720p', '1080p'] = '720p'

    @model_validator(mode='after')
    def ordered(self):
        if self.range is not None and not self.range[1] > self.range[0]:
            raise ValueError('The colour range needs a maximum above its minimum')
        return self


class PresetRequest(Model):
    geometry_id: str = Field(pattern=r'^[a-f0-9]{32}$')
    kind: Literal['pipe', 'aerodynamics', 'propeller']
    fluid: Literal['air', 'water'] = 'air'
    turbulence: Literal['kOmegaSST', 'laminar'] = 'kOmegaSST'
    speed: float = Field(default=10, ge=0)
    direction: Vec3 = (1, 0, 0)
    lift_axis: Vec3 = (0, 0, 1)
    inlet: str = ''
    outlet: str = ''
    driving: Literal['flow', 'speed', 'pressure'] = 'flow'
    flow_rate: float = Field(default=.01, gt=0)
    inlet_pressure_pa: float = 100
    outlet_pressure_pa: float = 0
    patches: list[str] = Field(default_factory=list)
    origin: Vec3 = (0, 0, 0)
    axis: Vec3 = (1, 0, 0)
    rpm: float = 2000
    tier: Literal['basic', 'regular', 'advanced', 'custom'] = 'custom'
    ground: Literal['none', 'static', 'moving', 'slip'] = 'none'
    ride_height_m: float = Field(default=0, ge=0, le=10)
    # Compressible air (experimental, external objects): give the Mach number or the speed, and
    # the ISA altitude or the free-stream pressure and temperature.
    regime: Literal['incompressible', 'transonic', 'supersonic'] = 'incompressible'
    mach: float | None = Field(default=None, gt=0, le=6)
    altitude_m: float | None = Field(default=None, ge=-500, le=47000)
    pressure_pa: float | None = Field(default=None, gt=0, le=1e7)
    temperature_k: float | None = Field(default=None, ge=100, le=1000)

class RotorSuggestion(Model):
    patches: list[str] = Field(min_length=1)
    origin: Vec3
    axis: Vec3

    @field_validator("axis")
    @classmethod
    def nonzero(cls, v):
        if sum(x*x for x in v) < 1e-12:
            raise ValueError("Normal must be nonzero")
        return v

class Sweep(Model):
    spec: SimulationSpec
    parameter: Literal["speed", "alpha_deg", "rpm", "surface_level"]
    values: list[float] = Field(min_length=1, max_length=30)


Mesh.model_rebuild()
References.model_rebuild()
SimulationSpec.model_rebuild()


StudyPath = Literal["flow.speed", "flow.alpha_deg", "flow.beta_deg", "environment.yaw_deg", "environment.ride_height_m",
                    "rotation.rpm", "mesh.tier", "geometry_id"]


def compiled_study_path(path):
    """The model is never turned in the wind tunnel (validation rejects a model yaw), so a yaw study
    would fail member by member. Say so at once and name the path that gives the same flow."""
    if path == "environment.yaw_deg":
        raise ValueError("Model yaw is not available; vary flow.beta_deg (sideslip) instead, which turns the wind")
    return path


class StudyParameter(Model):
    path: StudyPath
    values: list[float | str] = Field(min_length=1, max_length=30)

    @field_validator("path")
    @classmethod
    def available(cls, path):
        return compiled_study_path(path)


class Variant(Model):
    label: str = Field(min_length=1, max_length=80)
    overrides: dict[StudyPath, float | str] = Field(default_factory=dict)

    @field_validator("overrides")
    @classmethod
    def available(cls, overrides):
        for path in overrides:
            compiled_study_path(path)
        return overrides


class MeshStudy(Model):
    """Mesh-independence study (mesh_study.py): each level multiplies the background cells by
    `ratio`; the study stops when `metric` changes by less than `tolerance` between the two
    finest numerically converged levels, or after `max_levels` levels."""
    ratio: float = Field(default=1.4, ge=1.2, le=2.0)
    max_levels: int = Field(default=3, ge=2, le=5)
    tolerance: float = Field(default=0.02, gt=0, le=0.5)
    metric: Literal["auto", "cd", "cl", "drag_n", "thrust_n", "torque_nm", "pressure_drop_pa"] = "auto"


class Trim(Model):
    """Forward-flight trim of a multirotor with actuator disks (trim.py): the weight and centre of
    gravity; the speed and body axes come from the base configuration."""
    weight_n: float = Field(gt=0, le=1e7)
    cg: Vec3
    max_iterations: int = Field(default=6, ge=2, le=10)
    tolerance_deg: float = Field(default=0.75, gt=0, le=10)


class Batch(Model):
    """Several simulations from one base setup (AirShaper-style batch runs). Only whitelisted
    paths can vary, so a batch can never write arbitrary configuration. A mesh study refines
    the base mesh level by level and needs no parameters."""
    name: str = Field(min_length=1, max_length=120)
    base: SimulationSpec
    kind: Literal["sweep", "grid", "variants", "mesh_study", "trim"]
    parameters: list[StudyParameter] = Field(default_factory=list)
    variants: list[Variant] = Field(default_factory=list)
    mesh_study: MeshStudy | None = None
    trim: Trim | None = None
    tags: list[str] = Field(default_factory=list, max_length=20)
    auto_review: bool = True
    acknowledge_review: bool = False

    @model_validator(mode="after")
    def shape(self):
        if self.kind == "trim":
            if self.parameters or self.variants:
                raise ValueError("A trim study iterates the attitude; it takes no parameters or variants")
            if self.trim is None:
                raise ValueError("Give the weight and centre of gravity for the trim")
            if not self.base.elements.actuator_disks:
                raise ValueError("Trim needs actuator disks on the base configuration")
            return self
        if self.kind == "mesh_study":
            if self.parameters or self.variants:
                raise ValueError("A mesh study refines the base mesh; it takes no parameters or variants")
            if self.mesh_study is None:
                self.mesh_study = MeshStudy()
            return self
        if self.kind == "variants":
            if not 1 <= len(self.variants) <= 30:
                raise ValueError("Give one to thirty variants")
        elif not self.parameters or (self.kind == "sweep" and len(self.parameters) != 1):
            raise ValueError("A sweep varies one parameter; a grid varies one or more")
        count = 1
        for parameter in self.parameters:
            count *= len(parameter.values)
        if count > 30:
            raise ValueError("A batch is limited to thirty simulations")
        return self
