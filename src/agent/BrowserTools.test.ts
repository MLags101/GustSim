import { describe, expect, it } from 'vitest';
import { browserTools, settledSetup, useAgentBridge } from './BrowserTools';

describe('browser agent tools', () => {
  it('keeps the published tool names (parity with docs/AGENT.md and gustsim mcp)', () => {
    expect(browserTools().map((t) => t.name)).toEqual([
      'read_gustsim_workspace', 'validate_gustsim_setup', 'configure_gustsim_preset', 'confirm_gustsim_setup',
      'queue_gustsim_mesh', 'review_gustsim_mesh', 'queue_gustsim_solve', 'read_gustsim_run',
    ]);
  });
  it('refuses to act without an open setup', async () => {
    const validate = browserTools().find((t) => t.name === 'validate_gustsim_setup')!;
    await expect(validate.execute()).rejects.toThrow(/Open a setup/);
  });
  it('waits until the configuration matches the last change', async () => {
    const bridge: any = { projectId: 'p', geometry: null, spec: { flow: { speed: 1 } }, report: null, updating: true };
    useAgentBridge.getState().publish(bridge);
    setTimeout(() => useAgentBridge.getState().publish({ ...bridge, spec: { flow: { speed: 2 } }, updating: false }), 150);
    expect((await settledSetup() as any).spec.flow.speed).toBe(2);
    useAgentBridge.getState().publish(bridge);
    await expect(settledSetup(50)).rejects.toThrow(/still being updated/);
    useAgentBridge.getState().publish(null);
  });
  it('reports experimental validation as pending when nothing has run', async () => {
    const read = browserTools().find((t) => t.name === 'read_gustsim_workspace')!;
    const out: any = await read.execute();
    expect(out.run.experimental_validation).toBe('experimental_validation_pending');
    expect(out.mesh.experimental_validation).toBe('experimental_validation_pending');
  });
});
