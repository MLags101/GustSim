import { Field, NumberField, QuantityField, Segmented, ExperimentalBadge } from '../../ui';
import { Step } from './Step';
import { defaultMach, type Regime, type SetupState } from './useSetup';

const REGIME_HINT: Record<Regime, string> = {
  incompressible: 'Up to about Mach 0.3. Density is constant.',
  transonic: 'Experimental: rhoSimpleFoam, Mach 0.3 to 1.2. Density, temperature and weak shocks are solved; no rotors or ground.',
  supersonic: 'Experimental: rhoCentralFoam marches in time to a settled flow, Mach 1.05 and above, with shock refinement along the Mach cone.',
};

function RegimeFields({ s }: { s: SetupState }) {
  const intent = s.intent!;
  const regime = intent.regime || 'incompressible';
  const atmosphere = intent.atmosphere || 'isa';
  return <div className="space-y-3 sm:col-span-2">
    <Field label={<span className="flex items-center gap-2">Compressibility {regime !== 'incompressible' && <ExperimentalBadge />}</span>} hint={REGIME_HINT[regime]}>
      <Segmented label="Compressibility" value={regime} onChange={(next) => s.setIntent({ regime: next, mach: intent.mach ?? defaultMach({ ...intent, regime: next }), ground: next === 'incompressible' ? intent.ground : 'none' })} options={[
        { value: 'incompressible', label: 'Incompressible' }, { value: 'transonic', label: 'Transonic' },
        { value: 'supersonic', label: 'Supersonic', disabled: intent.kind === 'propeller', title: intent.kind === 'propeller' ? 'Rotors run in the transonic regime only.' : undefined }]} />
    </Field>
    {regime !== 'incompressible' && <div className="grid gap-3 sm:grid-cols-3">
      <Field label="Free stream"><Segmented label="Free stream" value={atmosphere} onChange={(next) => s.setIntent({ atmosphere: next })} options={[
        { value: 'isa', label: 'Standard atmosphere' }, { value: 'custom', label: 'Pressure and temperature' }]} /></Field>
      {atmosphere === 'isa'
        ? <NumberField label="Altitude" quantity="length" value={intent.altitude_m ?? 0} min={-500} max={47000} step={500} onChange={(altitude_m) => s.setIntent({ altitude_m })} hint="ISA 1976, up to 47 km." />
        : <>
          <NumberField label="Static pressure" quantity="pressure" value={intent.pressure_pa ?? 101325} min={1} step={1000} onChange={(pressure_pa) => s.setIntent({ pressure_pa })} hint="Absolute." />
          <NumberField label="Static temperature" unit="K" value={intent.temperature_k ?? 288.15} min={100} max={1000} step={5} onChange={(temperature_k) => s.setIntent({ temperature_k })} />
        </>}
    </div>}
  </div>;
}

/** Time, turbulence and compressibility: most setups keep the defaults, so the choice is summed up
 *  in one line and opens when something else is chosen. */
function PhysicsOptions({ s }: { s: SetupState }) {
  const intent = s.intent!, time = s.overrides.time || { mode: 'steady' as const };
  const regimes = intent.kind !== 'pipe' && intent.fluid === 'air', regime = regimes ? intent.regime || 'incompressible' : 'incompressible';
  const usual = time.mode === 'steady' && intent.turbulence === 'kOmegaSST' && regime === 'incompressible';
  const summary = [time.mode === 'transient' ? 'transient' : 'steady', intent.turbulence === 'laminar' ? 'laminar' : 'k–ω SST turbulence', regime].join(', ');
  return <details className="rounded-xl border border-line px-3 py-2" open={!usual}>
    <summary className="cursor-pointer text-sm font-semibold">Physics options <span className="font-normal text-muted">· {summary}</span></summary>
    <div className="mt-3 grid gap-4 sm:grid-cols-2">
      <Field label="Time" hint={time.mode === 'transient' ? (intent.kind === 'propeller' ? 'Experimental sliding mesh: the rotor turns in time. The propeller gate has not been run.' : 'Experimental: a steady start, then time-accurate flow with averaged loads, fluctuations, a shedding frequency and animations.') : undefined}>
        <Segmented label="Time" value={time.mode} onChange={(mode) => s.setOverrides({ time: { ...time, mode, sliding_mesh: mode === 'transient' && intent.kind === 'propeller' } })} options={[
          { value: 'steady', label: 'Steady (averaged)' },
          { value: 'transient', label: 'Transient' }]} /></Field>
      <Field label="Turbulence"><Segmented label="Turbulence" value={intent.turbulence} onChange={(turbulence) => s.setIntent({ turbulence })} options={[
        { value: 'kOmegaSST', label: 'k–ω SST' }, { value: 'laminar', label: 'Laminar' }]} /></Field>
      {time.mode === 'transient' && <div className="grid gap-3 sm:col-span-2 sm:grid-cols-3">
        <NumberField label="Simulated time" unit="flow-throughs" value={time.flow_throughs ?? 8} min={1} max={100} step={1} onChange={(flow_throughs) => s.setOverrides({ time: { ...time, flow_throughs } })}
          hint="Times the air crosses the whole wind tunnel." />
        <NumberField label="Average after" unit="%" value={Math.round((time.average_after_fraction ?? 0.3)*100)} min={0} max={90} step={5}
          onChange={(v) => s.setOverrides({ time: { ...time, average_after_fraction: v/100 } })} hint="The start-up is excluded from averages." />
        <NumberField label="Animation frames" value={time.frames ?? 60} min={0} max={300} step={10} onChange={(frames) => s.setOverrides({ time: { ...time, frames } })}
          hint="Snapshots of surface pressure and a velocity section." />
      </div>}
      {regimes && <RegimeFields s={s} />}
    </div>
    <p className="hint mt-3">Steady RANS (k–ω SST, fully turbulent, wall functions) predicts time-averaged loads. Compressible air is an experimental regime for objects in air; transition and cavitation are outside this solver template.</p>
  </details>;
}

export function SituationSection({ s }: { s: SetupState }) {
  const intent = s.intent!, object = intent.kind === 'aerodynamics', ground = object ? intent.ground || 'none' : 'none';
  const compressed = object && intent.fluid === 'air' && !!intent.regime && intent.regime !== 'incompressible';
  const setGround = (next: 'none' | 'static' | 'moving') => s.setIntent({ ground: next, direction: [intent.direction[0], intent.direction[1], 0], lift_axis: [0, 0, 1] });
  return <Step n={2} id="guided-setup" title="Situation" description="Where the model is, what flows around it, and what moves.">
    <div id="simulation-template" className="space-y-4">
      <Field label="Case">
        <Segmented label="Case" value={intent.kind} onChange={(kind) => s.setIntent({ kind, speed: kind === 'propeller' ? 0 : kind === 'pipe' ? 1 : 20,
          ...(kind !== 'aerodynamics' && intent.fluid === 'multiphase' ? { fluid: 'water' as const } : {}) })} options={[
          { value: 'aerodynamics', label: 'Object in a flow' }, { value: 'propeller', label: 'Rotor / propeller' }, { value: 'pipe', label: 'Internal flow' }]} />
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        {object && <Field label="Ground">
          <Segmented label="Ground" value={ground === 'none' ? 'none' : 'on'} onChange={(next) => setGround(next === 'none' ? 'none' : 'moving')} options={[
            { value: 'none', label: 'Above ground' }, { value: 'on', label: 'On ground', disabled: compressed, title: compressed ? 'A ground plane needs incompressible air or water.' : undefined }]} /></Field>}
        <Field label="Fluid"><Segmented label="Fluid" value={intent.fluid} onChange={(fluid) => {
          if (fluid === 'multiphase') {
            const bounds = s.geometry.data?.bounds;
            const waterline_z = bounds ? bounds[0][2] + 0.4 * (bounds[1][2] - bounds[0][2]) : 0;
            s.setIntent({ fluid, waterline_z: intent.waterline_z ?? waterline_z });
          } else s.setIntent({ fluid });
        }} options={[
          { value: 'air', label: 'Air' }, { value: 'water', label: 'Water' },
          { value: 'multiphase', label: 'Water + air', disabled: !object, title: !object ? 'A free surface is for an object in a flow.' : 'Experimental: calm water, fixed trim and sinkage.' }]} /></Field>
        {ground !== 'none' && <>
          <Field label="Motion" hint="Experimental: the floor is the bottom of the wind tunnel. A moving ground runs with the air, as under a driving vehicle or on a rolling road.">
            <Segmented label="Motion" value={ground} onChange={(next) => setGround(next as 'static' | 'moving')} options={[
              { value: 'moving', label: 'Moving ground' }, { value: 'static', label: 'Fixed ground' }]} /></Field>
          <QuantityField label="Ride height (gap under the model)" quantity="length" value={intent.ride_height_m || 0} min={0} onChange={(ride_height_m) => s.setIntent({ ride_height_m })} hint="0 places the model on the floor; a vehicle's tyres then touch the ground." />
        </>}
        {intent.fluid === 'multiphase' && <QuantityField label="Waterline" quantity="length" value={intent.waterline_z || 0} onChange={(waterline_z) => s.setIntent({ waterline_z })} hint="Experimental. Calm water at this height; the hull does not sink or trim." />}
      </div>
      <PhysicsOptions s={s} />
    </div>
  </Step>;
}
