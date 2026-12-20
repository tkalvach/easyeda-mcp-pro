/**
 * EasyEDA has no undo through its API, so a design write is refused until this server process
 * has stored a backup of the active project (see easyeda_project_backup).
 */
import * as fs from 'node:fs';
import { type ToolContext, type ToolDefinition } from './types.js';

export interface ProjectBackupRecord {
  projectId: string;
  filePath: string;
  byteLength: number;
  sha256: string;
  createdAt: string;
}

const records = new Map<string, ProjectBackupRecord>();

export function recordProjectBackup(record: ProjectBackupRecord): void {
  records.set(record.projectId, record);
}

export function resetProjectBackups(): void {
  records.clear();
}

/** A project file is a ZIP archive: local header at the start, end-of-central-directory at the end. */
export function isReadableProjectArchive(bytes: Buffer): boolean {
  if (bytes.byteLength < 22 || bytes.readUInt32LE(0) !== 0x04034b50) return false;
  // The end record is followed only by an optional comment of at most 65535 bytes.
  const tail = bytes.subarray(Math.max(0, bytes.byteLength - 22 - 0xffff));
  return tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06])) !== -1;
}

function needsBackup(tool: ToolDefinition, raw: Record<string, unknown>): boolean {
  // Catalog and library writes do not touch the open project.
  if (tool.group === 'catalog' || tool.group === 'library') return false;
  const effect = tool.sideEffect ?? (tool.confirmWrite ? 'design-mutation' : 'read-only');
  if (effect !== 'design-mutation' && effect !== 'external-action') return false;
  if (tool.confirmationPolicy === 'apply-mode' && raw.mode !== 'apply') return false;
  // Closing without saving or discarding cannot change the design.
  if (tool.name === 'easyeda_project_close') {
    return raw.mode !== undefined && raw.mode !== 'refuse_if_dirty';
  }
  return true;
}

function stillOnDisk(record: ProjectBackupRecord): boolean {
  try {
    return fs.statSync(record.filePath).size === record.byteLength;
  } catch {
    return false;
  }
}

/** Returns why the write must be refused, or undefined when it may proceed. */
export async function projectBackupRefusal(
  context: ToolContext,
  tool: ToolDefinition,
  raw: Record<string, unknown>,
): Promise<string | undefined> {
  if (context.config.EASYEDA_REQUIRE_BACKUP !== true) return undefined;
  // Hosted Cloud cannot keep a file on the user's machine; the gate is local-only.
  if (context.config.MCP_BRIDGE_BACKEND === 'remote_relay') return undefined;
  if (!needsBackup(tool, raw)) return undefined;

  const hint = 'Run easyeda_project_backup for the active project, then retry. No write attempted.';
  let projectId: unknown;
  try {
    const active = await context.bridge.call<Record<string, never>, { projectId?: unknown }>(
      'project.activeId',
      {},
    );
    projectId = active?.projectId;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return `Cannot identify the active project (${reason}). Check the bridge and update the EasyEDA extension. No write attempted.`;
  }
  if (typeof projectId !== 'string' || !projectId) {
    return 'No active EasyEDA project, so no backup can cover this write. No write attempted.';
  }
  const record = records.get(projectId);
  if (!record) return `No backup of project ${projectId} in this server session. ${hint}`;
  if (!stillOnDisk(record)) {
    records.delete(projectId);
    return `Backup file ${record.filePath} is missing or changed. ${hint}`;
  }
  return undefined;
}
