import { describe, expect, it } from 'vitest';
import {
  compareNetlist,
  parsePinRef,
  specToBlockInput,
  validateSpec,
  type SchematicSpec,
} from '../../../src/schematic-build/spec.js';

const device = { libraryUuid: 'lib', uuid: 'dev' };
const spec: SchematicSpec = {
  projectId: 'p',
  anchor: { x: 100, y: 200 },
  components: [
    { ref: 'R1', deviceItem: device },
    { ref: 'D1', deviceItem: device, x: 140, y: 210 },
  ],
  existingComponents: [{ ref: 'J1', primitiveId: 'pid-j1' }],
  nets: [
    { netName: 'VCC', pins: ['J1.1', 'R1.1'] },
    { netName: 'LED', pins: ['R1.2', 'D1.2'] },
    { netName: 'GND', pins: ['D1.1', 'J1.2'] },
  ],
  netPorts: [],
};

describe('parsePinRef', () => {
  it('splits at the last dot', () => {
    expect(parsePinRef('U1.3')).toEqual({ ref: 'U1', pin: '3' });
    expect(parsePinRef('U1')).toBeUndefined();
    expect(parsePinRef('.3')).toBeUndefined();
    expect(parsePinRef('U1.')).toBeUndefined();
  });
});

describe('validateSpec', () => {
  it('accepts a consistent spec', () => {
    expect(validateSpec(spec).filter((p) => p.severity === 'error')).toEqual([]);
  });

  it('reports unknown refs, bad pins, duplicate pins and duplicate nets', () => {
    const problems = validateSpec({
      ...spec,
      nets: [
        { netName: 'A', pins: ['R1.1', 'X9.1', 'bad'] },
        { netName: 'B', pins: ['R1.1', 'D1.1'] },
        { netName: 'A', pins: ['D1.2'] },
      ],
    });
    const codes = problems.map((p) => p.code);
    expect(codes).toContain('SPEC_UNKNOWN_REF');
    expect(codes).toContain('SPEC_BAD_PIN_REF');
    expect(codes).toContain('SPEC_DUPLICATE_PIN');
    expect(codes).toContain('SPEC_DUPLICATE_NET');
  });

  it('flags duplicate refs and warns about unused parts', () => {
    const problems = validateSpec({
      ...spec,
      components: [...spec.components, { ref: 'R1', deviceItem: device }],
      nets: [{ netName: 'VCC', pins: ['J1.1', 'J1.2'] }],
    });
    expect(problems.map((p) => p.code)).toEqual(
      expect.arrayContaining(['SPEC_DUPLICATE_REF', 'SPEC_UNUSED_COMPONENT']),
    );
  });
});

describe('specToBlockInput', () => {
  it('turns nets into per-component pin connections and offsets', () => {
    const block = specToBlockInput(spec);
    expect(block.components?.find((c) => c.ref === 'R1')?.pinConnections).toEqual([
      { pin: '1', netName: 'VCC' },
      { pin: '2', netName: 'LED' },
    ]);
    expect(block.components?.find((c) => c.ref === 'D1')?.placementOffset).toEqual({
      dx: 40,
      dy: 10,
    });
    expect(block.components?.find((c) => c.ref === 'R1')?.placementOffset).toBeUndefined();
    expect(block.existingComponents?.[0]?.pinConnections).toEqual([
      { pin: '1', netName: 'VCC' },
      { pin: '2', netName: 'GND' },
    ]);
  });
});

describe('compareNetlist', () => {
  const designators = new Map([
    ['R1', 'R5'],
    ['D1', 'D2'],
    ['J1', 'J1'],
  ]);
  const newRefs = new Set(['R1', 'D1']);
  const live = [
    {
      netName: 'VCC',
      nodes: [
        { component: 'J1', pin: '1' },
        { component: 'R5', pin: '1' },
        { component: 'U9', pin: '4' },
      ],
    },
    {
      netName: 'LED',
      nodes: [
        { component: 'R5', pin: '2' },
        { component: 'D2', pin: '2' },
      ],
    },
    {
      netName: 'GND',
      nodes: [
        { component: 'D2', pin: '1' },
        { component: 'J1', pin: '2' },
      ],
    },
  ];

  it('matches and reports merges with parts that were already on the sheet', () => {
    const result = compareNetlist(spec, designators, live, newRefs);
    expect(result.matches).toBe(true);
    expect(result.merged_with_other_parts).toEqual([{ net: 'VCC', pins: ['U9.4'] }]);
  });

  it('reports missing and unexpected connections', () => {
    const broken = [
      live[0]!,
      { netName: 'LED', nodes: [{ component: 'R5', pin: '2' }] },
      {
        netName: 'GND',
        nodes: [
          { component: 'D2', pin: '1' },
          { component: 'D2', pin: '2' },
          { component: 'J1', pin: '2' },
        ],
      },
    ];
    const result = compareNetlist(spec, designators, broken, newRefs);
    expect(result.matches).toBe(false);
    expect(result.missing_connections).toEqual([{ net: 'LED', pin: 'D1.2' }]);
    expect(result.unexpected_connections).toEqual([{ net: 'GND', pin: 'D1.2' }]);
  });

  it('does not flag pre-existing parts for connections they already had', () => {
    const withOther = [...live, { netName: 'X', nodes: [{ component: 'J1', pin: '9' }] }];
    expect(compareNetlist(spec, designators, withOther, newRefs).matches).toBe(true);
  });
});
