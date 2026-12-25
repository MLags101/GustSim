"""Adjoint design advice and shape morphing for OpenCFD v2606 adjointOptimisationFoam.

Dictionaries follow the v2512/v2606 tutorials `sensitivityMaps` (one face-sensitivity map)
and `shapeOptimisation` (volumetric B-splines, steadyOptimisation). The primal solve is left
as it finished: sensitivity fields are copied back onto that time directory and any later
adjoint time is removed, so the results package still reads the steady solution.

Turbulence is laminar when the flow is laminar, and frozen k–ω SST otherwise (the adjoint
does not differentiate the turbulence model). Morphing is a separate attempt: it copies the
mesh, runs the optimisation, and keeps the cycle before the objective rises.

This module does not run a solver and does not claim that a map or a morphed shape matches
an experiment. The `adjoint_fd` and `morph_verification` gates stay not-executed until a
real comparison is recorded.
"""
import hashlib
import re
import shutil
from pathlib import Path

from . import foam

SENSITIVITY_SUFFIX = 'gustsim'


def objective_patches(spec):
    from .validation import objective_patches as patches
    return patches(spec)


def turbulence_treatment(spec):
    """How the adjoint treats turbulence. Frozen means the primal viscosity is held fixed."""
    if spec.flow.turbulence == 'laminar':
        return 'laminar'
    return 'frozen-kOmegaSST'


def direction(spec):
    axis = spec.references.drag_axis if spec.design.objective == 'drag' else spec.references.lift_axis
    return foam.vector(axis)


def patch_list(names):
    return ' '.join(f'"{name}"' for name in names)


def turbulence_dict(spec):
    """adjointTurbulence on only for laminar flow. SST keeps the frozen-viscosity assumption."""
    frozen = spec.flow.turbulence != 'laminar'
    return f'''adjointRASModel adjointLaminar;
adjointTurbulence {'off' if frozen else 'on'};
printCoeffs off;
'''


def optimisation_dict(spec, patches, morph=False):
    """Body of system/optimisationDict. `morph` selects the shape-update manager."""
    names = patch_list(patches)
    objective = spec.design.objective
    primal = f'''optimisationManager {'steadyOptimisation' if morph else 'singleRun'};

primalSolvers
{{
    op1
    {{
        active true;
        type incompressible;
        solver simple;
        solutionControls
        {{
            consistent yes;
            nIters {spec.design.iterations};
            residualControl
            {{
                "p.*" 1e-5;
                "U.*" 1e-5;
            }}
        }}
    }}
}}

adjointManagers
{{
    adjManager1
    {{
        primalSolver op1;
        adjointSolvers
        {{
            adjS1
            {{
                active true;
                type incompressible;
                solver adjointSimple;
                computeSensitivities true;
                objectives
                {{
                    type incompressible;
                    objectiveNames
                    {{
                        {objective}
                        {{
                            weight 1;
                            type force;
                            patches ({names});
                            direction {direction(spec)};
                            Aref {spec.references.area:.12g};
                            rhoInf {spec.fluid.density:.12g};
                            UInf {spec.flow.speed:.12g};
                        }}
                    }}
                }}
                ATCModel
                {{
                    ATCModel standard;
                    extraConvection 0;
                    nSmooth 0;
                    zeroATCPatchTypes (wall patch);
                    maskType pointCells;
                }}
                solutionControls
                {{
                    consistent yes;
                    nIters {spec.design.iterations};
                    residualControl
                    {{
                        "pa.*" 1e-5;
                        "Ua.*" 1e-5;
                    }}
                }}
            }}
        }}
    }}
}}
'''
    if not morph:
        return primal + f'''
optimisation
{{
    designVariables
    {{
        sensitivityType multiple;
        sensitivityTypes ( faceMap );
        patches ({names});
        faceMap
        {{
            sensitivityType surface;
            patches ({names});
            includeSurfaceArea true;
            smoothSensitivities true;
            meanRadiusMultiplier 2;
            suffix {SENSITIVITY_SUFFIX};
            iters 300;
        }}
    }}
}}
'''
    step = min(box.max_displacement_m for box in spec.elements.design_boxes)
    return primal + f'''
optimisation
{{
    designVariables
    {{
        type shape;
        shapeType volumetricBSplines;
        sensitivityType shapeFI;
        patches ({names});
        maxInitChange {step:.12g};
    }}
    updateMethod
    {{
        method BFGS;
        BFGS
        {{
            nSteepestDescent 1;
            etaHessian 1;
            scaleFirstHessian true;
        }}
        lineSearch
        {{
            type ArmijoConditions;
        }}
    }}
}}
'''


def _degree(count):
    return max(1, min(3, count - 1))


def dynamic_mesh_dict(spec):
    """Cartesian volumetric B-spline boxes. Boundary control points stay fixed."""
    blocks = []
    for box in spec.elements.design_boxes:
        lower = tuple(c - d / 2 for c, d in zip(box.center, box.dimensions))
        upper = tuple(c + d / 2 for c, d in zip(box.center, box.dimensions))
        nu, nv, nw = box.control_points
        confine = tuple('false' if free else 'true' for free in box.free_axes)
        blocks.append(f'''    {box.name}
    {{
        type cartesian;
        nCPsU {nu};
        nCPsV {nv};
        nCPsW {nw};
        degreeU {_degree(nu)};
        degreeV {_degree(nv)};
        degreeW {_degree(nw)};
        controlPointsDefinition axisAligned;
        lowerCpBounds {foam.vector(lower)};
        upperCpBounds {foam.vector(upper)};
        confineUMovement {confine[0]};
        confineVMovement {confine[1]};
        confineWMovement {confine[2]};
        confineBoundaryControlPoints true;
    }}''')
    return 'solver volumetricBSplinesMotionSolver;\n\nvolumetricBSplinesMotionSolverCoeffs\n{\n' + '\n'.join(blocks) + '\n}\n'


def extend_numerics(folder):
    """Add adjoint discretisation the primal solve does not use. Called after the primal has finished."""
    schemes = folder / 'system' / 'fvSchemes'
    text = schemes.read_text(encoding='utf-8')
    if 'div(-phi,Ua)' not in text:
        # The adjoint equations convect with -phi (fvm::div(-phi, Ua)), so the v2606 scheme names
        # are div(-phi,Ua), div(-phi,ka), div(-phi,wa) as in the adjointOptimisationFoam
        # tutorials. Unused names are harmless; the +phi spellings and both adjoint stress
        # spellings are kept so a solver variant never finds `default none` without an entry.
        extra = (' div(-phi,Ua) bounded Gauss linearUpwind grad(Ua); div(phi,Ua) bounded Gauss linearUpwind grad(Ua);'
                 ' div(-phi,ka) bounded Gauss upwind; div(-phi,wa) bounded Gauss upwind;'
                 ' div(phi,ka) bounded Gauss upwind; div(phi,wa) bounded Gauss upwind;'
                 ' div((nuEff*dev(grad(Ua).T()))) Gauss linear; div((nuEff*dev(T(grad(Ua))))) Gauss linear;'
                 ' div((nuEff*dev2(T(grad(Ua))))) Gauss linear;')
        needle = 'div((nuEff*dev2(T(grad(U))))) Gauss linear;'
        if needle not in text:
            raise RuntimeError('fvSchemes has no momentum divergence term to extend for the adjoint')
        schemes.write_text(text.replace(needle, needle + extra, 1), encoding='utf-8', newline='\n')
    solution = folder / 'system' / 'fvSolution'
    text = solution.read_text(encoding='utf-8')
    if '"(pa|Ua|ka|wa)' not in text:
        # ma (adjoint mesh movement) and da (adjoint eikonal) are solved while the surface
        # sensitivities are computed.
        extra = ' "(pa|Ua|ka|wa|nua|ma|da).*" { solver smoothSolver; smoother symGaussSeidel; tolerance 1e-8; relTol 0.1; }'
        solution.write_text(text.replace('solvers {', 'solvers {' + extra, 1), encoding='utf-8', newline='\n')


def continue_control(folder, extra_iterations):
    """Keep the finished primal fields and give the adjoint room to advance time."""
    path = folder / 'system' / 'controlDict'
    text = path.read_text(encoding='utf-8')
    times = [float(p.name) for p in folder.iterdir() if p.is_dir() and _is_time(p.name)]
    latest = max(times) if times else 0
    text = re.sub(r'startFrom\s+\w+;', 'startFrom latestTime;', text, count=1)
    text = re.sub(r'endTime\s+[^;]+;', f'endTime {latest + extra_iterations:g};', text, count=1)
    path.write_text(text, encoding='utf-8', newline='\n')
    stop = folder / 'gustsim.stop'
    if stop.is_file():
        stop.unlink()


def adjoint_boundary(boundary):
    """(Ua, pa) boundary entries for one compiled boundary (v2606 adjoint conditions)."""
    kind = boundary.kind
    if kind == 'symmetry':
        return 'type symmetryPlane;', 'type symmetryPlane;'
    if kind in ('wall', 'moving_wall', 'rotating_wall'):
        return 'type adjointWallVelocity; value uniform (0 0 0);', 'type zeroGradient;'
    if kind == 'slip':
        return 'type slip;', 'type zeroGradient;'
    if kind in ('velocity_inlet', 'flow_inlet'):
        return 'type adjointInletVelocity; value uniform (0 0 0);', 'type zeroGradient;'
    if kind in ('pressure_outlet', 'flow_outlet', 'pressure_inlet'):
        return 'type adjointOutletVelocity; value uniform (0 0 0);', 'type adjointOutletPressure; value uniform 0;'
    return 'type adjointFarFieldVelocity; value uniform (0 0 0);', 'type adjointFarFieldPressure; value uniform 0;'


def write_adjoint_fields(spec, folder, time_name):
    """Zero initial adjoint fields Ua and pa in the primal time the adjoint starts from."""
    target = Path(folder) / time_name
    velocity, pressure = '', ''
    for boundary in spec.boundaries:
        ua, pa = adjoint_boundary(boundary)
        velocity += f'{boundary.patch} {{ {ua} }}\n'
        pressure += f'{boundary.patch} {{ {pa} }}\n'
    foam.write(target, 'Ua', f'dimensions [0 1 -1 0 0 0 0];\ninternalField uniform (0 0 0);\nboundaryField\n{{\n{velocity}}}', 'volVectorField')
    foam.write(target, 'pa', f'dimensions [0 2 -2 0 0 0 0];\ninternalField uniform 0;\nboundaryField\n{{\n{pressure}}}', 'volScalarField')


def write_sensitivity(spec, folder):
    patches = objective_patches(spec)
    if not patches:
        raise ValueError('Design advice has no model wall to differentiate')
    folder = Path(folder)
    primal = latest_time_name(folder)
    if primal is not None:
        write_adjoint_fields(spec, folder, primal)
    foam.write(folder, 'system/optimisationDict', optimisation_dict(spec, patches, morph=False))
    # smoothSensitivities solves on a finite-area mesh of the sensitivity patches.
    foam.write(folder, 'system/finite-area/faSchemes',
               'ddtSchemes { default steadyState; }\ngradSchemes { default Gauss linear; }\ndivSchemes { default none; }\n'
               'laplacianSchemes { default Gauss linear corrected; }\ninterpolationSchemes { default linear; }\n'
               'snGradSchemes { default corrected; }')
    foam.write(folder, 'system/finite-area/faSolution',
               'solvers { ".*" { solver PCG; preconditioner DIC; tolerance 1e-8; relTol 0; } }')
    body = turbulence_dict(spec)
    foam.write(folder, 'constant/adjointTurbulenceProperties', body)
    foam.write(folder, 'constant/adjointRASProperties', body)
    extend_numerics(folder)
    continue_control(folder, spec.design.iterations)
    return patches


def write_morph(spec, folder):
    patches = objective_patches(spec)
    if not spec.elements.design_boxes:
        raise ValueError('Morphing needs at least one design box')
    folder = Path(folder)
    foam.write(folder, 'system/optimisationDict', optimisation_dict(spec, patches, morph=True))
    foam.write(folder, 'constant/dynamicMeshDict', dynamic_mesh_dict(spec))
    body = turbulence_dict(spec)
    foam.write(folder, 'constant/adjointTurbulenceProperties', body)
    foam.write(folder, 'constant/adjointRASProperties', body)
    extend_numerics(folder)
    solution = folder / 'system' / 'fvSolution'
    solution.write_text(solution.read_text(encoding='utf-8').replace(foam.GRADIENT_CACHE, ''), encoding='utf-8', newline='\n')  # the mesh moves
    control = folder / 'system' / 'controlDict'
    text = control.read_text(encoding='utf-8')
    text = re.sub(r'application\s+\w+;', 'application adjointOptimisationFoam;', text, count=1)
    text = re.sub(r'startFrom\s+\w+;', 'startFrom startTime;', text, count=1)
    text = re.sub(r'endTime\s+[^;]+;', f'endTime {spec.design.cycles:g};', text, count=1)
    # adjointOptimisationFoam runs no function objects; the moved mesh written after every cycle is
    # what a cycle's surface is read from. Iterations inside a cycle are sub-steps and write nothing.
    text = re.sub(r'writeInterval\s+[^;]+;', 'writeInterval 1;', text, count=1)
    control.write_text(text, encoding='utf-8', newline='\n')
    stop = folder / 'gustsim.stop'
    if stop.is_file():
        stop.unlink()
    return patches


def _is_time(name):
    try:
        float(name)
        return True
    except ValueError:
        return False


def discard_later_times(case, primal_name):
    """Drop adjoint time directories so a failed adjoint cannot hide the steady solution."""
    if not primal_name:
        return
    case = Path(case)
    for time_dir in list(case.iterdir()):
        # Only later times: 0 holds the initial fields the case (and the morph) starts from.
        if time_dir.is_dir() and _is_time(time_dir.name) and float(time_dir.name) > float(primal_name):
            shutil.rmtree(time_dir, ignore_errors=True)


def solver_tables(case):
    """Relative paths of every function-object table under postProcessing."""
    case = Path(case)
    root = case / 'postProcessing'
    return sorted(p.relative_to(case).as_posix() for p in root.rglob('*') if p.is_file()) if root.is_dir() else []


def park_tables(case, baseline):
    """Move tables written after `baseline` (the adjoint's primal iterations) to
    postProcessing_adjoint/, so loads, the convergence window and boundary values come from the
    steady solve alone. The raw tables are kept. Returns the moved paths."""
    case = Path(case)
    root = case / 'postProcessing'
    keep, moved = set(baseline), []
    if not root.is_dir():
        return moved
    for path in sorted(p for p in root.rglob('*') if p.is_file()):
        relative = path.relative_to(case).as_posix()
        if relative in keep:
            continue
        target = case / 'postProcessing_adjoint' / path.relative_to(root)
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(path), str(target))
        moved.append(relative)
    for folder in sorted((p for p in root.rglob('*') if p.is_dir()), key=lambda p: len(p.parts), reverse=True):
        if not any(folder.iterdir()):
            folder.rmdir()
    return moved


def latest_time_name(case):
    times = [p.name for p in Path(case).iterdir() if p.is_dir() and _is_time(p.name)]
    return max(times, key=float) if times else None


def park_sensitivity(case, primal_name):
    """Copy adjoint sensitivity fields onto the primal time and drop later adjoint times.

    The steady solution stays the latest time the results package reads. Returns the field
    names that were kept.
    """
    case = Path(case)
    copied = []
    primal = case / primal_name
    if not primal.is_dir():
        raise RuntimeError(f'Primal time {primal_name} is missing; the adjoint output was left untouched')
    for time_dir in list(case.iterdir()):
        if not time_dir.is_dir() or not _is_time(time_dir.name) or float(time_dir.name) <= float(primal_name):
            continue
        for field in time_dir.iterdir():
            if field.is_file() and ('Sens' in field.name or SENSITIVITY_SUFFIX in field.name):
                shutil.copy2(field, primal / field.name)
                copied.append(field.name)
        shutil.rmtree(time_dir)
    # A field written into the primal time directly is kept too.
    for field in primal.iterdir():
        if field.is_file() and ('Sens' in field.name or SENSITIVITY_SUFFIX in field.name):
            copied.append(field.name)
    return sorted(set(copied))


def best_cycle(values):
    """Index of the cycle to keep: the lowest objective before the first rise after an improvement.

    A later rise stops the series, matching the morphing rule. An empty history has no cycle.
    """
    if not values:
        return None
    best = 0
    for index in range(1, len(values)):
        if values[index] > values[best]:
            return best
        if values[index] < values[best]:
            best = index
    return best


def cycle_objectives(case, name):
    """Objective after each design cycle, from the solver's own table (cycle, J, JCycle), or None."""
    tables = sorted((Path(case) / 'optimisation' / 'objective').glob(f'*/{name}adjS1'))
    if not tables:
        return None
    rows = [line.split() for line in tables[-1].read_text(encoding='utf-8', errors='replace').splitlines() if line.strip() and not line.startswith('#')]
    return [float(row[1]) for row in rows if len(row) > 1]


def cycle_surface(case, cycle, patches):
    """STL bytes of the model walls in the mesh of a design cycle (1 is the starting shape)."""
    import numpy as np
    import trimesh
    from vtkmodules.util.numpy_support import vtk_to_numpy
    from vtkmodules.vtkCommonDataModel import vtkPolyData
    from vtkmodules.vtkFiltersCore import vtkAppendPolyData, vtkTriangleFilter
    from vtkmodules.vtkFiltersGeometry import vtkGeometryFilter
    from vtkmodules.vtkIOGeometry import vtkOpenFOAMReader
    folder = Path(case) / str(cycle)
    if cycle > 1 and not (folder / 'polyMesh' / 'points').is_file():
        raise ValueError(f'The solver wrote no mesh for cycle {cycle}')
    reader = vtkOpenFOAMReader()
    reader.SetFileName(str(Path(case) / 'gustsim.foam'))
    reader.SetSkipZeroTime(False)
    reader.UpdateInformation()
    reader.DisableAllCellArrays()
    reader.DisableAllPatchArrays()
    for name in patches:
        reader.SetPatchArrayStatus('patch/' + name, 1)
        reader.SetPatchArrayStatus(name, 1)
    reader.UpdateTimeStep(float(cycle))
    joined = vtkAppendPolyData()
    def walk(block, name=''):
        if block is None:
            return
        if hasattr(block, 'GetNumberOfBlocks'):
            for index in range(block.GetNumberOfBlocks()):
                info = block.GetMetaData(index)
                walk(block.GetBlock(index), info.Get(block.NAME()) if info is not None and info.Has(block.NAME()) else '')
        elif name in patches:
            surface = vtkGeometryFilter()
            surface.SetInputData(block)
            surface.Update()
            copy = vtkPolyData()
            copy.ShallowCopy(surface.GetOutput())
            joined.AddInputData(copy)
    walk(reader.GetOutput())
    if not joined.GetNumberOfInputConnections(0):
        raise ValueError('The morphed mesh has no model walls')
    triangles = vtkTriangleFilter()
    triangles.SetInputConnection(joined.GetOutputPort())
    triangles.Update()
    out = triangles.GetOutput()
    mesh = trimesh.Trimesh(vtk_to_numpy(out.GetPoints().GetData()).astype(float),
                           vtk_to_numpy(out.GetPolys().GetData()).reshape(-1, 4)[:, 1:], process=True)
    # Patch faces point out of the fluid, into the body.
    if mesh.is_watertight and mesh.volume < 0:
        mesh.invert()
    if not len(mesh.faces) or not np.isfinite(mesh.vertices).all():
        raise ValueError('The morphed surface has no usable triangles')
    return mesh.export(file_type='stl')


def summarise(faces, spec, adjoint_run=None):
    """design.json. The map itself lives on the surface as the `sensitivity` array.

    `sensitivity` is the change of the objective force per metre of inward normal displacement
    (OpenFOAM boundary normal, into the body) and per square metre of surface, N/m^3. The v2606
    sources fix this: objectiveForce divides the kinematic force by 0.5 UInf^2 Aref, and
    sensitivitySurface divides each face's derivative by its area; the results package restores
    the q*A factor. Negative (blue) predicts a lower objective when the surface moves inward;
    positive (red) when it moves outward. Moving a region by 1 mm changes the objective by the sum
    of value * face area * 0.001: a linear adjoint prediction, not a measured change.
    """
    import numpy as np
    treatment = turbulence_treatment(spec)
    values = np.asarray(faces.get('sensitivity', []), float) if faces else np.asarray([])
    usable = np.isfinite(values)
    finite = values[usable] if values.size else values
    summary = None
    if finite.size:
        inward = finite < 0
        area = np.asarray(faces['area'], float)[usable] if 'area' in faces else None
        summary = {
            'faces': int(finite.size),
            'min_n_per_m3': float(finite.min()),
            'max_n_per_m3': float(finite.max()),
            'inward_area_m2': float(area[inward].sum()) if area is not None else None,
            'inward_delta_n_per_mm': float((finite[inward]*area[inward]).sum() * 0.001) if area is not None and inward.any() else None,
            # Earlier names carried the wrong unit (N/m, and an area mean called N per mm).
            'min_n_per_m': None, 'max_n_per_m': None, 'mean_inward_delta_n_per_mm': None,
        }
    limitations = (
        f'{treatment} adjoint, objective {spec.design.objective}. Blue is a predicted decrease for a 1 mm inward '
        'move and red for a 1 mm outward move. The 1 mm figure is a linear estimate: the face sensitivity '
        '(N/m³) times face area, summed, times 0.001 m. It is not a finite-difference check and it is not an experimental result.'
    )
    return {
        'schema': 'gustsim.design/1',
        'objective': spec.design.objective,
        'turbulence': treatment,
        'iterations': spec.design.iterations,
        'field': 'sensitivity',
        'source_fields': (adjoint_run or {}).get('fields') or [],
        'convention': 'negative (blue) = move inward to reduce the objective; positive (red) = move outward',
        'summary': summary,
        'morph': (adjoint_run or {}).get('morph'),
        'limitations': limitations,
        'available': summary is not None,
    }


def enqueue_id(solve_id):
    return hashlib.sha256(f'{solve_id}:optimise:1'.encode()).hexdigest()[:32]
