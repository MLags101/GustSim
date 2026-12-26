import { useEffect, useMemo, useRef, useState } from 'react';
import { Move3d, Rotate3d, Undo2 } from 'lucide-react';
import type { Geometry } from '../../api/types';
import type { GizmoTarget, Pose } from '../../viewer/gizmo';
import { cx } from '../../ui';
import { gizmoTarget, isTurned, lastUndoable, read, valuesFrom, written, type Change, type GizmoId, type Scene, type Turned, type Values } from './gizmos';
import type { SetupState } from './useSetup';

/** Turns the drag handles of one element on or off. */
export function GizmoButton({ s, id, name }: { s: Pick<SetupState, 'gizmo' | 'setGizmo'>; id: GizmoId; name: string }) {
  const on = s.gizmo === id, Icon = id === 'model' ? Rotate3d : Move3d, text = id === 'model' ? 'Rotate in 3D' : 'Move in 3D';
  return <button type="button" className={cx(on ? 'btn-primary' : 'btn-secondary', 'btn-sm shrink-0')} aria-pressed={on} aria-label={`${text}: ${name}`} onClick={() => s.setGizmo(on ? null : id)}>
    <Icon size={14} />{on ? 'Done' : text}</button>;
}

const typing = (e: KeyboardEvent) => e.target instanceof HTMLElement && (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) || e.target.isContentEditable);

/** The handles of the chosen element, what a drag writes to the setup, and undo. */
export function useGizmo(s: SetupState, transform: Turned, setTransform: (t: Turned) => void) {
  const geometry = s.geometry.data as Geometry | undefined, intent = s.intent, region = (s.spec as any)?.rotation, id = s.gizmo;
  const scene = useMemo<Scene | null>(() => (geometry && intent ? { geometry, intent, elements: s.overrides.elements || {}, transform, region } : null), [geometry, intent, s.overrides.elements, transform, region]);
  // Elements are placed on the stored model, so a turn that is only previewed has to be settled first.
  const blocked = !!id && id !== 'model' && isTurned(transform);
  const target = useMemo<GizmoTarget | null>(() => (id && scene && !blocked ? gizmoTarget(id, scene) : null), [id, scene, blocked]);
  const [history, setHistory] = useState<Change[]>([]);
  const start = useRef<{ target: GizmoTarget; scene: Scene } | null>(null);
  const undoable = useMemo(() => (scene ? lastUndoable(history, scene) : -1), [history, scene]);

  useEffect(() => { setHistory([]); s.setGizmo(null); }, [geometry?.id]);
  // Adding or removing an element moves the others in their list: the handles would jump to one of them.
  const lengths = (['rotating_zones', 'porous', 'actuator_disks', 'design_boxes'] as const).map((list) => s.overrides.elements?.[list]?.length || 0).join();
  useEffect(() => { if (id && id !== 'model' && id !== 'rotor') s.setGizmo(null); }, [lengths]);
  useEffect(() => { if (id && scene && !blocked && !target) s.setGizmo(null); }, [id, scene, blocked, target]);

  function write(which: GizmoId, values: Values) {
    if (which === 'model') setTransform({ ...transform, ...values } as Turned);
    else if (which === 'rotor') s.setIntent(values);
    else s.setElements((now) => written(which, values, now));
  }
  const begun = () => (start.current ||= target && scene ? { target, scene } : null);
  function onMove(pose: Pose) {
    const from = begun();
    // The model is drawn by the 3D view; elements are drawn with the handles until they are let go.
    if (from && id === 'model') write(id, valuesFrom(id, from.target, pose, from.scene));
  }
  function onEnd(pose: Pose) {
    const from = begun();
    start.current = null;
    if (!from || !id) return;
    const after = valuesFrom(id, from.target, pose, from.scene), before = read(id, Object.keys(after), from.scene);
    if (!before || JSON.stringify(after) === JSON.stringify(before)) return;
    write(id, after);
    setHistory((h) => [...h.slice(-19), { id, before, after }]);
  }
  function onCancel() {
    const from = start.current;
    start.current = null;
    if (from && id === 'model') setTransform(from.scene.transform);
  }
  function undo() {
    const change = history[undoable];
    if (!change) return;
    write(change.id, change.before);
    setHistory(history.slice(0, undoable));
  }
  const keys = useRef({ undo, can: undoable >= 0, close: () => s.setGizmo(null), open: !!id });
  keys.current = { undo, can: undoable >= 0, close: () => s.setGizmo(null), open: !!id };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || typing(e) || document.querySelector('[role="dialog"]')) return;
      if (e.key === 'Escape' && keys.current.open) keys.current.close();
      else if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'z' && keys.current.can) { e.preventDefault(); keys.current.undo(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return { id, target, blocked, onMove, onEnd, onCancel, undo, canUndo: undoable >= 0 };
}

/** What the handles do, next to them, with undo and a way out. */
export function GizmoBar({ gizmo, onReset, onClose }: { gizmo: ReturnType<typeof useGizmo>; onReset: () => void; onClose: () => void }) {
  if (!gizmo.id) return null;
  const { target, blocked } = gizmo;
  const text = blocked ? 'The model has a rotation or scale that is not applied yet. Apply it as a new revision, or reset it, before moving elements.'
    : target && [target.move && 'Arrows move', target.turn && 'rings turn by 5° (Shift: freely)', target.sizes.length > 0 && 'squares resize'].filter(Boolean).join(', ').replace(/^./, (c) => c.toUpperCase()) + '. Esc cancels a drag.';
  return <div className="absolute bottom-3 left-1/2 flex w-max max-w-[calc(100%-1.5rem)] -translate-x-1/2 items-center gap-2 rounded-xl bg-surface/95 px-3 py-1.5 text-xs text-ink-2 shadow-[var(--shadow-float)] backdrop-blur" role="group" aria-label="Drag handles">
    <span>{text}</span>
    {blocked ? <button className="btn-secondary btn-sm shrink-0" onClick={onReset}>Reset rotation</button>
      : <button className="btn-secondary btn-sm shrink-0" disabled={!gizmo.canUndo} title="Undo the last drag (Ctrl+Z)" onClick={gizmo.undo}><Undo2 size={13} />Undo</button>}
    <button className="btn-primary btn-sm shrink-0" onClick={onClose}>Done</button>
  </div>;
}
