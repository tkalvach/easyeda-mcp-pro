import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetProjectBackups } from '../../../src/tools/project-backup.js';
import { registerProjectLifecycleTools } from '../../../src/tools/L1_project_lifecycle.js';
import { handleRegisteredToolCall } from '../../../src/tools/registry.js';
import type { ToolContext, ToolDefinition } from '../../../src/tools/types.js';

const tools = new Map<string, ToolDefinition>();
registerProjectLifecycleTools({ register: (tool) => void tools.set(tool.name, tool) });

const artifactDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eda-backup-'));
afterAll(() => fs.rmSync(artifactDir, { recursive: true, force: true }));
beforeEach(() => resetProjectBackups());

/** Smallest valid ZIP: an empty local header followed by an end-of-central-directory record. */
const ZIP = Buffer.concat([
  Buffer.from([0x50, 0x4b, 0x03, 0x04]),
  Buffer.alloc(26),
  Buffer.from([0x50, 0x4b, 0x05, 0x06]),
  Buffer.alloc(18),
]);

function setup(options: { active?: string; bytes?: Buffer } = {}) {
  const state = { active: options.active ?? 'p1' };
  const bytes = options.bytes ?? ZIP;
  const call = vi.fn(async (method: string) => {
    if (method === 'project.activeId') return { projectId: state.active };
    if (method === 'project.backup') {
      return {
        success: true,
        status: 'exported',
        file: { base64: bytes.toString('base64'), byteLength: bytes.byteLength },
      };
    }
    return { success: true, status: 'imported', projectId: state.active };
  });
  const context = {
    profile: 'full',
    bridge: { connected: true, call },
    config: { artifactDir, EASYEDA_REQUIRE_BACKUP: true },
    vendors: {},
  } as unknown as ToolContext;
  const run = async (name: string, input: Record<string, unknown>) =>
    (await handleRegisteredToolCall(tools.get(name)!, context, input, {})) as {
      isError?: boolean;
      structuredContent?: Record<string, unknown>;
      content: Array<{ text?: string }>;
    };
  const write = () =>
    run('easyeda_pcb_import_from_schematic', { projectId: 'p1', confirmWrite: true });
  const writes = () => call.mock.calls.filter(([m]) => m === 'pcb.importFromSchematic').length;
  return { state, run, write, writes };
}

describe('mandatory project backup', () => {
  it('refuses a write without a backup', async () => {
    const { write, writes } = setup();
    const result = await write();
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain('ERR_BACKUP_REQUIRED');
    expect(writes()).toBe(0);
  });

  it('stores a new file and then allows writes to that project only', async () => {
    const { state, run, write, writes } = setup();
    const backup = await run('easyeda_project_backup', { projectId: 'p1' });
    const filePath = backup.structuredContent?.filePath as string;
    expect(fs.readFileSync(filePath)).toEqual(ZIP);
    expect((await write()).isError).toBeUndefined();
    state.active = 'p2';
    expect((await write()).isError).toBe(true);
    expect(writes()).toBe(1);
  });

  it('refuses again when the backup file disappears', async () => {
    const { run, write } = setup();
    const backup = await run('easyeda_project_backup', { projectId: 'p1' });
    fs.rmSync(backup.structuredContent?.filePath as string);
    expect((await write()).isError).toBe(true);
  });

  it('does not accept a file that is not a readable archive', async () => {
    const { run, write } = setup({ bytes: ZIP.subarray(0, 30) });
    const backup = await run('easyeda_project_backup', { projectId: 'p1' });
    expect(backup.structuredContent).toMatchObject({ success: false });
    expect((await write()).isError).toBe(true);
  });

  it('never writes outside the artifact directory', async () => {
    const { run, write } = setup();
    const backup = await run('easyeda_project_backup', { projectId: 'p1', filePath: '../x.epro2' });
    expect(backup.isError ?? backup.structuredContent?.success === false).toBe(true);
    expect((await write()).isError).toBe(true);
  });
});
