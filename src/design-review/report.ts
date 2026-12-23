import { z } from 'zod';

/**
 * Unified design review: merges native ERC, native DRC, inferred semantic ERC, BOM
 * completeness and PCB production constraints into one report. Every section keeps its
 * own evidence class; a section without evidence is UNKNOWN, never PASS. The report is
 * advisory and never an electrical or manufacturing sign-off.
 */

export const designReviewSectionIds = ['erc', 'drc', 'semantic_erc', 'bom', 'board'] as const;
export type DesignReviewSectionId = (typeof designReviewSectionIds)[number];

export const designReviewStatusSchema = z.enum(['PASS', 'WARNING', 'FAIL', 'UNKNOWN']);
export type DesignReviewStatus = z.infer<typeof designReviewStatusSchema>;

const findingSchema = z.object({
  rule: z.string(),
  severity: z.enum(['error', 'warning', 'info']),
  message: z.string(),
  refs: z.array(z.string()).optional(),
  location: z.object({ x: z.number(), y: z.number() }).optional(),
  net: z.string().optional(),
});
export type DesignReviewFinding = z.infer<typeof findingSchema>;

const sectionSchema = z.object({
  id: z.enum(designReviewSectionIds),
  title: z.string(),
  status: designReviewStatusSchema,
  evidence: z.enum(['native', 'inferred', 'unavailable']),
  counts: z.object({
    errors: z.number().int().nonnegative(),
    warnings: z.number().int().nonnegative(),
    unknown: z.number().int().nonnegative(),
  }),
  summary: z.string(),
  findings: z.array(findingSchema),
  findings_truncated: z.boolean(),
  unknowns: z.array(z.string()),
  error: z.string().optional(),
});
export type DesignReviewSection = z.infer<typeof sectionSchema>;

export const designReviewSchema = z.object({
  project_id: z.string(),
  verdict: z.enum(['blocked', 'needs_review', 'no_known_issues']),
  readiness: z.object({
    score: z.number().int().min(0).max(100).nullable(),
    score_basis: z.string(),
    coverage: z.object({
      known_sections: z.number().int().nonnegative(),
      total_sections: z.number().int().nonnegative(),
    }),
  }),
  totals: z.object({
    errors: z.number().int().nonnegative(),
    warnings: z.number().int().nonnegative(),
    unknown: z.number().int().nonnegative(),
  }),
  sections: z.array(sectionSchema),
  unknowns: z.array(z.string()),
  human_review_required: z.array(z.string()),
  electrical_approval: z.literal(false),
  manufacturing_approval: z.literal(false),
});
export type DesignReview = z.infer<typeof designReviewSchema>;

export const MAX_FINDINGS_PER_SECTION = 25;

type Severity = 'error' | 'warning' | 'info';

function normalizeSeverity(value: unknown): Severity {
  return value === 'error' || value === 'warning' || value === 'info' ? value : 'info';
}

function finish(
  base: Pick<DesignReviewSection, 'id' | 'title' | 'evidence'> & {
    findings: DesignReviewFinding[];
    unknowns?: string[];
    nativeErrors?: number;
    nativeWarnings?: number;
    summaryWhenClean: string;
  },
): DesignReviewSection {
  const errors = Math.max(
    base.nativeErrors ?? 0,
    base.findings.filter((f) => f.severity === 'error').length,
  );
  const warnings = Math.max(
    base.nativeWarnings ?? 0,
    base.findings.filter((f) => f.severity === 'warning').length,
  );
  const unknowns = base.unknowns ?? [];
  const status: DesignReviewStatus =
    errors > 0 ? 'FAIL' : warnings > 0 ? 'WARNING' : unknowns.length > 0 ? 'UNKNOWN' : 'PASS';
  const summary =
    errors + warnings > 0
      ? `${errors} chyb, ${warnings} varování.`
      : unknowns.length > 0
        ? `Bez nálezů, ale ${unknowns.length} bodů nelze ověřit.`
        : base.summaryWhenClean;
  return {
    id: base.id,
    title: base.title,
    status,
    evidence: base.evidence,
    counts: { errors, warnings, unknown: unknowns.length },
    summary,
    findings: base.findings.slice(0, MAX_FINDINGS_PER_SECTION),
    findings_truncated: base.findings.length > MAX_FINDINGS_PER_SECTION,
    unknowns,
  };
}

export function unavailableSection(
  id: DesignReviewSectionId,
  title: string,
  error: string,
): DesignReviewSection {
  return {
    id,
    title,
    status: 'UNKNOWN',
    evidence: 'unavailable',
    counts: { errors: 0, warnings: 0, unknown: 1 },
    summary: 'Zdroj dat není dostupný, výsledek je neznámý.',
    findings: [],
    findings_truncated: false,
    unknowns: [error],
    error,
  };
}

type NativeRunData = {
  violations?: Array<{
    rule?: string;
    description?: string;
    severity?: string;
    net?: string;
    component?: string;
    location?: { x?: number; y?: number };
    elements?: Array<{ uuid?: string; type?: string; name?: string }>;
  }>;
  totalViolations?: number;
  errorCount?: number;
  warningCount?: number;
  inferredFloatingPins?: Array<{ primitiveId?: string; designator?: string; pinNumber?: string }>;
};

function refsOf(elements: NonNullable<NativeRunData['violations']>[number]['elements']) {
  const refs = (elements ?? [])
    .map((e) => e.name ?? e.uuid)
    .filter((r): r is string => typeof r === 'string' && r.length > 0);
  return refs.length > 0 ? refs : undefined;
}

/** Native ERC (schematic) or DRC (PCB) run, plus floating pins inferred by the bridge. */
export function buildNativeRuleSection(
  id: 'erc' | 'drc',
  data: NativeRunData,
): DesignReviewSection {
  const title =
    id === 'erc' ? 'Elektrická kontrola schématu (ERC)' : 'Kontrola pravidel desky (DRC)';
  const findings: DesignReviewFinding[] = (data.violations ?? []).map((v) => ({
    rule: v.rule ?? id.toUpperCase(),
    severity: normalizeSeverity(v.severity),
    message: v.description ?? '',
    refs: refsOf(v.elements) ?? (v.component ? [v.component] : undefined),
    ...(v.location && typeof v.location.x === 'number' && typeof v.location.y === 'number'
      ? { location: { x: v.location.x, y: v.location.y } }
      : {}),
    ...(v.net ? { net: v.net } : {}),
  }));
  const seen = new Set<string>();
  for (const pin of data.inferredFloatingPins ?? []) {
    const ref = `${pin.designator ?? pin.primitiveId ?? '?'}.${pin.pinNumber ?? '?'}`;
    if (seen.has(ref)) continue;
    seen.add(ref);
    findings.push({
      rule: 'FLOATING_PIN',
      severity: 'warning',
      message: `Nezapojený pin ${ref}.`,
      refs: [ref],
    });
  }
  const errorOnly = findings.filter((f) => f.severity !== 'info');
  return finish({
    id,
    title,
    evidence: 'native',
    // Native aggregates stay authoritative when the detail list is shorter.
    findings: [
      ...errorOnly.sort((a, b) =>
        a.severity === b.severity ? 0 : a.severity === 'error' ? -1 : 1,
      ),
      ...findings.filter((f) => f.severity === 'info'),
    ],
    nativeErrors: data.errorCount,
    nativeWarnings: data.warningCount,
    summaryWhenClean: 'Bez nálezů.',
  });
}

export type SemanticIssue = {
  code: string;
  message: string;
  severity: 'error' | 'warning';
  netName?: string;
  componentRef?: string;
  pin?: string;
};

export function buildSemanticSection(input: {
  errors: SemanticIssue[];
  warnings: SemanticIssue[];
  pinReadFailures: number;
  componentInventoryComplete: boolean;
}): DesignReviewSection {
  const toFinding = (i: SemanticIssue): DesignReviewFinding => ({
    rule: i.code,
    severity: i.severity,
    message: i.message,
    refs: i.componentRef ? [i.pin ? `${i.componentRef}.${i.pin}` : i.componentRef] : undefined,
    ...(i.netName ? { net: i.netName } : {}),
  });
  const unknowns: string[] = [];
  if (input.pinReadFailures > 0) {
    unknowns.push(`U ${input.pinReadFailures} součástek se nepodařilo přečíst piny.`);
  }
  if (!input.componentInventoryComplete) {
    unknowns.push('Seznam součástek ve schématu je neúplný.');
  }
  const section = finish({
    id: 'semantic_erc',
    title: 'Sémantická kontrola sítí',
    evidence: 'inferred',
    findings: [...input.errors, ...input.warnings].map(toFinding),
    unknowns,
    summaryWhenClean: 'Bez nálezů v odvozené netlistě.',
  });
  return {
    ...section,
    summary: `${section.summary} Typy pinů jsou odvozené z názvů, ne z datasheetu.`,
  };
}

export type BomLine = {
  reference: string;
  value?: string;
  footprint?: string;
  lcsc?: string;
  mpn?: string;
  quantity?: number;
};

/** Local BOM completeness only: no supplier lookups, works without API keys. */
export function buildBomSection(entries: BomLine[]): DesignReviewSection {
  const findings: DesignReviewFinding[] = [];
  const blank = (v: string | undefined) => v === undefined || v.trim() === '';
  for (const entry of entries) {
    if (blank(entry.footprint)) {
      findings.push({
        rule: 'BOM_MISSING_FOOTPRINT',
        severity: 'error',
        message: `Položka ${entry.reference} nemá pouzdro (footprint).`,
        refs: [entry.reference],
      });
    }
    if (blank(entry.value)) {
      findings.push({
        rule: 'BOM_MISSING_VALUE',
        severity: 'warning',
        message: `Položka ${entry.reference} nemá hodnotu.`,
        refs: [entry.reference],
      });
    }
    if (blank(entry.lcsc)) {
      findings.push({
        rule: 'BOM_MISSING_LCSC',
        severity: 'warning',
        message: `Položka ${entry.reference} nemá číslo LCSC.`,
        refs: [entry.reference],
      });
    }
    if (blank(entry.mpn)) {
      findings.push({
        rule: 'BOM_MISSING_MPN',
        severity: 'warning',
        message: `Položka ${entry.reference} nemá výrobní číslo (MPN).`,
        refs: [entry.reference],
      });
    }
  }
  if (entries.length === 0) {
    findings.push({
      rule: 'BOM_EMPTY',
      severity: 'warning',
      message: 'BOM neobsahuje žádné položky.',
    });
  }
  return finish({
    id: 'bom',
    title: 'Kompletnost BOM',
    evidence: 'native',
    findings,
    summaryWhenClean: `${entries.length} položek, všechny mají pouzdro, hodnotu, LCSC a MPN.`,
  });
}

export type BoardCheck = {
  errors: Array<{ code: string; message: string; remediationHint?: string }>;
  warnings: Array<{ code: string; message: string; remediationHint?: string }>;
  unknownChecks: Array<{ area: string; missingFields: string[] }>;
  observed: boolean;
};

export function buildBoardSection(input: BoardCheck): DesignReviewSection {
  if (!input.observed) {
    return unavailableSection(
      'board',
      'Výrobní omezení desky',
      'Nativní čtení desky není dostupné; zobraz PCB dokument a zkus znovu.',
    );
  }
  const toFinding = (
    i: { code: string; message: string },
    severity: 'error' | 'warning',
  ): DesignReviewFinding => ({ rule: i.code, severity, message: i.message });
  return finish({
    id: 'board',
    title: 'Výrobní omezení desky',
    evidence: 'inferred',
    findings: [
      ...input.errors.map((i) => toFinding(i, 'error')),
      ...input.warnings.map((i) => toFinding(i, 'warning')),
    ],
    unknowns: input.unknownChecks.map((u) => `${u.area}: chybí ${u.missingFields.join(', ')}`),
    summaryWhenClean: 'Bez nálezů.',
  });
}

/**
 * Score covers only sections with evidence; coverage tells how many that was. It is a
 * triage number, not a fabrication verdict: 100 minus 25 per error, 5 per warning and
 * 1 per unknown item (at most 10), floored at 0.
 */
export function buildDesignReview(
  projectId: string,
  sections: DesignReviewSection[],
): DesignReview {
  const totals = sections.reduce(
    (acc, s) => ({
      errors: acc.errors + s.counts.errors,
      warnings: acc.warnings + s.counts.warnings,
      unknown: acc.unknown + s.counts.unknown,
    }),
    { errors: 0, warnings: 0, unknown: 0 },
  );
  const known = sections.filter((s) => s.evidence !== 'unavailable');
  const score =
    known.length === 0
      ? null
      : Math.max(0, 100 - 25 * totals.errors - 5 * totals.warnings - Math.min(10, totals.unknown));
  const verdict: DesignReview['verdict'] =
    totals.errors > 0
      ? 'blocked'
      : totals.warnings > 0 || totals.unknown > 0
        ? 'needs_review'
        : 'no_known_issues';
  const unknowns = sections.flatMap((s) => s.unknowns.map((u) => `${s.title}: ${u}`));
  return {
    project_id: projectId,
    verdict,
    readiness: {
      score,
      score_basis:
        '100 minus 25 za chybu, 5 za varování a 1 za neznámý bod (nejvýše 10); počítá jen sekce s dostupnými daty (viz coverage). Orientační číslo, ne schválení výroby.',
      coverage: { known_sections: known.length, total_sections: sections.length },
    },
    totals,
    sections,
    unknowns,
    human_review_required: [
      'Zapojení podle datasheetů (napájení, polarity, úrovně signálů).',
      'Výrobní parametry u zvoleného výrobce (minimální vodič, mezera, vrtání).',
      'Kompletní pravidla DRC nastavená v EasyEDA.',
    ],
    electrical_approval: false,
    manufacturing_approval: false,
  };
}
