import type { Simulation } from '../../api/types';

/** The batch member that owns the mesh this simulation waits for; null when the mesh is its own. */
export function meshOwner(simulation: Simulation): string | null {
  const owner = simulation.batch?.mesh_from ?? simulation.plan?.mesh_from ?? null;
  return owner && owner !== simulation.id && !simulation.stages.some((s) => s.kind === 'mesh') ? owner : null;
}

export interface ResultsNote { tone: 'progress' | 'warn' | 'bad'; text: string; action?: 'package' | 'run' }

/** What the bar above finished results says while the simulation is not complete. The results on
 *  screen come from a finished solve in every case. */
export function resultsNote(simulation: Simulation): ResultsNote | null {
  const { status, stage, error } = simulation;
  if (status === 'completed') return null;
  if (stage === 'package' && status === 'failed') return { tone: 'bad', action: 'package', text: `The results package could not be built${error ? `: ${error}` : ''}. The solution itself is complete and kept.` };
  if (stage === 'package' && status === 'cancelled') return { tone: 'warn', action: 'package', text: 'Building the results package was cancelled. The solution itself is complete and kept.' };
  if (status === 'failed') return { tone: 'bad', action: 'run', text: 'A later attempt failed; the results shown are from the last finished solve.' };
  if (status === 'cancelled') return { tone: 'warn', action: 'run', text: 'A later attempt was cancelled; the results shown are from the last finished solve.' };
  if (status === 'awaiting_review') return { tone: 'warn', action: 'run', text: 'A finer mesh is waiting for your review.' };
  if (stage === 'mesh' || stage === 'review') return { tone: 'progress', text: 'A finer mesh is being built from the last solution.' };
  if (stage === 'solve') return { tone: 'progress', text: 'Solving again on the finer mesh; the results shown are from the last finished solve.' };
  return { tone: 'progress', text: 'The results package and report are still being built.' };
}
