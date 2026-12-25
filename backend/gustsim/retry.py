"""Automatic retry plans: evidence-driven setting changes applied to a *new* attempt.

A failed attempt is never modified. Each rule names the evidence it reacts to and the exact
setting changes, which the new attempt records (retry_reason, result.changes).
"""
import copy
import re

from .failures import TRAPPED


def _log(root, name):
    path = root / 'logs' / name
    try:
        return path.read_text(errors='replace') if path.is_file() else ''
    except OSError:
        return ''


def _set(spec, path, value):
    target = spec
    for key in path[:-1]:
        target = target[key]
    old = target.get(path[-1])
    target[path[-1]] = value
    return {'path': '.'.join(path), 'from': old, 'to': value}


def plan(kind, spec, error, result, root):
    """Return (reason, changes, new_spec, new_kind) or None when no rule applies.

    `spec` is the failed attempt's spec dict; it is copied, never changed in place."""
    text = str(error or '')
    if any(s in text for s in ('Cancelled', 'time limit', 'interrupted')):
        return None
    new = copy.deepcopy(spec)
    changes = []
    summary = (result or {}).get('mesh_summary') or {}
    codes = {f['code']: f['status'] for f in summary.get('findings', [])}
    solve_log = _log(root, 'solve.log')
    # The kernel's out-of-memory killer ends a process with signal 9 (exit code 137 from a shell or
    # mpirun). That is not divergence: robust numerics at the same size would be killed again.
    killed = re.search(r'exit code (137|-9)\b', text) or any(re.search(r'\bKilled\b|signal 9\b', _log(root, name)[-2000:])
                                                             for name in ('meshing.log', 'solve.log', 'solve_startup.log', 'transient.log'))
    if 'memory ceiling' in text or killed:
        changes.append(_set(new, ('mesh', 'parallel'), True))
        changes.append(_set(new, ('mesh', 'max_cells'), max(10000, int(spec['mesh']['max_cells']*0.8))))
        return 'The process ran out of memory; mesh in parallel with a smaller cell budget', changes, new, 'mesh' if kind != 'case' else kind
    if codes.get('mesh_boundaries') == 'fail':
        # Finer cells at the surface keep thin parts. The refinement box around the body only helps
        # when it is finer than the surface level, so raising it alone often changed nothing.
        for name, limit in (('surface_level', 6), ('feature_level', 7)):
            current = int(spec['mesh'].get(name) or 1)
            if current < limit:
                changes.append(_set(new, ('mesh', name), current + 1))
        if int(spec['mesh'].get('body_level') or 0) > int(spec['mesh'].get('surface_level') or 0):
            changes.append(_set(new, ('mesh', 'body_level'), min(10, int(spec['mesh']['body_level']) + 1)))
        if not changes:
            return None
        return 'Surfaces disappeared from the mesh; refine the surface', changes, new, 'mesh'
    if codes.get('mesh_quality') == 'fail':
        changes.append(_set(new, ('mesh', 'quality_profile'), 'relaxed'))
        changes.append(_set(new, ('mesh', 'layers'), max(0, int(spec['mesh']['layers']) - 1)))
        return 'Mesh quality limits failed; relax snapping and layer controls (the acceptance gate is unchanged)', changes, new, 'mesh'
    if kind == 'solve' and (re.search(TRAPPED + r'|\b[nN]a[nN]\b', solve_log) or 'solve failed' in text):
        # The robust profile and potentialFoam are incompressible; a diverged compressible solve
        # keeps its failure advice (failures.py) instead of a retry that would change nothing.
        if spec.get('compressible'):
            return None
        if spec['solver'].get('numerics') == 'robust' and spec['solver'].get('initialise') == 'potential':
            return None
        changes.append(_set(new, ('solver', 'numerics'), 'robust'))
        changes.append(_set(new, ('solver', 'initialise'), 'potential'))
        return 'The solver diverged; restart with first-order startup numerics and potential-flow initialisation', changes, new, 'solve'
    return None
