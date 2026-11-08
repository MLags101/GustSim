# Third-party notices

## Slipstream

Parts of GustSim are adapted from Slipstream (https://github.com/OwenTWebb/slipstream, commit
`11a127c`, 2026-09-22): ideas, formulas, OpenFOAM dictionary settings and algorithms, re-implemented
inside GustSim's own case compiler, monitor and viewer. Each adapted module says so in its docstring.

| GustSim | Adapted from Slipstream |
|---|---|
| `backend/gustsim/guards.py` | Peak-velocity and load plausibility guard (`backend/app/runner.py`, `post.py`) |
| `backend/gustsim/failures.py` | Known-failure advice (`backend/app/runner.py` `_KNOWN_FAILURES`) |
| `backend/gustsim/geometry.py` `unit_hint` | Mesh-unit sanity hint (`frontend/src/lib/unitCheck.ts`) |
| `backend/gustsim/foam_compressible.py` | rhoSimpleFoam and rhoCentralFoam numerics (`foam_template_compressible/`, `foam_template_supersonic/`) and the compact supersonic domain (`foamcase.supersonic_bounds`) |
| `backend/gustsim/postpackage.py` `shocks` | Density-isosurface shock view and its weak/standard/strong compressions (`ondemand.py`) |
| `backend/gustsim/benchmarks.py` shock references | θ-β-M, Taylor–Maccoll and the outermost-compression shock-angle measurement (`examples/validation/supersonic.py`) |
| `src/lib/colormaps.ts` `schlieren` | Grey schlieren rendering suggested in `docs/ROADMAP_COMPRESSIBLE.md` |
| `src/viewer/effects.ts` | Flowing-dash streamlines and rim-glow iso-surfaces (`frontend/src/components/ResultViewer.tsx`), re-implemented per vertex for vtk.js |
| `src/features/results/FlowTab.tsx` slice sweep, face-the-slice, drag split | Slice sweep on a common range, camera locked to the slice normal and the results panel's drag split (`ResultViewer.tsx`, `ResultsPanel.tsx`) |
| `src/features/setup/RotorCard.tsx` place in 3D | Placing a rotor within its plane (`NewRunView.tsx` prop-disk dragging) |
| `backend/gustsim/foam_elements.py` `actuator_disks` | Fixed-thrust actuator-disk momentum source over a cylinder cellZone (`foamcase.write_prop_disks`) |
| `backend/gustsim/rotors.py` `detect_motors` | Multirotor motor detection from the footprint's distance transform (`props.py`), re-done in numpy |
| `backend/gustsim/trim.py` | Fixed-point forward-flight trim (`trim.py`); the pitching-moment balance and front/rear split are added here |
| `backend/gustsim/mesh_study.py` | Auto-stopping coarse-to-fine mesh sweep (`backend/app/mesh.py` `MeshSweepController`); GCI added from Celik et al. (2008) |

Slipstream is distributed under the MIT License:

```
MIT License

Copyright (c) 2026 Slipstream contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## OpenFOAM

GustSim runs OpenCFD OpenFOAM v2606 (https://www.openfoam.com) as a separate program in its
worker container. OpenFOAM is licensed under the GNU GPL v3; it is not linked into GustSim.
