import { beforeEach, describe, expect, it, vi } from 'vitest';

const applyWorkflowPlan = vi.fn();
const rollbackCreatedPrimitives = vi.fn();
vi.mock('../../../src/tools/L2_workflows.js', () => ({
  applyWorkflowPlan: (...args: unknown[]) => applyWorkflowPlan(...args),
  rollbackCreatedPrimitives: (...args: unknown[]) => rollbackCreatedPrimitives(...args),
}));

import { ToolRegistry } from '../../../src/tools/registry.js';
import { registerSchematicBuildTools } from '../../../src/tools/L1_schematic_build.js';
import { EnvSchema } from '../../../src/config/env.js';

const device = { libraryUuid: 'lib', uuid: 'dev' };
const input = {
  projectId: 'p',
  anchor: { x: 0, y: 0 },
  components: [
    { ref: 'R1', deviceItem: device },
    { ref: 'D1', deviceItem: device },
  ],
  nets: [
    { netName: 'LED', pins: ['R1.2', 'D1.2'] },
    { netName: 'GND', pins: ['D1.1', 'R1.1'] },
  ],
  confirmWrite: true as const,
};

function setup(opts: { nets: unknown; ercBefore?: number; ercAfter?: number }) {
  const registry = new ToolRegistry();
  registerSchematicBuildTools(registry, EnvSchema.parse({ NODE_ENV: 'test' }));
  let ercRuns = 0;
  const call = vi.fn(async (method: string) => {
    if (method === 'design.erc') {
      ercRuns += 1;
      return { errorCount: ercRuns === 1 ? (opts.ercBefore ?? 0) : (opts.ercAfter ?? 0) };
    }
    if (method === 'schematic.listComponents') {
      return {
        items: [
          { primitiveId: 'id-r', reference: 'R1' },
          { primitiveId: 'id-d', reference: 'D1' },
        ],
      };
    }
    if (method === 'schematic.listNets') return opts.nets;
    throw new Error(`unexpected ${method}`);
  });
  const ctx = { profile: 'core', bridge: { connected: true, call }, config: {} } as any;
  return { tool: registry.get('easyeda_schematic_build_from_spec')!, ctx, call };
}

const goodNets = [
  {
    netName: 'LED',
    nodes: [
      { component: 'R1', pin: '2' },
      { component: 'D1', pin: '2' },
    ],
  },
  {
    netName: 'GND',
    nodes: [
      { component: 'D1', pin: '1' },
      { component: 'R1', pin: '1' },
    ],
  },
];

const applied = {
  failed: false,
  rolledBack: false,
  collisionIssues: [],
  applyResults: [
    { method: 'schematic.placeComponent', ref: 'R1', success: true, primitiveId: 'id-r' },
    { method: 'schematic.placeComponent', ref: 'D1', success: true, primitiveId: 'id-d' },
    { method: 'schematic.connectPinToNet', ref: 'R1', success: true, primitiveId: 'w1' },
  ],
};

describe('easyeda_schematic_build_from_spec', () => {
  beforeEach(() => {
    applyWorkflowPlan.mockReset();
    rollbackCreatedPrimitives.mockReset();
  });

  it('plans without touching the sheet on dryRun', async () => {
    const { tool, ctx, call } = setup({ nets: [] });
    const result = (await tool.handler(ctx, { ...input, dryRun: true })) as any;
    expect(result.success).toBe(true);
    expect(result.planned).toMatchObject({ components: 2, connections: 4 });
    expect(call).not.toHaveBeenCalled();
    expect(applyWorkflowPlan).not.toHaveBeenCalled();
  });

  it('refuses a specification with errors before any write', async () => {
    const { tool, ctx } = setup({ nets: [] });
    const result = (await tool.handler(ctx, {
      ...input,
      nets: [{ netName: 'A', pins: ['Z9.1'] }],
    })) as any;
    expect(result.success).toBe(false);
    expect(result.problems.map((p: any) => p.code)).toContain('SPEC_UNKNOWN_REF');
    expect(applyWorkflowPlan).not.toHaveBeenCalled();
  });

  it('keeps the result when netlist matches and ERC is clean', async () => {
    applyWorkflowPlan.mockResolvedValue(applied);
    const { tool, ctx } = setup({ nets: goodNets });
    const result = (await tool.handler(ctx, input)) as any;
    expect(result.success).toBe(true);
    expect(result.committed).toBe(true);
    expect(result.netlist.matches).toBe(true);
    expect(result.erc).toMatchObject({ clean: true, new_errors: false });
    expect(result.placed).toEqual([
      { ref: 'R1', designator: 'R1', primitive_id: 'id-r' },
      { ref: 'D1', designator: 'D1', primitive_id: 'id-d' },
    ]);
    expect(rollbackCreatedPrimitives).not.toHaveBeenCalled();
  });

  it('rolls everything back when the netlist does not match', async () => {
    applyWorkflowPlan.mockResolvedValue(applied);
    rollbackCreatedPrimitives.mockResolvedValue(true);
    const { tool, ctx } = setup({ nets: [goodNets[0]] });
    const result = (await tool.handler(ctx, input)) as any;
    expect(result.success).toBe(false);
    expect(result.rolled_back).toBe(true);
    expect(result.rollback).toMatchObject({ attempted: true, verified: true });
    expect(rollbackCreatedPrimitives).toHaveBeenCalledWith(ctx, ['id-r', 'id-d', 'w1']);
  });

  it('rolls back on new ERC errors and reports an unverified rollback honestly', async () => {
    applyWorkflowPlan.mockResolvedValue(applied);
    rollbackCreatedPrimitives.mockResolvedValue(false);
    const { tool, ctx } = setup({ nets: goodNets, ercBefore: 1, ercAfter: 3 });
    const result = (await tool.handler(ctx, input)) as any;
    expect(result.success).toBe(false);
    expect(result.rolled_back).toBe(false);
    expect(result.committed).toBe(true);
    expect(result.created_primitive_ids).toEqual(['id-r', 'id-d', 'w1']);
  });

  it('leaves the result in place when rollbackOnFailure is false', async () => {
    applyWorkflowPlan.mockResolvedValue(applied);
    const { tool, ctx } = setup({ nets: [goodNets[0]] });
    const result = (await tool.handler(ctx, { ...input, rollbackOnFailure: false })) as any;
    expect(result.success).toBe(false);
    expect(result.committed).toBe(true);
    expect(rollbackCreatedPrimitives).not.toHaveBeenCalled();
  });

  it('passes through an apply failure and its own rollback', async () => {
    applyWorkflowPlan.mockResolvedValue({
      failed: true,
      rolledBack: true,
      collisionIssues: [],
      applyResults: [
        { method: 'schematic.placeComponent', ref: 'R1', success: false, error: 'boom' },
      ],
    });
    const { tool, ctx } = setup({ nets: [] });
    const result = (await tool.handler(ctx, input)) as any;
    expect(result.success).toBe(false);
    expect(result.rolled_back).toBe(true);
    expect(result.error).toBe('boom');
  });
});
