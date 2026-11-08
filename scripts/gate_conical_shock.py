"""Measurements for the conical_shock_cone gate: a 15 degree half-angle cone at Mach 2.

Runs inside the worker container (it solves with rhoCentralFoam):

  docker compose -f compose.yaml -f compose.dev.yaml run --rm --no-deps -T -e GUSTSIM_DATA=/tmp/g \\
      worker python /app/scripts/gate_conical_shock.py [processes=6] [timeout_minutes=720] > measurements.json
  python -m gustsim.benchmarks measurements.json --output benchmarks/results/conical_shock_cone.json

The case: a sharp cone (length 0.2 m) with its apex into a Mach 2 sea-level ISA stream, inviscid
(slip walls), supersonic preset domain and Mach-cone refinement, GustSim's default supersonic
numerics. The method was fixed before the run: the shock angle is the outermost cell compressed
above rho_inf*(1 + 0.10) at each axial station, fitted as r = s tan(beta) through the apex, over
30-90 % of the cone length (alongside the body, where the conical flow holds). Every cell is used
with r = its distance from the axis, since the flow is axisymmetric. The 5 % and 15 % thresholds
are reported with it, because the result depends on the threshold. The exact Taylor-Maccoll angle
is 33.91 degrees; the gate tolerance is 4 %.
"""
import json
import math
import re
import subprocess
import sys
from pathlib import Path

import numpy as np
import trimesh

from gustsim import config, db, geometry, presets
from gustsim.benchmarks import conical_shock_angle, shock_angle_from_samples
from gustsim.models import PresetRequest, SimulationSpec
from gustsim.worker import process_job

HALF_ANGLE, LENGTH, MACH = 15.0, 0.2, 2.0
THRESHOLDS = (0.05, 0.10, 0.15)
GATE_THRESHOLD = 0.10
RANGE = (0.3, 0.9)


def log(*items):
    print(*items, file=sys.stderr, flush=True)


def cone():
    """Apex at x = +LENGTH/2 pointing upstream (+x); the flow comes from +x (travel +x)."""
    mesh = trimesh.creation.cone(radius=LENGTH*math.tan(math.radians(HALF_ANGLE)), height=LENGTH, sections=96)
    mesh.apply_translation((0, 0, -LENGTH/2))  # base at z = -L/2, apex at z = +L/2
    mesh.apply_transform(trimesh.transformations.rotation_matrix(math.pi/2, (0, 1, 0)))  # +z -> +x
    return mesh


def internal(path):
    text = Path(path).read_text(errors='replace')
    match = re.search(r'internalField\s+nonuniform\s+List<(\w+)>\s*\n?(\d+)\s*\n?\(', text)
    if not match:
        raise RuntimeError(f'{path} is not an ASCII nonuniform field')
    count, body = int(match.group(2)), text[match.end():]
    if match.group(1) == 'scalar':
        return np.array(body.split(None, count)[:count], dtype=float)
    return np.array([[float(x) for x in t.split()] for t in re.findall(r'\(([^()]*)\)', body)[:count]])


def main():
    db.initialize()
    g = geometry.import_file('cone15.stl', cone().export(file_type='stl'), units='m')
    names = [p['name'] for p in g['patches']]
    request = PresetRequest(geometry_id=g['id'], kind='aerodynamics', patches=names, regime='supersonic', mach=MACH,
                            altitude_m=0, turbulence='laminar', tier='basic', direction=(1, 0, 0))
    spec = SimulationSpec.model_validate(presets.generate(request)['spec'])
    spec.use_case.confirmed = True
    data = spec.model_dump()
    data['compressible']['inviscid'] = True
    data['compressible']['flow_throughs'] = 2.0
    data['solver']['processes'] = int(sys.argv[1]) if len(sys.argv) > 1 else 6
    # About 0.7 M cells marched for 2 flow-throughs takes longer than the 120 min default budget.
    data['solver']['timeout_minutes'] = int(sys.argv[2]) if len(sys.argv) > 2 else 720
    spec = SimulationSpec.model_validate(data)
    job = db.enqueue(spec.model_dump(), 'solve')
    db.claim()
    process_job(job)
    run = db.run(job['id'])
    log('run', run['status'], run['error'], (run['result'].get('mesh_summary') or {}).get('cell_count'))
    if run['status'] != 'completed':
        raise SystemExit('The cone run did not complete: ' + str(run['error']))
    case = config.DATA/'runs'/job['id']
    shell = 'source /usr/lib/openfoam/openfoam2606/etc/bashrc >/dev/null 2>&1; cd "$1"; foamFormatConvert -latestTime >/dev/null 2>&1; postProcess -func writeCellCentres -latestTime >/dev/null 2>&1'
    subprocess.run(['bash', '-c', shell, 'convert', str(case)], check=True)
    latest = max((p for p in case.iterdir() if p.is_dir() and re.fullmatch(r'[0-9.eE+-]+', p.name) and p.name != '0'), key=lambda p: float(p.name))
    centres, rho = internal(latest/'C'), internal(latest/'rho')
    apex = LENGTH/2
    s = apex - centres[:, 0]
    r = np.hypot(centres[:, 1], centres[:, 2])
    rho_inf = spec.fluid.density
    window = (RANGE[0]*LENGTH, RANGE[1]*LENGTH)
    angles = {f'{t:g}': shock_angle_from_samples(s, r, rho, rho_inf, threshold=t, axial_range=window) for t in THRESHOLDS}
    reference = conical_shock_angle(MACH, HALF_ANGLE)
    log('angles', angles, 'reference', reference)
    print(json.dumps({
        'benchmark': 'conical_shock_cone', 'gate': 'conical_shock_cone', 'mach': MACH, 'cone_half_angle_deg': HALF_ANGLE,
        'shock_angle_deg': angles[f'{GATE_THRESHOLD:g}'],
        'provenance': {
            'method': 'Outermost cell above rho_inf (1 + 0.10) per axial station, r = s tan(beta) through the apex, '
                      '30-90 % of the cone length, all cells (axisymmetric); fixed before the run',
            'angles_by_threshold_deg': angles, 'taylor_maccoll_deg': reference, 'run_id': job['id'],
            'cells': (run['result'].get('mesh_summary') or {}).get('cell_count'), 'time_s': float(latest.name),
            'case': {'length_m': LENGTH, 'mach': MACH, 'atmosphere': 'ISA sea level', 'viscosity': 'inviscid (slip walls)',
                     'numerics': f"rhoCentralFoam, Kurganov, {spec.compressible.reconstruction} reconstruction",
                     'tier': spec.mesh.tier, 'flow_throughs': spec.compressible.flow_throughs},
            'numerical_status': run['result'].get('numerical_status')}}, indent=2))


if __name__ == '__main__':
    main()
