import { z } from 'zod';
import { type EnvConfig } from '../config/env.js';
import {
  buildBomSection,
  buildBoardSection,
  buildDesignReview,
  buildNativeRuleSection,
  buildSemanticSection,
  designReviewSchema,
  designReviewSectionIds,
  unavailableSection,
  type BomLine,
  type DesignReviewSection,
  type DesignReviewSectionId,
} from '../design-review/report.js';
import { validateNets } from '../net-validation/validation.js';
import { validatePcbConstraints } from '../pcb-constraints/index.js';
import { extractLiveSemanticNetlist } from './L1_drc_erc.js';
import { fetchBoardEvidenceFromBridge } from './L1_pcb_constraints.js';
import { type ToolContext, type ToolDefinition } from './types.js';

const TITLES: Record<DesignReviewSectionId, string> = {
  erc: 'Elektrická kontrola schématu (ERC)',
  drc: 'Kontrola pravidel desky (DRC)',
  semantic_erc: 'Sémantická kontrola sítí',
  bom: 'Kompletnost BOM',
  board: 'Výrobní omezení desky',
};

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

async function runSection(
  ctx: ToolContext,
  projectId: string,
  id: DesignReviewSectionId,
): Promise<DesignReviewSection> {
  try {
    switch (id) {
      case 'erc': {
        const data = await ctx.bridge.call('design.erc', { projectId });
        return buildNativeRuleSection('erc', data as Parameters<typeof buildNativeRuleSection>[1]);
      }
      case 'drc': {
        const data = await ctx.bridge.call('design.drc', { projectId });
        return buildNativeRuleSection('drc', data as Parameters<typeof buildNativeRuleSection>[1]);
      }
      case 'semantic_erc': {
        const live = await extractLiveSemanticNetlist(ctx, projectId);
        const result = validateNets({ nets: live.nets, devices: live.devices });
        return buildSemanticSection({
          errors: result.errors,
          warnings: result.warnings,
          pinReadFailures: live.pinReadFailures,
          componentInventoryComplete: live.componentInventoryComplete,
        });
      }
      case 'bom': {
        const raw = await ctx.bridge.call('bom.generate', { projectId, format: 'json' });
        if (!Array.isArray(raw)) throw new Error('BOM payload is not an array');
        return buildBomSection(raw as BomLine[]);
      }
      case 'board': {
        const evidence = await fetchBoardEvidenceFromBridge(ctx, projectId);
        const result = validatePcbConstraints(evidence.data);
        return buildBoardSection({
          errors: result.errors,
          warnings: result.warnings,
          unknownChecks: result.unknownChecks,
          observed: evidence.observations.some((o) => o.status === 'observed'),
        });
      }
    }
  } catch (err) {
    return unavailableSection(id, TITLES[id], message(err));
  }
}

/** Runs the native checks one at a time: ERC and DRC drive the EasyEDA UI. */
export function registerDesignReviewTools(
  registry: { register: (def: ToolDefinition) => void },
  _config: EnvConfig,
): void {
  registry.register({
    name: 'easyeda_design_review',
    title: 'Unified design review report',
    description:
      'One report from native ERC, native DRC, inferred semantic ERC, BOM completeness and PCB production constraints. Sources without evidence are UNKNOWN, never PASS; ERC and DRC need different focused documents (include selects sections). Gives verdict, triage score with coverage; no sign-off.',
    profile: 'core',
    evidence: ['official-docs', 'runtime-probe', 'inferred'],
    risk: 'medium',
    confirmWrite: false,
    group: 'drc-erc',
    version: '1.0.0',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: z.object({
      projectId: z.string().trim().min(1),
      include: z.array(z.enum(designReviewSectionIds)).min(1).optional(),
    }),
    outputSchema: designReviewSchema,
    handler: async (ctx: ToolContext, params: unknown) => {
      const { projectId, include } = params as {
        projectId: string;
        include?: DesignReviewSectionId[];
      };
      const wanted = designReviewSectionIds.filter((id) => !include || include.includes(id));
      const sections: DesignReviewSection[] = [];
      for (const id of wanted) sections.push(await runSection(ctx, projectId, id));
      return buildDesignReview(projectId, sections);
    },
  });
}
