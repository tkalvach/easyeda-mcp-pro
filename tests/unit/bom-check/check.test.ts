import { describe, expect, it } from 'vitest';
import {
  checkBomLine,
  renderBomCheckCsv,
  summarizeBomCheck,
} from '../../../src/bom-check/check.js';

const options = { lowStockThreshold: 100, requireMpn: true, requireFootprint: true };
const full = {
  reference: 'R1, R2',
  value: '10k',
  footprint: 'R0603',
  lcsc: 'C25804',
  mpn: '0603WAF1002T5E',
  manufacturer: 'UNI-ROYAL',
  quantity: 2,
};
const found = { status: 'found', found: true, stock: 5000, unitPrice: 0.002, currency: 'USD' };

describe('checkBomLine', () => {
  it('marks a complete, in-stock line ok and splits references', () => {
    const row = checkBomLine(full, found, [], options);
    expect(row.status).toBe('ok');
    expect(row.references).toEqual(['R1', 'R2']);
    expect(row.stock).toBe(5000);
  });

  it('flags missing MPN and manufacturer as warning, missing footprint as error', () => {
    const noMpn = checkBomLine({ ...full, mpn: '', manufacturer: undefined }, found, [], options);
    expect(noMpn.status).toBe('warning');
    expect(noMpn.problems).toEqual(['MISSING_MPN', 'MISSING_MANUFACTURER']);
    const noFp = checkBomLine({ ...full, footprint: ' ' }, found, [], options);
    expect(noFp.status).toBe('error');
    expect(noFp.problems).toContain('MISSING_FOOTPRINT');
  });

  it('does not report a keyless no_match as unavailable', () => {
    const row = checkBomLine(full, { status: 'no_match', found: false }, [], options);
    expect(row.status).toBe('unverified');
    expect(row.problems).toEqual(['NOT_VERIFIED']);
  });

  it('reports supplier failure as lookup failed, out of stock and obsolete as errors', () => {
    expect(checkBomLine(full, { status: 'timeout', found: false }, [], options).problems).toEqual([
      'LOOKUP_FAILED',
    ]);
    expect(checkBomLine(full, { ...found, stock: 0 }, [], options).status).toBe('error');
    expect(
      checkBomLine(full, { ...found, lifecycle: 'discontinued' }, [], options).problems,
    ).toEqual(['OBSOLETE']);
    expect(checkBomLine(full, { ...found, stock: 20 }, [], options).problems).toEqual([
      'LOW_STOCK',
    ]);
  });

  it('skips the supplier check when there is no LCSC number', () => {
    const row = checkBomLine({ ...full, lcsc: '' }, undefined, [], options);
    expect(row.problems).toEqual(['MISSING_LCSC']);
  });

  it('honours require flags', () => {
    const row = checkBomLine({ ...full, mpn: '', footprint: '' }, found, [], {
      ...options,
      requireMpn: false,
      requireFootprint: false,
    });
    expect(row.problems).toEqual([]);
  });
});

describe('summary and csv', () => {
  it('counts statuses, parts and problems', () => {
    const rows = [
      checkBomLine(full, found, [], options),
      checkBomLine({ ...full, mpn: '' }, found, [], options),
    ];
    const summary = summarizeBomCheck(rows);
    expect(summary).toMatchObject({ rows: 2, parts: 4, ok: 1, warning: 1 });
    expect(summary.by_problem.MISSING_MPN).toBe(1);
  });

  it('neutralizes formula injection in CSV cells', () => {
    const row = checkBomLine({ ...full, value: '=cmd()' }, found, [], options);
    const csv = renderBomCheckCsv([row]);
    expect(csv).toContain(`"'=cmd()"`);
    expect(csv.split('\r\n')[0]).toContain('references,quantity');
  });
});
