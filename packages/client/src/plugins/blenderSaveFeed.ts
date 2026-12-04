import { z } from '../zod.js';
import type { PluginIdentity } from './pluginClient.js';
import type { PluginHostRuntime } from './hostRuntime.js';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const uuid = z.string().uuid();
const count = z.number().int().nonnegative();
const Editor = z.object({
  id: uuid, gameId: z.string().min(1).max(160), thing: z.string().min(1).max(160),
  sourcePath: z.string().min(1).max(4096), sourceVersion: digest, savedVersion: digest,
  revision: count, chatId: z.string().min(1).max(256).nullable(),
});
const Save = z.object({
  id: uuid, revision: count.min(1), version: digest, at: count,
  status: z.enum(['waiting', 'superseded', 'dismissed', 'reviewing', 'reviewed', 'completed']),
  resultId: uuid.optional(), reviewedVersion: digest.optional(), closedResultStatus: z.string().max(64).optional(),
  snapshotSize: count.max(64 * 1024 * 1024).optional(), snapshotSha256: digest.optional(),
});
const Row = z.object({ editor: Editor, save: Save, available: z.boolean(), snapshotAvailable: z.boolean().optional() });
const Page = z.object({ generation: digest, offset: count, rows: z.array(Row).max(8), next: count.nullable(), total: count.max(4096), older: count });
export type BlenderSaveRow = z.infer<typeof Row>;
export interface BlenderSaveFeed { rows: BlenderSaveRow[]; older: number }

const UNSUPPORTED_CODES = new Set(['LOCAL_MAC_REQUIRED', 'OWNER_REQUIRED']);
const UNSUPPORTED_MESSAGES = new Set([
  'Fixed Blender tools currently require a local Mac connection',
  'Fixed Blender tools currently require macOS.',
  'Blender tools require the local workspace owner',
]);

export class BlenderEvidenceError extends Error {
  readonly code?: string;
  readonly unsupported: boolean;
  constructor(message: string, code?: string) {
    super(message);
    this.name = 'BlenderEvidenceError';
    this.code = code;
    this.unsupported = (code !== undefined && UNSUPPORTED_CODES.has(code))
      || UNSUPPORTED_MESSAGES.has(message);
  }
}

export function isBlenderEvidenceUnsupported(error: unknown): boolean {
  if (error instanceof BlenderEvidenceError) return error.unsupported;
  return error instanceof Error && UNSUPPORTED_MESSAGES.has(error.message);
}

export function blenderValue<T>(reply: unknown): T {
  const answer = reply as { ok?: boolean; value?: T; error?: { code?: string; message?: string } };
  if (answer?.ok !== true) {
    throw new BlenderEvidenceError(
      answer?.error?.message ?? 'Blender evidence is unavailable.',
      typeof answer?.error?.code === 'string' ? answer.error.code : undefined,
    );
  }
  return answer.value as T;
}
/** Never combine pages from different generations or let a response choose another chat. */
export async function readBlenderSaveFeed(runtime: Pick<PluginHostRuntime, 'call'>, identity: PluginIdentity, signal: AbortSignal): Promise<BlenderSaveFeed> {
  for (let attempt = 0; attempt < 3; attempt++) {
    let generation: string | undefined, total: number | undefined, older = 0, offset = 0;
    const rows: BlenderSaveRow[] = [], ids = new Set<string>();
    try {
      for (let pages = 0; pages < 513; pages++) {
        if (signal.aborted) throw new Error('The original Blender chat changed.');
        const page = Page.parse(blenderValue(await runtime.call(identity, 'blender.editor.saves', { offset, ...(generation ? { generation } : {}) })));
        if (signal.aborted) throw new Error('The original Blender chat changed.');
        if (page.offset !== offset || (generation && (page.generation !== generation || page.total !== total || page.older !== older))) throw new Error('Blender evidence changed while paging.');
        generation = page.generation; total = page.total; older = page.older;
        for (const row of page.rows) {
          if (row.editor.chatId !== (identity.sessionId ?? null) || ids.has(row.save.id)) throw new Error('Blender evidence does not belong to this exact chat.');
          ids.add(row.save.id); rows.push(row);
        }
        if (rows.length > total || page.next !== (rows.length < total ? rows.length : null) || (page.next !== null && page.next <= offset)) throw new Error('Invalid Blender evidence continuation.');
        if (page.next === null) return { rows, older };
        offset = page.next;
      }
      throw new Error('Blender evidence exceeds its page limit.');
    } catch (error) {
      if (signal.aborted || isBlenderEvidenceUnsupported(error) || attempt === 2) throw error;
      // A status change, append or eviction invalidates the whole snapshot, including earlier pages.
    }
  }
  throw new Error('Blender evidence keeps changing; refresh after the save settles.');
}
