import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EnvSchema } from '../../../src/config/env.js';
import { designReviewSchema } from '../../../src/design-review/report.js';
import { registerDesignReviewTools } from '../../../src/tools/L1_design_review.js';
import { ToolRegistry } from '../../../src/tools/registry.js';
import type { ToolContext } from '../../../src/tools/types.js';

describe('unified design review', () => {
  let registry: ToolRegistry;
  let context: ToolContext;
  let bridgeCall: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    registry = new ToolRegistry();
    registerDesignReviewTools(registry, EnvSchema.parse({ NODE_ENV: 'test' }));
    bridgeCall = vi.fn();
    context = {
      profile: 'core',
      bridge: { connected: true, call: bridgeCall },
      config: {
        bridgeTimeoutMs: 1000,
        artifactDir: '.easyeda-mcp-pro/artifacts',
        bridgeHost: '127.0.0.1',
        bridgePort: 49620,
      },
      vendors: { lcsc: null, jlcpcb: null, mouser: null, digikey: null },
    };
  });

  async function run(input: Record<string, unknown> = {}) {
    const tool = registry.get('easyeda_design_review');
    if (!tool) throw new Error('missing tool');
    return designReviewSchema.parse(
      await tool.handler(context, { projectId: 'p1', ...input } as never),
    );
  }

  const cleanBom = [
    {
      reference: 'R1',
      value: '10k',
      footprint: '0603',
      lcsc: 'C25804',
      mpn: 'RC0603',
      quantity: 1,
    },
  ];

  it('catches a planted floating pin, DRC clearance error and BOM footprint gap', async () => {
    bridgeCall.mockImplementation(async (method: string) => {
      if (method === 'design.erc')
        return {
          violations: [],
          errorCount: 0,
          warningCount: 0,
          inferredFloatingPins: [{ primitiveId: 'a', designator: 'U1', pinNumber: '5' }],
        };
      if (method === 'design.drc')
        return {
          violations: [
            {
              rule: 'Clearance',
              description: 'Track to pad 0.1 mm',
              severity: 'error',
              location: { x: 10, y: 20 },
              elements: [{ uuid: 'u-1', name: 'TRACK1' }],
            },
          ],
          errorCount: 1,
          warningCount: 0,
        };
      if (method === 'bom.generate')
        return [{ reference: 'C1', value: '1u', lcsc: 'C1', mpn: 'X' }];
      throw new Error('native read unavailable');
    });
    const review = await run({ include: ['erc', 'drc', 'bom'] });
    const byId = Object.fromEntries(review.sections.map((s) => [s.id, s]));
    expect(byId.erc?.status).toBe('WARNING');
    expect(byId.erc?.findings[0]).toMatchObject({ rule: 'FLOATING_PIN', refs: ['U1.5'] });
    expect(byId.drc?.status).toBe('FAIL');
    expect(byId.drc?.findings[0]).toMatchObject({ location: { x: 10, y: 20 }, refs: ['TRACK1'] });
    expect(byId.bom?.findings.map((f) => f.rule)).toContain('BOM_MISSING_FOOTPRINT');
    expect(review.verdict).toBe('blocked');
    expect(review.totals.errors).toBe(2);
    expect(review.manufacturing_approval).toBe(false);
  });

  it('reports an unavailable source as UNKNOWN, never PASS', async () => {
    bridgeCall.mockImplementation(async (method: string) => {
      if (method === 'design.erc') return { violations: [], errorCount: 0, warningCount: 0 };
      if (method === 'design.drc') throw new Error('PCB document is not focused');
      throw new Error('unexpected');
    });
    const review = await run({ include: ['erc', 'drc'] });
    expect(review.sections.find((s) => s.id === 'erc')?.status).toBe('PASS');
    const drc = review.sections.find((s) => s.id === 'drc');
    expect(drc).toMatchObject({ status: 'UNKNOWN', evidence: 'unavailable' });
    expect(drc?.unknowns[0]).toContain('not focused');
    expect(review.verdict).toBe('needs_review');
    expect(review.readiness.coverage).toEqual({ known_sections: 1, total_sections: 2 });
    expect(review.readiness.score).toBe(99);
  });

  it('gives no score when nothing could be read', async () => {
    bridgeCall.mockRejectedValue(new Error('offline'));
    const review = await run({ include: ['erc'] });
    expect(review.readiness.score).toBeNull();
    expect(review.verdict).toBe('needs_review');
  });

  it('passes a clean BOM and applies the severity-weighted score', async () => {
    bridgeCall.mockImplementation(async (method: string) => {
      if (method === 'bom.generate') return cleanBom;
      throw new Error('unexpected');
    });
    const review = await run({ include: ['bom'] });
    expect(review.sections[0]).toMatchObject({ status: 'PASS', counts: { errors: 0 } });
    expect(review.verdict).toBe('no_known_issues');
    expect(review.readiness.score).toBe(100);
  });

  it('is deterministic and rejects an empty project id', async () => {
    bridgeCall.mockResolvedValue(cleanBom);
    expect(await run({ include: ['bom'] })).toEqual(await run({ include: ['bom'] }));
    expect(() =>
      registry.get('easyeda_design_review')?.inputSchema.parse({ projectId: '' }),
    ).toThrow();
  });
});
