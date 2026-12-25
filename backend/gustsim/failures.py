"""Known OpenFOAM failure signatures, translated into advice a user can act on.

The idea follows Slipstream's runner (MIT): a failed attempt keeps its raw error and logs, and
gains one plain-language explanation per recognised signature. Advice never changes a status
and never retries anything by itself (retry.py does that, as a new attempt).
"""
import re

# Every log header says "Floating point exception trapping enabled (FOAM_SIGFPE)"; only the handler
# or the kernel's message means that something was trapped.
TRAPPED = r'Floating point exception(?! trapping)|sigFpe::sigHandler'

SIGNATURES = [
    ('mesh_point_outside', r'is not inside the mesh or on a face or edge|Cannot find point .* in the mesh',
     'The fluid point (domain.fluid_point) is inside the body or outside the domain. Move it into open fluid.'),
    ('negative_temperature', r'Negative initial temperature|Maximum number of iterations exceeded',
     'The temperature went negative: the compressible solve diverged near a sharp tip or a coarse shock. '
     'Round or refine the tip, coarsen the surface mesh there, or lower the Courant limit.'),
    ('floating_point', TRAPPED,
     'The solver diverged (floating-point exception trapped). Use robust numerics with potential-flow initialisation, '
     'or improve the mesh quality around the reported region.'),
    ('mpi_slots', r'not enough slots available|There are not enough slots',
     'MPI refused to start that many processes. Lower solver.processes to the cores available to the worker (GUSTSIM_CPUS).'),
    ('out_of_memory', r'std::bad_alloc|\bKilled\b|memory ceiling',
     'The process ran out of memory. Lower mesh.max_cells, choose a coarser tier, or mesh in parallel.'),
    ('missing_patch_field', r'Cannot find patchField entry for',
     'A boundary field has no entry for one of the mesh patches. This is a case-compiler defect; '
     'export the case and report it.'),
    ('implausible_flow', r'implausible flow',
     'The plausibility guard stopped a non-physical solution. Check that the geometry is closed, that the '
     'inlet and outlet are on the right faces, and the mesh quality near the reported region.'),
]


def advise(root, error=''):
    """[{'code', 'detail'}] for every signature found in the error text or the attempt's logs."""
    texts = [str(error or '')]
    logs = root/'logs'
    if logs.is_dir():
        for path in sorted(logs.glob('*.log')):
            try:
                texts.append(path.read_text(errors='replace')[-20000:])
            except OSError:
                pass
    text = '\n'.join(texts)
    return [{'code': code, 'status': 'info', 'detail': detail}
            for code, pattern, detail in SIGNATURES if re.search(pattern, text)]
