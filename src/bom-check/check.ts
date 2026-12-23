/**
 * BOM check: one table row per BOM line with a single status, the problems
 * behind it, supplier stock and price, and alternates. Pure logic, no I/O.
 *
 * Supplier evidence stays honest: the keyless LCSC lookup only scans limited
 * in-stock snapshots, so "no match" never proves a part is unavailable. Such a
 * row is "unverified", not an error.
 */

export type BomCheckStatus = 'ok' | 'warning' | 'unverified' | 'error';

export type BomCheckProblem =
  | 'MISSING_REFERENCE'
  | 'MISSING_VALUE'
  | 'MISSING_FOOTPRINT'
  | 'MISSING_LCSC'
  | 'MISSING_MPN'
  | 'MISSING_MANUFACTURER'
  | 'NOT_VERIFIED'
  | 'LOOKUP_FAILED'
  | 'OUT_OF_STOCK'
  | 'LOW_STOCK'
  | 'OBSOLETE';

export interface BomCheckLine {
  reference: string;
  value?: string;
  footprint?: string;
  lcsc?: string;
  mpn?: string;
  manufacturer?: string;
  quantity?: number;
}

export interface BomCheckSupplier {
  status: string;
  found: boolean;
  stock?: number;
  lifecycle?: string;
  unitPrice?: number;
  currency?: string;
  classification?: string;
}

export interface BomCheckAlternate {
  supplier: string;
  lcsc?: string;
  mpn?: string;
  manufacturer?: string;
  stock: number;
  unit_price?: number;
  currency?: string;
  compatibility: string;
}

export interface BomCheckRow {
  references: string[];
  quantity: number;
  value: string;
  footprint: string;
  manufacturer: string;
  mpn: string;
  lcsc: string;
  status: BomCheckStatus;
  problems: BomCheckProblem[];
  stock?: number;
  unit_price?: number;
  currency?: string;
  classification?: string;
  lifecycle?: string;
  alternates: BomCheckAlternate[];
}

export interface BomCheckOptions {
  lowStockThreshold: number;
  requireMpn: boolean;
  requireFootprint: boolean;
}

const blank = (v: string | undefined): boolean => v === undefined || v.trim() === '';
const text = (v: string | undefined): string => (v ?? '').trim();

const ERROR_PROBLEMS = new Set<BomCheckProblem>([
  'MISSING_REFERENCE',
  'MISSING_FOOTPRINT',
  'OUT_OF_STOCK',
  'OBSOLETE',
]);
const UNVERIFIED_PROBLEMS = new Set<BomCheckProblem>(['NOT_VERIFIED', 'LOOKUP_FAILED']);

export function splitReferences(reference: string | undefined): string[] {
  return (reference ?? '')
    .split(',')
    .map((r) => r.trim())
    .filter((r) => r.length > 0);
}

function rowStatus(problems: BomCheckProblem[]): BomCheckStatus {
  if (problems.some((p) => ERROR_PROBLEMS.has(p))) return 'error';
  if (problems.length === 0) return 'ok';
  if (problems.every((p) => UNVERIFIED_PROBLEMS.has(p))) return 'unverified';
  return problems.some((p) => !UNVERIFIED_PROBLEMS.has(p)) ? 'warning' : 'unverified';
}

function localProblems(
  line: BomCheckLine,
  references: string[],
  options: BomCheckOptions,
): BomCheckProblem[] {
  const checks: Array<[boolean, BomCheckProblem]> = [
    [references.length === 0, 'MISSING_REFERENCE'],
    [blank(line.value), 'MISSING_VALUE'],
    [options.requireFootprint && blank(line.footprint), 'MISSING_FOOTPRINT'],
    [blank(line.lcsc), 'MISSING_LCSC'],
    [options.requireMpn && blank(line.mpn), 'MISSING_MPN'],
    [blank(line.manufacturer), 'MISSING_MANUFACTURER'],
  ];
  return checks.filter(([failed]) => failed).map(([, problem]) => problem);
}

function supplierProblem(
  supplier: BomCheckSupplier | undefined,
  lowStockThreshold: number,
): BomCheckProblem | undefined {
  if (!supplier) return 'NOT_VERIFIED';
  if (!supplier.found) return supplier.status === 'no_match' ? 'NOT_VERIFIED' : 'LOOKUP_FAILED';
  const stock = supplier.stock ?? 0;
  if (supplier.lifecycle === 'discontinued') return 'OBSOLETE';
  if (stock <= 0) return 'OUT_OF_STOCK';
  return stock < lowStockThreshold ? 'LOW_STOCK' : undefined;
}

function supplierFields(supplier: BomCheckSupplier | undefined) {
  if (!supplier?.found) return {};
  return {
    stock: supplier.stock ?? 0,
    ...(supplier.unitPrice !== undefined
      ? { unit_price: supplier.unitPrice, currency: supplier.currency }
      : {}),
    ...(supplier.classification ? { classification: supplier.classification } : {}),
    ...(supplier.lifecycle ? { lifecycle: supplier.lifecycle } : {}),
  };
}

export function checkBomLine(
  line: BomCheckLine,
  supplier: BomCheckSupplier | undefined,
  alternates: BomCheckAlternate[],
  options: BomCheckOptions,
): BomCheckRow {
  const references = splitReferences(line.reference);
  const problems = localProblems(line, references, options);
  if (!blank(line.lcsc)) {
    const problem = supplierProblem(supplier, options.lowStockThreshold);
    if (problem) problems.push(problem);
  }
  const quantity = Number.isSafeInteger(line.quantity) ? (line.quantity as number) : 0;
  return {
    references,
    quantity: quantity > 0 ? quantity : references.length,
    value: text(line.value),
    footprint: text(line.footprint),
    manufacturer: text(line.manufacturer),
    mpn: text(line.mpn),
    lcsc: text(line.lcsc),
    status: rowStatus(problems),
    problems,
    ...supplierFields(supplier),
    alternates,
  };
}

export interface BomCheckSummary {
  rows: number;
  parts: number;
  ok: number;
  warning: number;
  unverified: number;
  error: number;
  by_problem: Partial<Record<BomCheckProblem, number>>;
}

export function summarizeBomCheck(rows: BomCheckRow[]): BomCheckSummary {
  const summary: BomCheckSummary = {
    rows: rows.length,
    parts: rows.reduce((n, r) => n + r.quantity, 0),
    ok: 0,
    warning: 0,
    unverified: 0,
    error: 0,
    by_problem: {},
  };
  for (const row of rows) {
    summary[row.status] += 1;
    for (const p of row.problems) summary.by_problem[p] = (summary.by_problem[p] ?? 0) + 1;
  }
  return summary;
}

const CSV_COLUMNS = [
  'references',
  'quantity',
  'value',
  'footprint',
  'manufacturer',
  'mpn',
  'lcsc',
  'status',
  'problems',
  'stock',
  'unit_price',
  'currency',
  'alternates',
] as const;

function csvCell(value: string | number | undefined): string {
  let cell = value === undefined ? '' : String(value);
  // Quoting alone does not stop spreadsheet formula execution.
  if (/^[\s\u00a0\ufeff]*[=+@-]/.test(cell)) cell = "'" + cell;
  return '"' + cell.replaceAll('"', '""') + '"';
}

export function renderBomCheckCsv(rows: BomCheckRow[]): string {
  const lines = rows.map((row) =>
    [
      row.references.join(' '),
      row.quantity,
      row.value,
      row.footprint,
      row.manufacturer,
      row.mpn,
      row.lcsc,
      row.status,
      row.problems.join(' '),
      row.stock,
      row.unit_price,
      row.currency,
      row.alternates
        .map((a) => a.lcsc ?? a.mpn ?? '')
        .filter(Boolean)
        .join(' '),
    ]
      .map(csvCell)
      .join(','),
  );
  return [CSV_COLUMNS.join(','), ...lines].join('\r\n') + '\r\n';
}
