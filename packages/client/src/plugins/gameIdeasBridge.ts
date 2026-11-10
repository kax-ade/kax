import {
  EDITOR_ID, PLUGIN_ID, MAX_IMAGE_BYTES, MAX_MESSAGES, MAX_REFERENCES, applySuggestion, assistantReply, assistantReplyReserve, assistantRequest,
  emptyIdea, handoverFiles, handoverPrompt, identifier, patchIdea, record, referenceName, text, type Idea,
} from "@cadre/game-ideas-plugin/model";
import type { GameIdeasSupport } from "./bundled/api.js";
import { pluginBridgeBinaryResult, registerMachinePluginBridgeMethod, type PluginBridgeCallContext, type PluginMachineBridgeIdentity } from "../workbench/pluginBridge.js";
import { IndexedIdeasRepository, MAX_IDEA_ERROR_CHARS, type IdeasRepository, type StoredIdea } from "./gameIdeasStore.js";

const METHODS = ["list", "create", "load", "delete", "save", "apply", "reference.add", "reference.get", "reference.remove", "assist", "handover"] as const;
type Method = typeof METHODS[number];
const binary = (value: unknown) => pluginBridgeBinaryResult(new TextEncoder().encode(JSON.stringify(value)), { encoding: "json" });

/** Held in the host origin across windows; browser teardown releases abandoned operations. */
export async function withIdeaLock<T>(key: string, operation: () => Promise<T>, busy?: () => T): Promise<T> {
  if (!navigator.locks) throw new Error("This browser cannot coordinate idea operations between windows. Reopen Game Ideas in a supported browser.");
  return navigator.locks.request(`cadre.game-ideas:${key}`, { ifAvailable: true }, async lock => {
    if (!lock) { if (busy) return busy(); throw new Error("This idea already has an operation running in another window."); }
    return operation();
  });
}

/** Application logic is separate from port dispatch so failure, cancellation and CAS can be tested. */
export class GameIdeasActions {
  private readonly active = new Set<string>();
  private readonly controllers = new Set<AbortController>();
  constructor(private readonly support: GameIdeasSupport, private readonly repository: IdeasRepository = new IndexedIdeasRepository(),
    private readonly newId: () => string = () => crypto.randomUUID(), private readonly imageInfo = inspectReferenceImage) {}
  dispose(): void { for (const controller of this.controllers) controller.abort(); this.controllers.clear(); }

  private async load(scope: string, id: string): Promise<StoredIdea> {
    const document = await this.repository.read(scope, id);
    if (!document) throw new Error("This idea no longer exists.");
    const expired = (idea: Idea) => (!!idea.pending && !this.active.has(idea.pending) && (idea.pendingUntil ?? 0) <= Date.now())
      || (idea.handover?.status === "writing" && (idea.handover.expiresAt ?? 0) <= Date.now());
    if (expired(document.idea)) return withIdeaLock(JSON.stringify([scope, id]), async () => {
      const latest = await this.repository.read(scope, id);
      if (!latest) throw new Error("This idea no longer exists.");
      if (!expired(latest.idea)) return latest;
      return this.repository.update(scope, id, latest.idea.revision, current => {
        if (current!.idea.pending) {
          delete current!.idea.pending; delete current!.idea.pendingUntil; delete current!.idea.replyReserveBytes;
          current!.idea.error = "The previous assistance request was interrupted. Your messages and brief were kept.";
        }
        if (current!.idea.handover?.status === "writing") {
          current!.idea.handover.status = "failed";
          current!.idea.error = "The previous project creation was interrupted. Its folder was retained; check the path before retrying.";
        }
        return current!;
      });
    }, () => document);
    return document;
  }
  private revision(raw: unknown): number {
    if (!Number.isSafeInteger(raw) || (raw as number) < 0) throw new Error("Reopen this idea before editing it.");
    return raw as number;
  }
  private mutable(document: StoredIdea): void {
    if (document.idea.handover?.status === "ready" || document.idea.handover?.status === "writing") throw new Error("This idea is already being handed over.");
  }

  /** Preserve edits made between reads and CAS without losing this operation's reply or cleanup. */
  private async updatePending(scope: string, id: string, token: string, mutate: (document: StoredIdea) => StoredIdea): Promise<StoredIdea> {
    for (let attempt = 0; attempt < 8; attempt++) {
      const latest = await this.repository.read(scope, id);
      if (latest?.idea.pending !== token) throw new Error("This assistance response was superseded.");
      try { return await this.repository.update(scope, id, latest.idea.revision, document => {
        if (document!.idea.pending !== token) throw new Error("This assistance response was superseded.");
        return mutate(document!);
      }); } catch (error) {
        const next = await this.repository.read(scope, id);
        if (next?.idea.pending !== token || next.idea.revision === latest.idea.revision || attempt === 7) throw error;
      }
    }
    throw new Error("This idea is changing continuously. Reopen it before retrying.");
  }

  async run(method: Method, raw: unknown, identity: PluginMachineBridgeIdentity, context: PluginBridgeCallContext): Promise<unknown> {
    if (!this.support.current(identity)) throw new Error("This machine or connection is no longer writable. Reopen Game Ideas.");
    const scope = this.support.scope(identity), input = record(raw);
    if (method === "list") return this.repository.list(scope);
    if (method === "create") {
      const id = this.newId();
      return (await this.repository.update(scope, id, undefined, () => ({ idea: emptyIdea(id), images: {} }))).idea;
    }
    const id = identifier(input.id);
    if (method === "load") return (await this.load(scope, id)).idea;
    if (method === "reference.get") {
      const document = await this.load(scope, id), referenceId = identifier(input.referenceId);
      const ref = document.idea.references.find(row => row.id === referenceId), bytes = document.images[referenceId];
      if (!ref || !bytes) throw new Error("This reference image is unavailable.");
      return pluginBridgeBinaryResult(bytes, { mime: ref.mime });
    }
    const expected = this.revision(input.expectedRevision);
    if (method === "delete") { await this.repository.remove(scope, id, expected); return undefined; }
    if (method === "save" || method === "apply" || method === "reference.remove") {
      return (await this.repository.update(scope, id, expected, current => {
        this.mutable(current!);
        if (method === "save") current!.idea = patchIdea(current!.idea, input.patch);
        else if (method === "apply") current!.idea = applySuggestion(current!.idea, identifier(input.messageId));
        else {
          const referenceId = identifier(input.referenceId);
          if (!current!.images[referenceId]) throw new Error("This reference image is unavailable.");
          current!.idea.references = current!.idea.references.filter(ref => ref.id !== referenceId); delete current!.images[referenceId];
        }
        return current!;
      })).idea;
    }
    if (method === "reference.add") {
      const bytes = context.bytes;
      if (!bytes?.length || bytes.length > MAX_IMAGE_BYTES) throw new Error("Reference images must be no larger than 4 MiB.");
      const name = text(input.name, 255, false), mime = await this.imageInfo(bytes), referenceId = this.newId();
      if (!this.support.current(identity)) throw new Error("The connection changed before the image could be saved.");
      return (await this.repository.update(scope, id, expected, current => {
        this.mutable(current!);
        if (current!.idea.references.length >= MAX_REFERENCES) throw new Error("An idea can keep up to four reference images.");
        current!.images[referenceId] = bytes;
        current!.idea.references.push({ id: referenceId, name, mime, size: bytes.length, caption: "", inUse: true });
        return current!;
      })).idea;
    }
    if (method === "assist") return withIdeaLock(JSON.stringify([scope, id]), () => this.assist(scope, id, expected, input, identity, context));
    if (method === "handover") return withIdeaLock(JSON.stringify([scope, id]), () => this.handover(scope, id, expected, identity, context));
    throw new Error("This idea action is unavailable.");
  }

  private async assist(scope: string, id: string, expected: number, input: Record<string, unknown>, identity: PluginMachineBridgeIdentity, context: PluginBridgeCallContext): Promise<Idea> {
    const mode = input.mode;
    if (mode !== "chat" && mode !== "check") throw new Error("Choose a conversation or design check.");
    const retry = mode === "chat" && input.retry === true;
    const message = mode === "chat" && !retry ? text(input.text, 4000, false) : undefined;
    const abort = new AbortController(), off = context.registerCleanup(() => abort.abort()), token = this.newId();
    const current = () => !abort.signal.aborted && this.support.current(identity) && this.support.scope(identity) === scope;
    this.controllers.add(abort);
    const offState = this.support.watch(() => { if (!current()) abort.abort(); });
    this.active.add(token);
    let started: StoredIdea | undefined;
    try {
      const settings = await this.support.readSettings(identity.machineId);
      if (!current()) throw new Error("Idea assistance was cancelled before it started.");
      if (!settings.ready || settings.ideaChat !== true || settings.settings.vendor !== "claude") throw new Error("Choose an enabled Claude assistance model in this machine’s Prompt enhancement settings. Idea assistance requires a daemon with tool-free idea support.");
      started = await this.repository.update(scope, id, expected, document => {
        this.mutable(document!);
        if (document!.idea.pending) throw new Error("This idea already has an assistance request running.");
        if (mode === "chat" && document!.idea.messages.length >= MAX_MESSAGES - (retry ? 0 : 1)) throw new Error("This idea has reached its conversation limit. Hand it over or start another idea.");
        if (retry) {
          const last = document!.idea.messages.at(-1);
          if (!document!.idea.retryMessageId || last?.id !== document!.idea.retryMessageId || last.role !== "user") throw new Error("There is no unanswered idea message to retry.");
        }
        if (message) {
          const messageId = this.newId();
          document!.idea.messages.push({ id: messageId, role: "user", text: message }); document!.idea.retryMessageId = messageId;
        }
        assistantRequest(document!.idea, mode); // Validate before a provider call or a persisted pending marker.
        if (mode === "chat") document!.idea.replyReserveBytes = assistantReplyReserve(document!.idea);
        document!.idea.pending = token; document!.idea.pendingUntil = Date.now() + 150_000; delete document!.idea.error; return document!;
      });
      const snapshot = structuredClone(started.idea), result = await this.support.complete(identity.machineId, assistantRequest(snapshot, mode), {
        signal: abort.signal, purpose: "idea", expectedSettingsVersion: settings.version,
      });
      if (!current() || result.outcome === "cancelled") throw new Error("Idea assistance was cancelled. Your original message was kept.");
      if (result.outcome !== "ok" || result.purpose !== "idea" || !result.text || result.truncated || result.vendor !== "claude") throw new Error("The assistance model did not return a complete idea reply. Your original message was kept; check the machine’s assistance settings and retry.");
      let response: ReturnType<typeof assistantReply>;
      try { response = assistantReply(result.text, snapshot, mode, result.vendor, result.model); }
      catch { throw new Error("The assistance model returned an invalid or incomplete idea response. Your original message was kept."); }
      if (!current()) throw new Error("Idea assistance was cancelled. Your original message was kept.");
      return (await this.updatePending(scope, id, token, document => {
        if (!current()) throw new Error("Idea assistance was cancelled. Your original message was kept.");
        this.mutable(document!);
        response.message.id = identifier(this.newId());
        // Checks remain available at the conversation cap; their full result is stored below.
        if (mode === "chat") { document!.idea.messages.push(response.message); delete document!.idea.retryMessageId; }
        if (response.check) document!.idea.check = response.check;
        delete document!.idea.pending; delete document!.idea.pendingUntil; delete document!.idea.replyReserveBytes; return document!;
      })).idea;
    } catch (error) {
      if (started) {
        const latest = await this.repository.read(scope, id);
        if (latest?.idea.pending === token) await this.updatePending(scope, id, token, document => {
          delete document!.idea.pending; delete document!.idea.pendingUntil; delete document!.idea.replyReserveBytes;
          document!.idea.error = (error instanceof Error ? error.message : "Idea assistance failed. Your original message was kept.").slice(0, MAX_IDEA_ERROR_CHARS);
          return document!;
        });
      }
      throw error;
    } finally { off(); offState(); this.controllers.delete(abort); this.active.delete(token); }
  }

  private async handover(scope: string, id: string, expected: number, identity: PluginMachineBridgeIdentity, context: PluginBridgeCallContext): Promise<Idea> {
    const original = await this.load(scope, id);
    if (original.idea.revision !== expected) throw new Error("This idea changed. Reopen it before creating a project.");
    if (original.idea.pending) throw new Error("Wait for the current assistance request before handover.");
    if (!this.support.draftAvailable(identity.machineId)) throw new Error("This machine already has an unsent chat. Send or discard it before preparing the game chat.");
    const abort = new AbortController(), off = context.registerCleanup(() => abort.abort());
    const deadline = Date.now() + 120_000, timeout = setTimeout(() => abort.abort(), 120_000);
    const current = () => !abort.signal.aborted && Date.now() < deadline && this.support.current(identity) && this.support.scope(identity) === scope;
    this.controllers.add(abort);
    const offState = this.support.watch(() => { if (!current()) abort.abort(); });
    let path: string | undefined, created = false, attempted = false, writing: StoredIdea | undefined;
    try {
      if (!current()) throw new Error("The idea connection or account changed before handover.");
      if (original.idea.handover?.status === "ready") {
        await this.support.openDraft(identity, original.idea.handover.path, handoverPrompt(original.idea), abort.signal); return original.idea;
      }
      if (original.idea.handover?.status === "writing") throw new Error("The previous project creation was interrupted. Its folder is retained; check it before starting another idea.");
      const gameId = this.newId(), files = handoverFiles(original.idea, gameId), parent = await this.support.chooseParent(identity, abort.signal);
      if (!parent || !current()) return original.idea;
      if (!this.support.draftAvailable(identity.machineId)) throw new Error("A new unsent chat appeared. Finish it before creating this project.");
      const slug = original.idea.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 45) || "game";
      path = `${parent.replace(/[\\/]+$/, "")}/${slug}-${gameId.slice(0, 12)}`;
      writing = await this.repository.update(scope, id, expected, document => {
        if (document!.idea.handover?.status === "failed") {
          document!.idea.handoverHistory ??= [];
          document!.idea.handoverHistory.push({ status: "failed", path: document!.idea.handover.path });
        }
        document!.idea.handover = { status: "writing", path: path!, expiresAt: deadline + 30_000 }; return document!;
      });
      if (!current()) throw new Error("Project creation was interrupted.");
      attempted = true; await this.support.createDirectory(identity.machineId, path, abort.signal); created = true;
      const write = async (name: string, bytes: Uint8Array) => {
        if (!current()) throw new Error("Project creation was interrupted.");
        await this.support.writeFile(identity.machineId, `${path}/${name}`, bytes, abort.signal);
      };
      for (const [name, value] of Object.entries(files)) await write(name, new TextEncoder().encode(value));
      const selected = original.idea.references.filter(ref => ref.inUse);
      if (selected.length) {
        if (!current()) throw new Error("Project creation was interrupted.");
        await this.support.makeDirectory(identity.machineId, `${path}/references`, abort.signal);
        for (const ref of selected) await write(`references/${referenceName(ref)}`, original.images[ref.id]!);
      }
      if (!current() || !this.support.draftAvailable(identity.machineId)) throw new Error("The prepared game chat could not be opened.");
      const finished = await this.repository.update(scope, id, writing.idea.revision, document => {
        document!.idea.handover = { status: "ready", path: path! }; delete document!.idea.error; return document!;
      });
      await this.support.openDraft(identity, path, handoverPrompt(original.idea), abort.signal);
      return finished.idea;
    } catch (error) {
      if (!writing) throw error;
      if (writing && path) {
        const latest = await this.repository.read(scope, id);
        if (latest?.idea.handover?.status === "writing") await this.repository.update(scope, id, latest.idea.revision, document => {
          document!.idea.handover = { status: "failed", path: path! };
          document!.idea.error = created ? "Project creation was interrupted. The partial folder was kept; no existing project was changed." : attempted ? "Fresh folder creation was not confirmed. A folder may exist at this path; inspect it before retrying. No files were written into an existing folder." : "Project creation stopped before any folder request was sent.";
          return document!;
        });
      }
      throw new Error(created ? "The new project folder was kept. Its path and status are saved in this idea." : attempted
        ? "The new folder could not be confirmed. Inspect its saved path before retrying; existing folders and chats were kept."
        : "The game project was not created; existing folders and chats were kept.", { cause: error });
    } finally { clearTimeout(timeout); off(); offState(); this.controllers.delete(abort); }
  }
}

/** Reject active formats, disguised formats and images whose decoded footprint exceeds the bound. */
export async function inspectReferenceImage(bytes: Uint8Array): Promise<string> {
  let mime: string;
  if (bytes[0] === 137 && new TextDecoder().decode(bytes.slice(1, 4)) === "PNG") mime = "image/png";
  else if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) mime = "image/jpeg";
  else if (new TextDecoder().decode(bytes.slice(0, 4)) === "RIFF" && new TextDecoder().decode(bytes.slice(8, 12)) === "WEBP") mime = "image/webp";
  else throw new Error("Use a valid PNG, JPEG or WebP reference image.");
  try {
    const image = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: mime }));
    const valid = image.width > 0 && image.height > 0 && image.width <= 4096 && image.height <= 4096 && image.width * image.height <= 16_000_000;
    image.close();
    if (!valid) throw new Error("size");
  } catch { throw new Error("The reference image could not be decoded, or exceeds 4096 pixels / 16 megapixels."); }
  return mime;
}

export function registerGameIdeasBridge(support: GameIdeasSupport, repository?: IdeasRepository): () => void {
  const actions = new GameIdeasActions(support, repository);
  const disposers = METHODS.map(method => registerMachinePluginBridgeMethod(PLUGIN_ID, EDITOR_ID, `ideas.${method}`, {
    requiresWrite: true,
    ...(method === "reference.add" ? { inputBytesLimit: MAX_IMAGE_BYTES } : {}),
    ...(method === "assist" || method === "handover" ? { effect: "confirm" as const } : {}),
    handler: async (raw, identity, context) => {
      try {
        const scope = support.scope(identity);
        const result = await actions.run(method, raw, identity, context);
        if (!support.current(identity) || support.scope(identity) !== scope) throw new Error("The idea connection or account changed. Reopen Game Ideas.");
        return method === "reference.get" ? result : binary({ ok: true, value: result });
      } catch (error) { return binary({ ok: false, error: error instanceof Error ? error.message : "The idea action failed." }); }
    },
  }));
  return () => { actions.dispose(); for (const dispose of disposers) dispose(); };
}
