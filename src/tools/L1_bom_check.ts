import { z } from 'zod';
import { type EnvConfig } from '../config/env.js';
import {
  createAdapters,
  DEFAULT_BOM_QUALITY_CONFIG,
  generateBomQualityReport,
} from '../bom-quality/index.js';
import {
  checkBomLine,
  renderBomCheckCsv,
  splitReferences,
  summarizeBomCheck,
  type BomCheckLine,
  type BomCheckRow,
} from '../bom-check/check.js';
import { type ToolContext, type ToolDefinition } from './types.js';

const rowSchema = z.object({
  references: z.array(z.string()),
  quantity: z.number().int().nonnegative(),
  value: z.string(),
  footprint: z.string(),
  manufacturer: z.string(),
  mpn: z.string(),
  lcsc: z.string(),
  status: z.enum(['ok', 'warning', 'unverified', 'error']),
  problems: z.array(z.string()),
  stock: z.number().optional(),
  unit_price: z.number().optional(),
  currency: z.string().optional(),
  classification: z.string().optional(),
  lifecycle: z.string().optional(),
  alternates: z.array(
    z.object({
      supplier: z.string(),
      lcsc: z.string().optional(),
      mpn: z.string().optional(),
      manufacturer: z.string().optional(),
      stock: z.number(),
      unit_price: z.number().optional(),
      currency: z.string().optional(),
      compatibility: z.string(),
    }),
  ),
});

function summaryOf(rows: BomCheckRow[]) {
  return summarizeBomCheck(rows);
}

function registerBomCheckTools(
  registry: { register: (def: ToolDefinition) => void },
  _config: EnvConfig,
) {
  registry.register({
    name: 'easyeda_bom_check',
    title: 'Check BOM',
    description:
      'Check the project BOM line by line: missing footprint, MPN, manufacturer or LCSC number, plus LCSC stock, price and alternates. Returns one table with a status per line and a CSV copy. Works with the keyless LCSC lookup; a part the keyless LCSC lookup cannot find is reported as unverified, never as unavailable.',
    profile: 'core',
    evidence: ['official-docs'],
    risk: 'medium',
    confirmWrite: false,
    group: 'bom',
    version: '1.0.0',
    annotations: {
      readOnlyHint: true,
      idempotentHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    inputSchema: z.object({
      projectId: z.string(),
      low_stock_threshold: z.number().int().nonnegative().default(100),
      require_mpn: z.boolean().default(true),
      require_footprint: z.boolean().default(true),
      include_csv: z.boolean().default(true),
    }),
    outputSchema: z.object({
      project_id: z.string(),
      rows: z.array(rowSchema),
      summary: z.object({
        rows: z.number().int().nonnegative(),
        parts: z.number().int().nonnegative(),
        ok: z.number().int().nonnegative(),
        warning: z.number().int().nonnegative(),
        unverified: z.number().int().nonnegative(),
        error: z.number().int().nonnegative(),
        by_problem: z.record(z.string(), z.number()),
      }),
      reconciliation: z.object({
        checked: z.boolean(),
        schematic_references: z.number().int().nonnegative().optional(),
        bom_references: z.number().int().nonnegative(),
        excluded_from_bom: z.array(z.string()),
        in_schematic_not_in_bom: z.array(z.string()),
        in_bom_not_in_schematic: z.array(z.string()),
        note: z.string(),
      }),
      csv: z.string().optional(),
      not_available: z.boolean().optional(),
      error: z.string().optional(),
    }),
    handler: async (ctx: ToolContext, params: unknown) => {
      const input = params as {
        projectId: string;
        low_stock_threshold: number;
        require_mpn: boolean;
        require_footprint: boolean;
        include_csv: boolean;
      };
      const { projectId } = input;
      try {
        const raw = await ctx.bridge.call('bom.generate', {
          projectId,
          format: 'json',
          groupBy: 'value',
        });
        if (!Array.isArray(raw)) throw new Error('BOM inventory payload is not an array');
        const lines = raw as BomCheckLine[];

        const now = new Date().toISOString();
        const config = {
          ...DEFAULT_BOM_QUALITY_CONFIG,
          lowStockThreshold: input.low_stock_threshold,
          requireMpn: input.require_mpn,
          requireFootprint: input.require_footprint,
        };
        const report = await generateBomQualityReport(
          projectId,
          lines.map((line) => ({
            reference: line.reference ?? '',
            value: line.value,
            footprint: line.footprint,
            lcsc: line.lcsc?.trim() || undefined,
            mpn: line.mpn?.trim() || undefined,
            manufacturer: line.manufacturer,
            quantity: line.quantity ?? 0,
            source: 'bridge' as const,
            fetchedAt: now,
          })),
          createAdapters(ctx.vendors),
          config,
        );

        const rows = lines.map((line, index) => {
          const entry = report.entries[index];
          const lcscData = entry?.supplierData.find((s) => s.supplier === 'lcsc');
          return checkBomLine(
            line,
            lcscData
              ? {
                  status: lcscData.status,
                  found: lcscData.found,
                  stock: lcscData.stock,
                  lifecycle: lcscData.lifecycle,
                  unitPrice: lcscData.unitPrice,
                  currency: lcscData.currency,
                  classification: lcscData.classification,
                }
              : undefined,
            (entry?.componentQuality.alternates ?? [])
              .filter((a) => !line.lcsc || a.lcsc !== line.lcsc)
              .map((a) => ({
                supplier: a.supplier,
                lcsc: a.lcsc,
                mpn: a.mpn,
                manufacturer: a.manufacturer,
                stock: a.stock,
                unit_price: a.unitPrice,
                currency: a.currency,
                compatibility: a.compatibility,
              })),
            {
              lowStockThreshold: input.low_stock_threshold,
              requireMpn: input.require_mpn,
              requireFootprint: input.require_footprint,
            },
          );
        });

        const bomRefs = new Set(rows.flatMap((r) => r.references));
        let reconciliation = {
          checked: false,
          bom_references: bomRefs.size,
          excluded_from_bom: [] as string[],
          in_schematic_not_in_bom: [] as string[],
          in_bom_not_in_schematic: [] as string[],
          note: 'Schematic component list was not readable, so the BOM was not cross-checked.',
        } as {
          checked: boolean;
          schematic_references?: number;
          bom_references: number;
          excluded_from_bom: string[];
          in_schematic_not_in_bom: string[];
          in_bom_not_in_schematic: string[];
          note: string;
        };
        try {
          const comps = (await ctx.bridge.call('schematic.listComponents', {
            projectId,
            limit: 500,
            offset: 0,
          })) as { total?: number; items?: Array<{ reference?: string; addIntoBom?: boolean }> };
          const items = comps?.items ?? [];
          const complete = typeof comps?.total === 'number' ? comps.total === items.length : true;
          const schRefs = new Set(items.flatMap((c) => splitReferences(c.reference)));
          const excluded = new Set(
            items
              .filter((c) => c.addIntoBom === false)
              .flatMap((c) => splitReferences(c.reference)),
          );
          reconciliation = {
            checked: complete,
            schematic_references: schRefs.size,
            bom_references: bomRefs.size,
            excluded_from_bom: [...excluded].filter((r) => !bomRefs.has(r)).sort(),
            in_schematic_not_in_bom: [...schRefs]
              .filter((r) => !bomRefs.has(r) && !excluded.has(r))
              .sort(),
            in_bom_not_in_schematic: [...bomRefs].filter((r) => !schRefs.has(r)).sort(),
            note: complete
              ? 'excluded_from_bom lists parts the schematic marks as not-in-BOM on purpose; in_schematic_not_in_bom should normally be empty.'
              : 'Schematic component list is incomplete, so the cross-check is not conclusive.',
          };
        } catch {
          // keep the unchecked default
        }

        return {
          project_id: projectId,
          rows,
          summary: summaryOf(rows),
          reconciliation,
          ...(input.include_csv ? { csv: renderBomCheckCsv(rows) } : {}),
        };
      } catch (err) {
        return {
          project_id: projectId,
          rows: [],
          summary: summaryOf([]),
          reconciliation: {
            checked: false,
            bom_references: 0,
            in_schematic_not_in_bom: [],
            in_bom_not_in_schematic: [],
            note: 'BOM could not be read.',
          },
          not_available: true,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  });
}

export { registerBomCheckTools };
