// Both desktop hosts use this same bounded download, verified catalogue upload,
// and durable binding intent. Only the host provides a transport and a lifetime.
interface Identity {
  machineId: string;
  sessionId?: string;
  pluginId: string;
  contributionId: string;
}
interface Context { registerCleanup(cleanup: () => void): () => void }
interface Action<T> {
  requiresWrite: true;
  effect: 'confirm';
  handler(params: unknown, identity: T, context: Context): Promise<unknown>;
}

function value<T>(answer: unknown): T {
  const reply = answer as { ok?: boolean; value?: T; error?: { message?: string } };
  if (!reply?.ok) throw new Error(reply?.error?.message ?? 'Blender operation failed.');
  return reply.value as T;
}

export function blenderCustody<T extends Identity>(
  runtimeFor: () => { call(identity: T, method: string, params: unknown): Promise<unknown> },
  designEnabled: (machineId: string) => boolean,
  clone: (input: unknown) => unknown,
) {
  const importMethod: Action<T> = {
    requiresWrite: true, effect: 'confirm',
    async handler(params, identity, context) {
      if (!designEnabled(identity.machineId)) throw new Error('Enable Game Design to import the reviewed result.');
      const input = params as { id?: unknown; expectedGameId?: unknown; reviewedDigest?: unknown };
      if (!input || typeof input.id !== 'string' || !/^[a-f0-9-]{36}$/.test(input.id)
        || typeof input.expectedGameId !== 'string' || input.expectedGameId.length > 160) throw new Error('Invalid Blender import.');
      let cancelled = false;
      const off = context.registerCleanup(() => { cancelled = true; });
      const current = () => { if (cancelled) throw new Error('The original Blender tab changed.'); };
      const runtime = runtimeFor();
      const design = { ...identity, pluginId: 'kax.game-design', contributionId: 'kax.game-design.assets' };
      let upload: string | undefined;
      let attemptId: string | undefined;
      try {
        // Download once into bounded host memory, verify the exact bytes, then use the existing
        // Game Design import custody. The frame supplies neither paths nor file bytes.
        let offset = 0, size = 0, hash = '', bytes: Uint8Array | undefined;
        do {
          current();
          const page = value<{ offset: number; size: number; sha256: string; base64: string; next: number | null }>(await runtime.call(identity, 'blender.page', { id: input.id, offset }));
          current();
          if (!Number.isSafeInteger(page.size) || page.size < 1 || page.size > 4 * 1024 * 1024 || page.offset !== offset
            || !/^[a-f0-9]{64}$/.test(page.sha256) || typeof page.base64 !== 'string' || page.base64.length > 32768) throw new Error('Invalid Blender result page.');
          if (!bytes) { size = page.size; hash = page.sha256; bytes = new Uint8Array(size); }
          if (page.size !== size || page.sha256 !== hash) throw new Error('The Blender result changed.');
          const part = Uint8Array.from(atob(page.base64), c => c.charCodeAt(0));
          if (part.length !== Math.min(24576, size - offset)) throw new Error('Invalid Blender result chunk size.');
          bytes.set(part, offset); offset += part.length;
          if (page.next !== (offset < size ? offset : null)) throw new Error('Invalid Blender result continuation.');
        } while (offset < size);
        const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes!.slice().buffer))].map(n => n.toString(16).padStart(2, '0')).join('');
        current();
        if (digest !== hash || (input.reviewedDigest !== undefined && digest !== input.reviewedDigest)) throw new Error('Blender result integrity check failed.');
        const attempt = value<{ attemptId: string }>(await runtime.call(identity, 'blender.importing', { id: input.id, expectedGameId: input.expectedGameId }));
        attemptId = attempt.attemptId;
        current();
        upload = value<{ id: string }>(await runtime.call(design, 'catalogue.import.begin', { expectedGameId: input.expectedGameId, name: 'blender-model.glb', size })).id;
        for (let start = 0; start < size; start += 24576) {
          current();
          const base64 = btoa(String.fromCharCode(...bytes!.subarray(start, Math.min(start + 24576, size))));
          value(await runtime.call(design, 'catalogue.import.chunk', { expectedGameId: input.expectedGameId, id: upload, offset: start, base64 }));
        }
        current();
        const result = value<{ path: string; version: string }>(await runtime.call(design, 'catalogue.import.finish', { expectedGameId: input.expectedGameId, id: upload }));
        // Finish may already have committed when the originating tab closes. Preserve that
        // receipt; a late cancellation must not report a committed asset as a failed import.
        upload = undefined;
        // Native code verifies the committed asset before recording its durable import receipt.
        // A lost acknowledgement leaves a ready/uncertain result, never an automatic retry.
        try { if (!cancelled) { value(await runtime.call(identity, 'blender.imported', { id: input.id, path: result.path, version: result.version, attemptId: attempt.attemptId, expectedGameId: input.expectedGameId })); attemptId = undefined; } }
        catch { /* A committed receipt still returns; retained history explains import uncertainty. */ }
        return { ok: true, value: attemptId ? { ...result, unconfirmed: true } : result };
      } finally {
        try {
          if (upload && !cancelled) { try { await runtime.call(design, 'catalogue.import.discard', { expectedGameId: input.expectedGameId, id: upload }); } catch { /* Keep checked import recovery evidence. */ } }
          if (attemptId && !cancelled) { try { await runtime.call(identity, 'blender.importEnded', { id: input.id, attemptId }); } catch { /* Remain conservatively in progress until daemon restart if acknowledgement is unavailable. */ } }
        } finally { off(); }
      }
    },
  };
  const putBack = {
    requiresWrite: true, effect: 'confirm',
    async handler(params, identity, context) {
      const input = clone(params) as { id?: unknown; expectedGameId?: unknown; expectedThingsVersion?: unknown; review?: unknown };
      if (!input || typeof input.id !== 'string' || typeof input.expectedGameId !== 'string'
        || !(input.expectedThingsVersion === null || (typeof input.expectedThingsVersion === 'string' && /^[a-f0-9]{64}$/.test(input.expectedThingsVersion)))) throw new Error('Inspect the current game thing before putting back Blender edits.');
      let cancelled = false;
      let bindingIntent: {id:string;settlementToken:string} | undefined;
      const off = context.registerCleanup(() => { cancelled = true; });
      try {
        const runtime = runtimeFor();
        const history = value<{ receipts: { id: string; status: string; gameId: string; sha256: string; options: { operation: string }; report: { editor?: { thing: string; sourcePath: string; sourceVersion: string; savedVersion: string; gameId: string; chatId?: string | null }; saveEventId?: string; exportChatId?: string | null } }[] }>(await runtime.call(identity, 'blender.history', {}));
        if (cancelled) throw new Error('The original Blender tab changed.');
        const receipt = history.receipts.find(row => row.id === input.id && row.gameId === input.expectedGameId && row.status === 'ready' && row.options.operation === 'editor-export');
        const editor = receipt?.report.editor;
        if (receipt && ((receipt.report.exportChatId ?? null) !== (identity.sessionId ?? null)
          || (editor?.chatId != null && editor.chatId !== identity.sessionId))) throw new Error('This save export belongs to its original chat.');
        if (!editor || editor.gameId !== input.expectedGameId || typeof editor.thing !== 'string' || typeof editor.sourcePath !== 'string' || !/^[a-f0-9]{64}$/.test(editor.sourceVersion)) throw new Error('Choose a reviewed saved-editor export for this game.');
        const review = { thing: editor.thing, sourcePath: editor.sourcePath, sourceVersion: editor.sourceVersion, savedVersion: editor.savedVersion, resultSha256: receipt!.sha256 };
        if (JSON.stringify(input.review) !== JSON.stringify(review)) throw new Error('The confirmed saved revision or result changed. Review the saved export again.');
        bindingIntent = value<{ id: string; settlementToken: string }>(await runtime.call(identity, 'blender.bindIntent', { id: input.id, expectedGameId: input.expectedGameId, expectedThingsVersion: input.expectedThingsVersion, review }));
        if (cancelled) throw new Error('The original Blender tab changed.');
        if (!/^[a-f0-9]{64}$/.test(review.resultSha256)) throw new Error('Invalid reviewed result digest.');
        const imported = value<{ path: string; version: string; unconfirmed?: boolean }>(await importMethod.handler({ id: input.id, expectedGameId: input.expectedGameId, reviewedDigest: review.resultSha256 }, identity, context));
        // Import may have committed even after navigation or before a catalogue conflict.
        // Preserve the immutable asset receipt and never retry its binding automatically.
        if (cancelled) return { ok: true, value: { ...imported, bound: false, bindError: 'The original tab changed after import. The imported asset was kept.' } };
        if (imported.unconfirmed) return { ok: true, value: { ...imported, bound: false, bindError: 'Import verification was not acknowledged. Inspect retained history.' } };
        try {
          const bound = value<{ id: string; path: string; version: string }>(await runtime.call({ ...identity, pluginId: 'kax.game-design', contributionId: 'kax.game-design.assets' }, 'model.replace', {
            expectedGameId: editor.gameId, path: editor.sourcePath, expectedVersion: editor.sourceVersion,
            thing: editor.thing, expectedThingsVersion: input.expectedThingsVersion, source: imported.path, expectedSourceVersion: imported.version, blenderResultId: input.id, blenderIntentId: bindingIntent.id,
          }));
          return { ok: true, value: { ...bound, bound: true } };
        } catch (error) { return { ok: true, value: { ...imported, bound: false, bindError: error instanceof Error ? error.message : 'Game binding failed; imported asset kept.' } }; }
      } finally {
        if (bindingIntent) { try { value(await runtimeFor().call(identity, 'blender.bindingEnded', { id: input.id, intentId: bindingIntent.id, settlementToken: bindingIntent.settlementToken })); } catch { /* Keep durable active/uncertain evidence until restart if acknowledgement was lost. */ } }
        off();
      }
    },
  } satisfies Action<T>;
  return { importMethod, putBack };
}
