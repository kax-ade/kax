import { EvidenceError, evidenceScopeKey, type EvidenceScope } from "./schema.js";
import { EvidenceOutbox, type EvidenceComposerAttachment } from "./outbox.js";

export interface EvidenceComposerSnapshot { text: string; attachments: readonly EvidenceComposerAttachment[] }
export interface EvidenceComposerRegistration { dispose(): void; retained(): boolean; beforeSend(text: string, attachments?: readonly EvidenceComposerAttachment[]): Promise<(() => void) | void> }
export interface EvidenceComposerPort {
  scope: EvidenceScope; sessionId: string;
  current(): boolean;
  snapshot(): EvidenceComposerSnapshot;
  setText(text: string): void;
  subscribe(listener: () => void): () => void;
  blocked(value: boolean, problem?: string): void;
}
interface Registration {
  port: EvidenceComposerPort; version: number; fingerprint: string; disposed: boolean; inserting: boolean;
  operationId?: string; ready: boolean; writes: Promise<void>;
  candidate?: { operationId: string; text: string; version: number; closed?: Promise<void>; claimed?: boolean };
}
const key = (scope: EvidenceScope, sessionId: string) => JSON.stringify([evidenceScopeKey(scope), sessionId]);
const fingerprint = (snapshot: EvidenceComposerSnapshot) => JSON.stringify([snapshot.text, snapshot.attachments.map(a => ({ ...a, file: a.file && { size: a.file.size, lastModified: a.file.lastModified, name: a.file.name } }))]);

/** Host registry of exact mounted composers. No active-chat fallback and no transport access. */
export class EvidenceComposers {
  #ports = new Map<string, Registration>();
  #registrations = new Map<string, Set<Registration>>();
  #detached = new Set<Registration>();
  constructor(readonly outbox: EvidenceOutbox = new EvidenceOutbox()) {}
  register(port: EvidenceComposerPort): EvidenceComposerRegistration {
    const target = key(port.scope, port.sessionId);
    // A split pane can show a second composer for one chat. Ambiguous destinations refuse insertion.
    const registrations = this.#registrations.get(target) ?? new Set<Registration>();
    this.#registrations.set(target, registrations);
    const state: Registration = { port, version: 0, fingerprint: fingerprint(port.snapshot()), disposed: false, inserting: false, ready: false, writes: Promise.resolve() };
    registrations.add(state);
    const refresh = () => {
      this.#ports.delete(target);
      if (registrations.size === 1) this.#ports.set(target, registrations.values().next().value!);
      if (!registrations.size) this.#registrations.delete(target);
    };
    refresh();
    const unsubscribe = port.subscribe(() => {
      const snapshot = port.snapshot(), next = fingerprint(snapshot);
      if (next === state.fingerprint) return;
      state.fingerprint = next; state.version++;
      if (state.inserting) return;
      // The public assistant-ui state has no isSending flag. Its text clears before
      // attachment uploads finish, so keep that outgoing generation until onNew.
      if (!state.operationId) return;
      const operationId = state.operationId;
      if (snapshot.text === "" && (stateText.get(state) ?? "") !== "") {
        state.candidate = { operationId, text: stateText.get(state)!, version: state.version };
        state.operationId = undefined; state.ready = false;
        port.blocked(true, "This evidence draft is retained. If you cleared it yourself, inspect Pending drafts and discard its operation before sending a new draft.");
        return;
      }
      stateText.set(state, snapshot.text);
      const version = state.version;
      const attachments = structuredClone(snapshot.attachments);
      state.ready = false; port.blocked(true);
      // Edits cannot race an older persistence callback into re-enabling Send.
      state.writes = state.writes.then(() => this.outbox.update(port.scope, port.sessionId, { operationId, text: snapshot.text, version, attachments })).then(() => {
        if (state.operationId === operationId && state.version === version && !state.disposed && port.current()) { state.ready = true; port.blocked(false); }
      }).catch(error => { port.blocked(true, error instanceof Error ? error.message : "Evidence draft could not be retained"); });
    });
    return { dispose: () => {
      if (state.disposed) return;
      state.disposed = true; unsubscribe(); registrations.delete(state); refresh();
      if (state.operationId || state.candidate) this.#detached.add(state);
    },
      retained: () => !!state.operationId || !!state.candidate,
      beforeSend: (text, attachments) => this.guardSend(state, text, attachments) };
  }
  snapshot(scope: EvidenceScope, sessionId: string): { version: number; empty: boolean } | undefined {
    const state = this.#ports.get(key(scope, sessionId));
    if (!state || state.disposed || !state.port.current()) return undefined;
    const value = state.port.snapshot();
    return { version: state.version, empty: value.text === "" && value.attachments.length === 0 && !state.operationId && !state.candidate };
  }
  cleared(scope: EvidenceScope, sessionId: string): boolean {
    const target = key(scope, sessionId);
    if ((this.#registrations.get(target)?.size ?? 0) > 1) return false;
    const state = this.#ports.get(target);
    if (!state || state.disposed) return true;
    const value = state.port.snapshot();
    return state.port.current() && value.text === "" && value.attachments.length === 0;
  }
  /** Journal commit precedes the synchronous authority/CAS check plus composer mutation. */
  async insert(scope: EvidenceScope, sessionId: string, operationId: string, text: string, expectedVersion: number, sourceCurrent: () => boolean = () => true): Promise<void> {
    const state = this.#ports.get(key(scope, sessionId));
    if (!state || state.disposed || !state.port.current()) throw new EvidenceError("unavailable", "Open this exact chat before preparing its evidence draft");
    const matches = () => sourceCurrent() && this.#ports.get(key(scope, sessionId)) === state && !state.disposed && state.port.current() && state.version === expectedVersion
      && !state.operationId && !state.candidate && state.port.snapshot().text === "" && state.port.snapshot().attachments.length === 0;
    if (!matches()) throw new EvidenceError("conflict", "The destination composer changed; its draft was preserved");
    await this.outbox.insert(scope, sessionId, operationId, text, expectedVersion + 1);
    // A committed marker with a failed CAS is an inspectable unknown outcome, never an auto retry.
    if (!matches()) throw new EvidenceError("conflict", "The destination changed after persistence; inspect this retained operation before continuing");
    state.inserting = true; state.operationId = operationId; state.ready = false; state.port.blocked(true);
    try {
      state.port.setText(text);
      stateText.set(state, text);
      if (state.port.snapshot().text !== text || state.port.snapshot().attachments.length) throw new EvidenceError("conflict", "Composer did not accept the exact reviewed draft");
      state.ready = true; state.port.blocked(false);
    } finally { state.inserting = false; }
  }
  discarded(scope: EvidenceScope, sessionId: string, operationId: string): void {
    const target = key(scope, sessionId);
    const states = [...(this.#registrations.get(target) ?? []), ...this.#detached];
    for (const state of states) {
      if (key(state.port.scope, state.port.sessionId) !== target) continue;
      if (state.operationId === operationId) { state.operationId = undefined; state.ready = false; }
      if (state.candidate?.operationId === operationId) state.candidate = undefined;
      if (!state.operationId && !state.candidate) {
        this.#detached.delete(state);
        if (!state.disposed && state.port.current()) state.port.blocked(false);
      }
    }
  }

  /** Called by ordinary Send immediately before its controller callback. Never sends on its own. */
  private async guardSend(state: Registration, text: string, attachments: readonly EvidenceComposerAttachment[] = []): Promise<(() => void) | void> {
    // Custody availability gates retained evidence, while ordinary chat drafts remain usable.
    if (!state.candidate && !state.operationId) return;
    if (state.disposed || !state.port.current()) throw new EvidenceError("unavailable", "This composer destination is no longer available");
    if (!state.candidate && state.operationId) {
      state.candidate = { operationId: state.operationId, text: stateText.get(state) ?? "", version: state.version };
      state.operationId = undefined; state.ready = false;
    }
    const candidate = state.candidate;
    if (!candidate) return;
    if (candidate.text !== text) throw new EvidenceError("conflict", "An earlier evidence draft is retained; inspect or discard its operation before sending a different draft");
    if (state.disposed || !state.port.current()) throw new EvidenceError("revoked", "The evidence draft was not ready or its destination changed");
    if (candidate.claimed) throw new EvidenceError("busy", "This outgoing evidence draft is already being retained for Send");
    candidate.claimed = true;
    if (!candidate.closed) {
      // Persist the completed ordinary attachments as well as text before allowing Send.
      const version = ++state.version;
      candidate.version = version;
      candidate.closed = state.writes.then(async () => {
        await this.outbox.update(state.port.scope, state.port.sessionId, { operationId: candidate.operationId, text, attachments, version });
        await this.outbox.close(state.port.scope, state.port.sessionId, candidate.operationId, text);
      });
    }
    try { await candidate.closed; }
    catch (error) {
      candidate.claimed = false; candidate.closed = undefined;
      // assistant-ui clears before onNew. Restore only the exact empty generation it cleared;
      // typing in the meantime always wins. The durable operation keeps the full snapshot.
      if (!state.disposed && state.port.current() && state.version === candidate.version
        && state.port.snapshot().text === "" && state.port.snapshot().attachments.length === 0) {
        state.inserting = true;
        try { state.port.setText(candidate.text); state.operationId = candidate.operationId; state.ready = false; state.candidate = undefined; }
        finally { state.inserting = false; }
      }
      state.port.blocked(true, "Evidence draft could not be retained. Your text is preserved; inspect Pending drafts or edit to retry persistence.");
      throw error;
    }
    if (state.disposed || !state.port.current()) throw new EvidenceError("revoked", "The evidence destination changed before Send");
    // The caller runs this synchronously beside dispatch, after the final await.
    return () => {
      if (state.disposed || !state.port.current()) throw new EvidenceError("revoked", "The evidence destination changed before Send");
      if (state.candidate !== candidate) throw new EvidenceError("conflict", "The outgoing evidence draft changed before Send");
      state.candidate = undefined;
      if (!state.operationId) state.port.blocked(false);
    };
  }
}
const stateText = new WeakMap<Registration, string>();
export const evidenceComposers = new EvidenceComposers();
