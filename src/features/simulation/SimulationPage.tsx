import { useEffect, useRef, useState, type ComponentType } from 'react';
import { Link, useLocation } from 'wouter';
import * as Tabs from '@radix-ui/react-tabs';
import { useQueryClient } from '@tanstack/react-query';
import { Activity, ArrowLeft, BarChart3, Boxes, Copy, Download, GitCompareArrows, Info, Lightbulb, PanelLeftClose, PanelLeftOpen, Pencil, Spline, Wind } from 'lucide-react';
import { isMissing, patch, post } from '../../api/client';
import { qk, useDocument, useForces, useInsights, useManifest, useRun, useSimulation } from '../../api/queries';
import { EmptyState, EvidenceStrip, ExperimentalBadge, LoadError, Spinner, Tip, cx, toast } from '../../ui';
import { StatusBadge } from '../dashboard/DashboardPage';
import { ProgressView, StageTimeline } from './ProgressView';
import { resultsNote } from './status';
import { duplicateWorkspace } from '../setup/duplicate';
import { FlowTab, useBuildPackage } from '../results/FlowTab';
import { ForcesTab } from '../results/ForcesTab';
import { InsightsTab } from '../results/InsightsTab';
import { CompareTab } from '../results/CompareTab';
import { DownloadsTab, ElementsTab, InfoTab, hasElements } from '../results/OtherTabs';
import { DesignTab } from '../results/DesignTab';
import { isShare } from '../../share/bundle';
import { usePreferences } from '../../state/preferences';
import { formatQuantity } from '../../lib/units';

const USE_CASE_LABEL: Record<string, string> = { aerodynamics: 'External aerodynamics', propeller: 'Rotor', pipe: 'Internal flow', custom: 'Custom' };
// Results sections in AirShaper's order: what the flow does, what to do about it, and the record.
const GROUPS: [string, string, ComponentType<{ size?: number; strokeWidth?: number; className?: string }>][][] = [
  [['flow', 'Flow', Wind], ['forces', 'Forces', BarChart3], ['elements', 'Elements', Boxes]],
  [['design', 'Design advice', Spline], ['insights', 'Insights', Lightbulb]],
  [['info', 'Info', Info], ['compare', 'Compare', GitCompareArrows], ['downloads', 'Report & downloads', Download], ['progress', 'Run', Activity]],
];
const ALL_TABS = GROUPS.flat();
// A shared report is read-only and offline: no comparisons, downloads or live run view.
const SHARE_HIDDEN = ['compare', 'downloads', 'progress'];
// Sections that are a full-bleed 3D view; the others scroll.
const FULL_BLEED = ['flow', 'forces', 'insights'];

export default function SimulationPage({ id, tab }: { id: string; tab?: string }) {
  const simulation = useSimulation(id);
  const sim = simulation.data;
  const resultsId = sim?.results_run_id || null;
  const run = useRun(resultsId);
  const packaged = !!run.data?.result?.package;
  const manifest = useManifest(resultsId, packaged);
  const forces = useForces(packaged ? resultsId : null);
  const insights = useInsights(packaged ? resultsId : null);
  const elements = useDocument<any>(resultsId, 'elements', packaged);
  const [, navigate] = useLocation();
  const client = useQueryClient();
  const [editing, setEditing] = useState(false);
  const [duplicating, setDuplicating] = useState(false);
  const packaging = useBuildPackage(resultsId);
  const { units, sectionNames, setSectionNames } = usePreferences();
  // The results package is written onto the solve run by a later job; the run itself is
  // already complete, so refresh it (and its documents) whenever the simulation advances.
  const progress = sim ? `${resultsId}/${sim.status}/${sim.stage}` : null;
  const seen = useRef<string | null>(null);
  useEffect(() => {
    if (!progress) return;
    if (seen.current !== null && seen.current !== progress && resultsId) {
      client.invalidateQueries({ queryKey: qk.run(resultsId) });
      client.invalidateQueries({ queryKey: ['document', resultsId] });
    }
    seen.current = progress;
  }, [client, progress, resultsId]);

  const problem = (title: string, query: { error: unknown; refetch: () => unknown }) => <div className="mx-auto w-full max-w-xl p-6"><LoadError title={title} error={query.error} onRetry={() => query.refetch()}> Trying again automatically.</LoadError></div>;
  if (!sim && simulation.isError) return isMissing(simulation.error)
    ? <EmptyState title="Simulation not found"><Link href="/" className="btn-primary mt-2">Back to simulations</Link></EmptyState>
    : problem('The simulation could not be loaded', simulation);
  if (sim && resultsId && !run.data && run.isError) return problem('The results could not be loaded', run);
  if (!sim || (resultsId && !run.data)) return <div className="grid flex-1 place-items-center"><Spinner label="Loading simulation" /></div>;
  const hasResults = !!resultsId && !!run.data;
  const showDesign = !!sim.setup_summary.design || !!run.data?.spec?.design?.enabled;
  const showElements = hasElements(elements.data, run.data);
  const TABS = ALL_TABS.filter(([key]) => (showDesign || key !== 'design') && (showElements || key !== 'elements') && !(isShare && SHARE_HIDDEN.includes(key)));
  const active = tab && TABS.some(([k]) => k === tab) ? tab : hasResults ? 'flow' : 'progress';
  const note = hasResults ? resultsNote(sim) : null;
  const legacy = hasResults && !packaged && sim.status === 'completed';

  async function duplicate() {
    setDuplicating(true);
    try {
      const workspace = await duplicateWorkspace(sim!);
      const project = await post<{ id: string }>('/projects', { name: `${sim!.name.slice(0, 110)} (variant)`, workspace });
      client.invalidateQueries({ queryKey: qk.projects });
      const same = workspace.origin?.basis === 'spec' && !workspace.origin.differs.length;
      toast.info(same ? 'The new draft has this simulation\'s settings; adjust it and launch a variant.' : 'A new draft was made, but it differs from this simulation. The setup page lists where.');
      navigate(`/setup/${project.id}`);
    } catch (e) { toast.error(e); setDuplicating(false); }
  }
  async function rename(name: string) {
    setEditing(false);
    if (!name.trim() || name === sim!.name) return;
    try { await patch(`/simulations/${sim!.id}`, { name }); client.invalidateQueries({ queryKey: ['simulation', sim!.id] }); } catch (e) { toast.error(e); }
  }

  const header = <header className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-line bg-surface px-3 py-2 sm:px-4">
    {!isShare && <Link href="/" className="btn-ghost btn-icon" aria-label="Back to simulations"><ArrowLeft size={18} /></Link>}
    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        {editing ? <input autoFocus className="input max-w-md py-1 font-semibold" defaultValue={sim.name} onBlur={(e) => rename(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') rename((e.target as HTMLInputElement).value); if (e.key === 'Escape') setEditing(false); }} />
          : <h1 className="truncate text-base font-semibold">{sim.name}</h1>}
        {!editing && !isShare && <button className="btn-ghost btn-icon p-1" aria-label="Rename" onClick={() => setEditing(true)}><Pencil size={13} /></button>}
        <StatusBadge status={sim.status} />{sim.experimental.length > 0 && <ExperimentalBadge />}
        {sim.tags.map((t) => <span key={t} className="chip">{t}</span>)}
      </div>
      <div className="flex flex-wrap items-center gap-x-3 text-xs text-muted">
        <span>{sim.geometry.filename}</span><span>{USE_CASE_LABEL[sim.setup_summary.use_case] || sim.setup_summary.use_case} · {sim.setup_summary.fluid} · {formatQuantity('speed', sim.setup_summary.speed_m_s, units.speed)}</span>
        <span>{sim.setup_summary.tier[0].toUpperCase() + sim.setup_summary.tier.slice(1)} accuracy</span>{sim.cells && <span>{sim.cells.toLocaleString()} cells</span>}{sim.convergence && <span>{sim.convergence}</span>}
      </div>
    </div>
    <EvidenceStrip block={sim.status_block} compact />
    {!isShare && <button className="btn-secondary btn-sm" disabled={duplicating} onClick={duplicate}><Copy size={14} />{duplicating ? 'Duplicating…' : 'Duplicate & edit'}</button>}
  </header>;

  if (!hasResults && sim.status !== 'completed') return <div className="flex min-h-0 flex-1 flex-col">
    {header}
    <div className="mx-auto w-full max-w-[1500px] flex-1 p-4"><ProgressView simulation={sim} /></div>
  </div>;

  return <div className="flex h-[calc(100dvh-3.5rem)] min-h-[32rem] flex-col">
    {header}
    {note && <div className="flex flex-wrap items-center gap-3 border-b border-line bg-surface/95 px-4 py-2 backdrop-blur"><StageTimeline simulation={sim} /><span className={note.tone === 'bad' ? 'text-xs text-danger' : note.tone === 'warn' ? 'text-xs text-warning' : 'hint'} role={note.tone === 'bad' ? 'alert' : undefined}>{note.text}</span>
          {note.action === 'package' && !isShare && <button className="btn-secondary btn-sm" disabled={packaging.building} onClick={packaging.build}>{packaging.building ? 'Queuing…' : 'Build the results again'}</button>}
          {note.action === 'run' && !isShare && <Link href={`/simulations/${id}/progress`} replace className="btn-secondary btn-sm">Open the run</Link>}</div>}
    <Tabs.Root value={active} onValueChange={(value) => navigate(`/simulations/${id}/${value}`, { replace: true })} orientation="vertical"
      className={cx('relative min-h-0 flex-1 bg-bg [--viewer-left:3.75rem]', sectionNames && 'xl:[--viewer-left:12.25rem]')}>
      <div className={cx('absolute left-3 top-3 z-20 flex max-h-[calc(100%-8rem)] flex-col gap-2 overflow-y-auto rounded-xl pb-4 [scrollbar-width:none]', sectionNames ? 'xl:w-44' : '')}>
        <Tabs.List className="contents" aria-label="Results" data-tour="results-tabs">
          {[GROUPS.slice(0, 2), GROUPS.slice(2)].map((card, i) => <div key={i} className="divide-y divide-line rounded-xl bg-surface/95 shadow-[var(--shadow-float)] backdrop-blur">
            {i === 0 && <div className="hidden p-1.5 xl:block"><button type="button" className="flex w-full items-center gap-2 rounded-lg px-2 py-1 text-xs text-muted hover:bg-surface-3 hover:text-ink" aria-pressed={sectionNames}
              aria-label={sectionNames ? 'Hide the section names' : 'Show the section names'} onClick={() => setSectionNames(!sectionNames)}>{sectionNames ? <PanelLeftClose size={16} /> : <PanelLeftOpen size={16} />}</button></div>}
            {card.map((group) => group.filter(([key]) => TABS.some(([k]) => k === key))).filter((group) => group.length).map((group) => <div key={group[0][0]} className="space-y-0.5 p-1.5">
              {group.map(([key, label, Icon]) => <Tip key={key} content={label}>
                <Tabs.Trigger value={key} aria-label={label} className={cx('relative flex h-8 w-8 items-center justify-center gap-2.5 rounded-lg text-[13px] font-medium transition-colors', sectionNames && 'xl:w-[10.25rem] xl:justify-start xl:px-2',
                  active === key ? 'bg-[var(--nav-active)] text-white' : 'text-ink-2 hover:bg-surface-3 hover:text-ink')}>
                  <Icon size={17} strokeWidth={1.75} className="shrink-0" />{sectionNames && <span className="hidden truncate xl:inline">{label}</span>}
                  {key === 'insights' && insights.data?.insights.length ? <span className={cx('absolute right-0.5 top-0 rounded-full px-1 text-[9px] font-semibold leading-4', active === key ? 'bg-white text-[var(--nav-active)]' : 'bg-accent text-white dark:text-slate-950', sectionNames && 'xl:right-2 xl:top-2')}>{insights.data.insights.length}</span> : null}
                </Tabs.Trigger></Tip>)}
            </div>)}
          </div>)}
        </Tabs.List>
      </div>
      {TABS.map(([key]) => <Tabs.Content key={key} value={key} className={cx('absolute inset-0 outline-none', !FULL_BLEED.includes(key) && 'overflow-y-auto scrollbar-thin')}>
          {FULL_BLEED.includes(key) ? section(key) : <div className="mx-auto w-full max-w-[1400px] p-4 pl-[calc(1rem+var(--viewer-left))]">{section(key)}</div>}
        </Tabs.Content>)}
    </Tabs.Root>
  </div>;

  function section(key: string) {
    const r = run.data;
    switch (key) {
      case 'flow': return r && <FlowTab run={r} manifest={manifest.data || null} legacy={legacy} forces={forces.data || null}
        problem={manifest.data ? null : packaged && manifest.isError ? { title: 'The results could not be loaded', detail: manifest.error instanceof Error ? manifest.error.message : null, label: 'Try again', retry: () => void manifest.refetch() }
          : !packaged && note?.action === 'package' ? { title: 'The results package is missing', detail: note.text, label: 'Build the results again', retry: packaging.build } : null} />;
      case 'forces': return r && <ForcesTab run={r} forces={forces.data || null} manifest={manifest.data || null} />;
      case 'elements': return r && <ElementsTab run={r} data={elements.data} />;
      case 'insights': return r && <InsightsTab run={r} manifest={manifest.data || null} insights={insights.data || null} />;
      case 'design': return resultsId && <DesignTab runId={resultsId} />;
      case 'compare': return r && <CompareTab run={r} manifest={manifest.data || null} />;
      case 'downloads': return r && <DownloadsTab run={r} manifest={manifest.data || null} />;
      case 'info': return r && <InfoTab simulation={sim!} run={r} />;
      case 'progress': return <ProgressView simulation={sim!} />;
      default: return null;
    }
  }
}
