import { normalizeSchematicNets } from '../schematic-model/normalize.js';
import type { WorkflowBlockInput } from '../workflows/types.js';

/** Text specification of a schematic: parts plus a netlist written as "REF.PIN" strings. */
export interface SchematicSpec {
  projectId: string;
  anchor: { x: number; y: number };
  spacing?: number;
  components: Array<{
    ref: string;
    deviceItem: { libraryUuid: string; uuid: string };
    x?: number;
    y?: number;
    rotation?: number;
    mirror?: boolean;
  }>;
  existingComponents: Array<{ ref: string; primitiveId: string }>;
  nets: Array<{ netName: string; pins: string[] }>;
  netPorts: Array<{
    netName: string;
    portType?: 'input' | 'output' | 'bidirectional' | 'triState' | 'passive';
    rotation?: number;
  }>;
}

export interface ParsedPin {
  ref: string;
  pin: string;
}

/** "U1.3" -> { ref: "U1", pin: "3" }. The pin is everything after the last dot. */
export function parsePinRef(text: string): ParsedPin | undefined {
  const index = text.lastIndexOf('.');
  if (index <= 0 || index === text.length - 1) return undefined;
  return { ref: text.slice(0, index).trim(), pin: text.slice(index + 1).trim() };
}

export interface SpecProblem {
  code:
    | 'SPEC_DUPLICATE_REF'
    | 'SPEC_BAD_PIN_REF'
    | 'SPEC_UNKNOWN_REF'
    | 'SPEC_DUPLICATE_PIN'
    | 'SPEC_DUPLICATE_NET'
    | 'SPEC_SINGLE_PIN_NET'
    | 'SPEC_UNUSED_COMPONENT';
  severity: 'error' | 'warning';
  message: string;
}

/** Static checks of the text spec; nothing here touches the bridge. */
export function validateSpec(spec: SchematicSpec): SpecProblem[] {
  const problems: SpecProblem[] = [];
  const refs = new Set<string>();
  for (const entry of [...spec.components, ...spec.existingComponents]) {
    if (refs.has(entry.ref)) {
      problems.push({
        code: 'SPEC_DUPLICATE_REF',
        severity: 'error',
        message: `Reference "${entry.ref}" is used more than once.`,
      });
    }
    refs.add(entry.ref);
  }
  const seenNets = new Set<string>();
  const pinOwner = new Map<string, string>();
  const used = new Set<string>();
  for (const net of spec.nets) {
    const canonical = canonicalNetName(net.netName);
    if (seenNets.has(canonical)) {
      problems.push({
        code: 'SPEC_DUPLICATE_NET',
        severity: 'error',
        message: `Net "${net.netName}" is listed more than once; merge its pins into one entry.`,
      });
    }
    seenNets.add(canonical);
    if (
      net.pins.length < 2 &&
      !spec.netPorts.some((p) => canonicalNetName(p.netName) === canonical)
    )
      problems.push({
        code: 'SPEC_SINGLE_PIN_NET',
        severity: 'warning',
        message: `Net "${net.netName}" has fewer than two pins and no net port.`,
      });
    for (const text of net.pins) {
      const parsed = parsePinRef(text);
      if (!parsed) {
        problems.push({
          code: 'SPEC_BAD_PIN_REF',
          severity: 'error',
          message: `"${text}" is not in the form REF.PIN (for example U1.3).`,
        });
        continue;
      }
      if (!refs.has(parsed.ref)) {
        problems.push({
          code: 'SPEC_UNKNOWN_REF',
          severity: 'error',
          message: `Pin "${text}" refers to "${parsed.ref}", which is not a listed component.`,
        });
        continue;
      }
      used.add(parsed.ref);
      const key = `${parsed.ref}.${parsed.pin}`;
      const owner = pinOwner.get(key);
      if (owner !== undefined && owner !== canonical) {
        problems.push({
          code: 'SPEC_DUPLICATE_PIN',
          severity: 'error',
          message: `Pin ${key} is assigned to both "${owner}" and "${net.netName}".`,
        });
      }
      pinOwner.set(key, canonical);
    }
  }
  for (const component of spec.components) {
    if (!used.has(component.ref)) {
      problems.push({
        code: 'SPEC_UNUSED_COMPONENT',
        severity: 'warning',
        message: `Component "${component.ref}" has no pin in any net.`,
      });
    }
  }
  return problems;
}

export function canonicalNetName(name: string): string {
  const net = normalizeSchematicNets([{ netName: name, nodes: [] }])[0];
  return net?.canonicalNetName ?? name;
}

/** Convert the net-oriented spec into the component-oriented workflow input used by the planner. */
export function specToBlockInput(spec: SchematicSpec): WorkflowBlockInput {
  const connections = new Map<string, Array<{ pin: string; netName: string }>>();
  for (const net of spec.nets) {
    for (const text of net.pins) {
      const parsed = parsePinRef(text);
      if (!parsed) continue;
      const list = connections.get(parsed.ref) ?? [];
      list.push({ pin: parsed.pin, netName: net.netName });
      connections.set(parsed.ref, list);
    }
  }
  return {
    projectId: spec.projectId,
    mode: 'apply',
    anchor: spec.anchor,
    spacing: spec.spacing,
    components: spec.components.map((component) => ({
      ref: component.ref,
      role: 'spec',
      deviceItem: component.deviceItem,
      rotation: component.rotation,
      mirror: component.mirror,
      placementOffset:
        component.x !== undefined || component.y !== undefined
          ? {
              dx: (component.x ?? spec.anchor.x) - spec.anchor.x,
              dy: (component.y ?? spec.anchor.y) - spec.anchor.y,
            }
          : undefined,
      pinConnections: connections.get(component.ref) ?? [],
    })),
    existingComponents: spec.existingComponents.map((component) => ({
      ref: component.ref,
      role: 'spec',
      primitiveId: component.primitiveId,
      pinConnections: connections.get(component.ref) ?? [],
    })),
    netPorts: spec.netPorts,
    wires: [],
  };
}

export interface LiveNet {
  netName?: string;
  nodes?: Array<{ component?: string; pin?: string }>;
}

export interface NetlistComparison {
  matches: boolean;
  missing_connections: Array<{ net: string; pin: string }>;
  unexpected_connections: Array<{ net: string; pin: string }>;
  merged_with_other_parts: Array<{ net: string; pins: string[] }>;
}

/**
 * Compare the requested netlist with the live one.
 *
 * `designators` maps each spec ref to the designator EasyEDA assigned to it. Only pins of parts
 * named in the spec decide the result: a requested net may legitimately merge with pins of other
 * parts already on the sheet (reported separately), but a spec part must not sit in a net it was
 * not given and must appear in every net it was given. `newRefs` are the refs placed by this
 * run; pre-existing parts are only checked for the connections the spec adds to them.
 */
function expectedPinNets(nets: SchematicSpec['nets']): Map<string, string> {
  const result = new Map<string, string>();
  for (const net of nets) {
    for (const text of net.pins) {
      const parsed = parsePinRef(text);
      if (parsed) result.set(`${parsed.ref}.${parsed.pin}`, canonicalNetName(net.netName));
    }
  }
  return result;
}

function toLiveModel(liveNets: LiveNet[]) {
  return normalizeSchematicNets(
    liveNets.map((net) => ({
      netName: net.netName ?? '',
      nodes: (net.nodes ?? []).map((node) => ({ component: node.component, pin: node.pin })),
    })),
  );
}

export function compareNetlist(
  spec: Pick<SchematicSpec, 'nets'>,
  designators: ReadonlyMap<string, string>,
  liveNets: LiveNet[],
  newRefs: ReadonlySet<string>,
): NetlistComparison {
  const specDesignators = new Set(designators.values());
  const live = toLiveModel(liveNets);
  const liveByName = new Map(live.map((net) => [net.canonicalNetName, net]));
  const missing: NetlistComparison['missing_connections'] = [];
  const merged: NetlistComparison['merged_with_other_parts'] = [];

  for (const net of spec.nets) {
    const actual = liveByName.get(canonicalNetName(net.netName));
    const actualPins = new Set(
      (actual?.nodes ?? []).map((node) => `${node.componentRef}.${node.pin}`),
    );
    for (const text of net.pins) {
      const parsed = parsePinRef(text);
      const designator = parsed ? designators.get(parsed.ref) : undefined;
      if (!parsed || designator === undefined || !actualPins.has(`${designator}.${parsed.pin}`)) {
        missing.push({ net: net.netName, pin: text });
      }
    }
    const others = [...actualPins].filter(
      (key) => !specDesignators.has(key.slice(0, key.indexOf('.'))),
    );
    if (others.length > 0) merged.push({ net: net.netName, pins: others.sort() });
  }

  const toSpecRef = new Map(
    [...designators]
      .filter(([ref]) => newRefs.has(ref))
      .map(([ref, designator]) => [designator, ref]),
  );
  const expected = expectedPinNets(spec.nets);
  const unexpected: NetlistComparison['unexpected_connections'] = [];
  for (const entry of live) {
    for (const node of entry.nodes) {
      const specRef = toSpecRef.get(node.componentRef);
      if (
        specRef !== undefined &&
        expected.get(`${specRef}.${node.pin}`) !== entry.canonicalNetName
      ) {
        unexpected.push({ net: entry.canonicalNetName, pin: `${specRef}.${node.pin}` });
      }
    }
  }

  return {
    matches: missing.length === 0 && unexpected.length === 0,
    missing_connections: missing,
    unexpected_connections: unexpected,
    merged_with_other_parts: merged,
  };
}
