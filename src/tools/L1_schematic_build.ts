import { z } from 'zod';
import { type EnvConfig } from '../config/env.js';
import { planWorkflowBlock } from '../workflows/planner.js';
import {
  compareNetlist,
  specToBlockInput,
  validateSpec,
  type LiveNet,
  type SchematicSpec,
} from '../schematic-build/spec.js';
import { applyWorkflowPlan, rollbackCreatedPrimitives } from './L2_workflows.js';
import { type ToolContext, type ToolDefinition } from './types.js';

const deviceItemSchema = z.object({ libraryUuid: z.string().min(1), uuid: z.string().min(1) });

const inputSchema = z.object({
  projectId: z.string().min(1),
  anchor: z
    .object({ x: z.number().finite(), y: z.number().finite() })
    .describe('Origin for parts that have no x/y of their own.'),
  spacing: z.number().positive().optional(),
  components: z
    .array(
      z.object({
        ref: z.string().min(1).describe('Name used by the nets below, e.g. U1 or R1.'),
        deviceItem: deviceItemSchema,
        x: z.number().finite().optional(),
        y: z.number().finite().optional(),
        rotation: z.number().finite().optional(),
        mirror: z.boolean().optional(),
      }),
    )
    .max(200)
    .default([]),
  existingComponents: z
    .array(z.object({ ref: z.string().min(1), primitiveId: z.string().min(1) }))
    .max(200)
    .default([])
    .describe(
      'Parts already on the sheet that the nets also connect to. Their connections cannot be rolled back.',
    ),
  nets: z
    .array(
      z.object({
        netName: z.string().min(1),
        pins: z.array(z.string().min(1)).min(1).max(500).describe('Pins as REF.PIN, e.g. U1.3.'),
      }),
    )
    .min(1)
    .max(300),
  netPorts: z
    .array(
      z.object({
        netName: z.string().min(1),
        portType: z.enum(['input', 'output', 'bidirectional', 'triState', 'passive']).optional(),
        rotation: z.number().finite().optional(),
      }),
    )
    .max(100)
    .default([]),
  rollbackOnFailure: z
    .boolean()
    .default(true)
    .describe(
      'Delete everything this call created when the netlist does not match or ERC gets new errors.',
    ),
  dryRun: z.boolean().default(false),
  confirmWrite: z.literal(true),
});

type Input = z.infer<typeof inputSchema>;

const outputSchema = z.object({
  success: z.boolean(),
  dry_run: z.boolean(),
  applied: z.boolean(),
  committed: z.boolean(),
  rolled_back: z.boolean(),
  transaction_id: z.string().optional(),
  problems: z.array(
    z.object({ code: z.string(), severity: z.enum(['error', 'warning']), message: z.string() }),
  ),
  planned: z
    .object({
      components: z.number().int().nonnegative(),
      connections: z.number().int().nonnegative(),
      net_ports: z.number().int().nonnegative(),
      operations: z.number().int().nonnegative(),
    })
    .optional(),
  placed: z
    .array(
      z.object({
        ref: z.string(),
        designator: z.string().optional(),
        primitive_id: z.string(),
      }),
    )
    .optional(),
  created_primitive_ids: z.array(z.string()).optional(),
  netlist: z
    .object({
      matches: z.boolean(),
      missing_connections: z.array(z.object({ net: z.string(), pin: z.string() })),
      unexpected_connections: z.array(z.object({ net: z.string(), pin: z.string() })),
      merged_with_other_parts: z.array(z.object({ net: z.string(), pins: z.array(z.string()) })),
    })
    .optional(),
  erc: z
    .object({
      available: z.boolean(),
      errors_before: z.number().int().nonnegative().optional(),
      errors_after: z.number().int().nonnegative().optional(),
      warnings_after: z.number().int().nonnegative().optional(),
      clean: z.boolean().optional(),
      new_errors: z.boolean().optional(),
    })
    .optional(),
  rollback: z
    .object({ attempted: z.boolean(), verified: z.boolean(), reason: z.string().optional() })
    .optional(),
  error: z.string().optional(),
});

type Output = z.infer<typeof outputSchema>;

const CREATING_METHODS = new Set([
  'schematic.placeComponent',
  'schematic.connectPinToNet',
  'schematic.createNetPort',
]);

function toSpec(input: Input): SchematicSpec {
  return {
    projectId: input.projectId,
    anchor: input.anchor,
    spacing: input.spacing,
    components: input.components,
    existingComponents: input.existingComponents,
    nets: input.nets,
    netPorts: input.netPorts,
  };
}

async function readErcErrors(
  ctx: ToolContext,
  projectId: string,
): Promise<{ errors: number; warnings: number } | undefined> {
  try {
    const data = (await ctx.bridge.call('design.erc', { projectId })) as {
      errorCount?: number;
      warningCount?: number;
    };
    if (typeof data?.errorCount !== 'number') return undefined;
    return { errors: data.errorCount, warnings: data.warningCount ?? 0 };
  } catch {
    return undefined;
  }
}

async function readReferenceIndex(
  ctx: ToolContext,
  projectId: string,
): Promise<Map<string, string>> {
  const result = (await ctx.bridge.call('schematic.listComponents', {
    projectId,
    limit: 500,
    offset: 0,
  })) as { items?: Array<{ primitiveId?: string; reference?: string }> };
  const byId = new Map<string, string>();
  for (const item of result?.items ?? []) {
    if (item.primitiveId && item.reference) byId.set(item.primitiveId, item.reference);
  }
  return byId;
}

async function rollbackAll(ctx: ToolContext, ids: string[]): Promise<boolean> {
  if (ids.length === 0) return true;
  try {
    return await rollbackCreatedPrimitives(ctx, ids);
  } catch {
    return false;
  }
}

function emptyResult(): Pick<
  Output,
  'success' | 'dry_run' | 'applied' | 'committed' | 'rolled_back' | 'problems'
> {
  return {
    success: false,
    dry_run: false,
    applied: false,
    committed: false,
    rolled_back: false,
    problems: [],
  };
}

type Base = ReturnType<typeof emptyResult>;
type ApplyOutcomeLike = Awaited<ReturnType<typeof applyWorkflowPlan>>;

function createdIds(outcome: ApplyOutcomeLike): string[] {
  return outcome.applyResults
    .filter((r) => r.success && r.primitiveId && CREATING_METHODS.has(r.method))
    .map((r) => r.primitiveId as string);
}

function placedIds(outcome: ApplyOutcomeLike): Map<string, string> {
  const byRef = new Map<string, string>();
  for (const r of outcome.applyResults) {
    if (r.method === 'schematic.placeComponent' && r.success && r.ref && r.primitiveId) {
      byRef.set(r.ref, r.primitiveId);
    }
  }
  return byRef;
}

async function verifyNetlist(
  ctx: ToolContext,
  spec: SchematicSpec,
  idsByRef: ReadonlyMap<string, string>,
): Promise<{
  netlist?: Output['netlist'];
  designators: Map<string, string>;
  verifyError?: string;
}> {
  const designators = new Map<string, string>();
  try {
    const referenceById = await readReferenceIndex(ctx, spec.projectId);
    for (const [ref, id] of idsByRef) {
      const designator = referenceById.get(id);
      if (designator) designators.set(ref, designator);
    }
    const live = (await ctx.bridge.call('schematic.listNets', {
      projectId: spec.projectId,
    })) as LiveNet[];
    const allRefs = new Map(designators);
    for (const existing of spec.existingComponents) {
      const designator = referenceById.get(existing.primitiveId);
      if (designator) allRefs.set(existing.ref, designator);
    }
    const newRefs = new Set(spec.components.map((c) => c.ref));
    return { netlist: compareNetlist(spec, allRefs, live, newRefs), designators };
  } catch (err) {
    return { designators, verifyError: err instanceof Error ? err.message : String(err) };
  }
}

function summarizeErc(
  before: { errors: number } | undefined,
  after: { errors: number; warnings: number } | undefined,
): NonNullable<Output['erc']> {
  return {
    available: after !== undefined,
    errors_before: before?.errors,
    errors_after: after?.errors,
    warnings_after: after?.warnings,
    clean: after ? after.errors === 0 : undefined,
    new_errors: after && before ? after.errors > before.errors : undefined,
  };
}

function failureReason(netlist: Output['netlist'], verifyError: string | undefined): string {
  if (!netlist) return `Netlist could not be read back (${verifyError ?? 'unknown'}).`;
  if (!netlist.matches) return 'The live netlist does not match the specification.';
  return 'ERC reports new errors after the build.';
}

async function finishBuild(
  ctx: ToolContext,
  input: Input,
  common: Output,
  created: string[],
  failed: boolean,
  reason: string,
): Promise<Output> {
  if (!failed) {
    return {
      ...common,
      success: true,
      applied: true,
      committed: true,
      created_primitive_ids: created,
    };
  }
  if (!input.rollbackOnFailure) {
    return {
      ...common,
      applied: true,
      committed: true,
      created_primitive_ids: created,
      rollback: { attempted: false, verified: false, reason },
      error: reason,
    };
  }
  const verified = await rollbackAll(ctx, created);
  return {
    ...common,
    applied: true,
    committed: !verified,
    rolled_back: verified,
    created_primitive_ids: verified ? [] : created,
    rollback: { attempted: true, verified, reason },
    error:
      reason +
      (verified
        ? ' Everything this call created was removed.'
        : ' Rollback could not be verified; inspect the sheet.'),
  };
}

function applyFailure(
  base: Base,
  transactionId: string,
  planned: Output['planned'],
  outcome: ApplyOutcomeLike,
): Output {
  return {
    ...base,
    transaction_id: transactionId,
    planned,
    rolled_back: outcome.rolledBack,
    created_primitive_ids: outcome.rolledBack ? [] : createdIds(outcome),
    error:
      outcome.applyResults.find((r) => !r.success)?.error ??
      outcome.collisionIssues[0]?.message ??
      'Applying the plan failed.',
  };
}

async function buildFromSpec(ctx: ToolContext, input: Input): Promise<Output> {
  const spec = toSpec(input);
  const problems = validateSpec(spec);
  const base = { ...emptyResult(), dry_run: input.dryRun, problems };
  if (problems.some((p) => p.severity === 'error')) {
    return { ...base, error: 'The specification has errors; nothing was written.' };
  }
  const plan = planWorkflowBlock(specToBlockInput(spec), 'wf_spec');
  const planError = plan.issues.find((issue) => issue.severity === 'error');
  if (planError) return { ...base, transaction_id: plan.transactionId, error: planError.message };
  const planned = {
    components: spec.components.length,
    connections: plan.operations.filter((op) => op.kind === 'connectPinToNet').length,
    net_ports: spec.netPorts.length,
    operations: plan.operations.length,
  };
  if (input.dryRun) {
    return { ...base, success: true, transaction_id: plan.transactionId, planned };
  }

  const before = await readErcErrors(ctx, input.projectId);
  const outcome = await applyWorkflowPlan(ctx, plan);
  if (outcome.failed) return applyFailure(base, plan.transactionId, planned, outcome);

  const idsByRef = placedIds(outcome);
  const { netlist, designators, verifyError } = await verifyNetlist(ctx, spec, idsByRef);
  const erc = summarizeErc(before, await readErcErrors(ctx, input.projectId));
  const failed = netlist?.matches !== true || erc.new_errors === true;
  const common: Output = {
    ...base,
    transaction_id: plan.transactionId,
    planned,
    placed: [...idsByRef].map(([ref, primitive_id]) => ({
      ref,
      primitive_id,
      designator: designators.get(ref),
    })),
    netlist,
    erc,
  };
  return finishBuild(
    ctx,
    input,
    common,
    createdIds(outcome),
    failed,
    failureReason(netlist, verifyError),
  );
}

function registerSchematicBuildTools(
  registry: { register: (def: ToolDefinition) => void },
  _config: EnvConfig,
) {
  registry.register({
    name: 'easyeda_schematic_build_from_spec',
    title: 'Build schematic from text specification',
    description:
      'Build a schematic section from parts and a REF.PIN netlist in one transaction, then verify the live netlist and ERC. A mismatch or new ERC errors delete what this call created (rollbackOnFailure). dryRun only plans. Connections on existingComponents cannot be rolled back.',
    profile: 'core',
    evidence: ['runtime-probe'],
    risk: 'medium',
    confirmWrite: true,
    group: 'schematic',
    version: '1.0.0',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema,
    outputSchema,
    handler: async (ctx: ToolContext, params: unknown) =>
      buildFromSpec(ctx, inputSchema.parse(params)),
  });
}

export { registerSchematicBuildTools };
