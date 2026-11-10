import { parseJudgment, verifyJudgment, verifyProofFrame, type Judgment } from "@cadre/game-build-plugin/proof-model";
import { pluginBridgeBinaryResult, registerMachinePluginBridgeMethod, type PluginMachineBridgeIdentity } from "../workbench/pluginBridge.js";
import { nativeBuildValue } from "./gameBuildNativeObservations.js";
import { pluginHostRuntime, requirePluginHostRuntime, type PluginHostRuntime } from "./hostRuntime.js";
import { confirmPluginAction, VISION_CONFIRM_EFFECT } from "./pluginConfirm.js";
import { gamePreviewFrame, gamePreviewNative, GAME_PREVIEW_ID, GAME_PREVIEW_EDITOR, type GamePreviewFrame } from "./gamePreviewNative.js";
import type { GodotNativeApi } from "./godotPlayNative.js";

type Handoff = { runId: string; receiptId: string; artifactId: string; gitCommit: string; sourceSha256: string; workspacePath: string; sessionId: string | null };
type AuthorityWatch = { valid(): boolean; dispose(): void; onInvalid?: () => void };
type Pending = { guard: AuthorityWatch; targetGuard: AuthorityWatch; handoff: Handoff; identity: PluginMachineBridgeIdentity; runtime: PluginHostRuntime; authority: string; expires: number };
type Playing = Pending & { frame: GamePreviewFrame; nativeRunId: string };
const object = (raw: unknown): Record<string, unknown> => { if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid native proof record."); return raw as Record<string, unknown>; };
const uuid = (raw: unknown): raw is string => typeof raw === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(raw) && !/^0{8}-0{4}-0{4}-0{4}-0{12}$/.test(raw);
const hash = (raw: unknown): raw is string => typeof raw === "string" && /^[a-f0-9]{64}$/.test(raw);
const key = (identity: PluginMachineBridgeIdentity) => JSON.stringify([identity.contextId ?? "local", identity.machineId, identity.workspacePath, identity.sessionId]);
const changed = () => new Error("The native proof context changed. Refresh and review again.");
function handoffFor(raw: unknown, runId: unknown): Handoff {
  const value = object(raw);
  if (value.runId !== runId || ![value.runId, value.receiptId, value.artifactId].every(uuid)
    || !hash(value.sourceSha256) || typeof value.gitCommit !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value.gitCommit)
    || typeof value.workspacePath !== "string" || !value.workspacePath.startsWith("/") || value.workspacePath.length > 8192
    || !(value.sessionId === null || uuid(value.sessionId))) throw new Error("Invalid exact captured build handoff.");
  return value as unknown as Handoff;
}
function binary(answer: unknown) {
  const bytes = new TextEncoder().encode(JSON.stringify(answer));
  if (bytes.byteLength > 5 * 1024 * 1024) throw new Error("Native proof exceeds its transfer bound.");
  return pluginBridgeBinaryResult(bytes, { encoding: "json" });
}

/** Fixed owner-only native readers, one exact paid turn, and opaque receipt-to-player handoff. */
export function registerGameBuildProofBridge(options: { confirm?: typeof confirmPluginAction; native?: GodotNativeApi } = {}): () => void {
  const confirm = options.confirm ?? confirmPluginAction, native = options.native ?? gamePreviewNative;
  const pending = new Map<string, Pending>(), playing = new Map<string, Playing>();
  const adoptions = new Set<() => void>();
  let disposed = false;
  const current = (identity: PluginMachineBridgeIdentity, runtime: PluginHostRuntime) => !disposed && pluginHostRuntime() === runtime
    && (identity.contextId ?? "local") === "local" && (!runtime.currentContextId || runtime.currentContextId() === "local")
    && runtime.canWrite(identity.machineId, identity.sessionId, identity.workspacePath, identity.contextId)
    && runtime.isPluginInstalled?.("cadre.game-build") !== false
    && runtime.buildProofScope?.(identity) !== undefined;
  const watches = new Set<AuthorityWatch>();
  const watch = (runtime: PluginHostRuntime, authorized: () => boolean, registerCleanup: (cleanup: () => void) => () => void): AuthorityWatch => {
    let revoked = false, closed = false;
    const invalidate = () => { if (!revoked) { revoked = true; guard.onInvalid?.(); } };
    const check = () => { if (!authorized()) invalidate(); };
    let clean = () => {}, unwatch: (() => void) | undefined;
    const timer = setInterval(check, 250);
    const guard: AuthorityWatch = {
      valid: () => { check(); return !revoked; },
      dispose: () => { if (closed) return; closed = true; revoked = true; clearInterval(timer); unwatch?.(); clean(); watches.delete(guard); },
    };
    clean = registerCleanup(invalidate);
    unwatch = runtime.onAnchorStateChanged?.(check);
    watches.add(guard);
    return guard;
  };
  const selection = (identity: PluginMachineBridgeIdentity, runId: unknown) => {
    for (const [scope, receipt] of playing) {
      const frame = receipt.frame;
      if (!receipt.guard.valid() || !receipt.targetGuard.valid() || frame.disposed || frame.revoked || !frame.nativeActive || frame.runId !== receipt.nativeRunId || frame.failure) { playing.delete(scope); receipt.guard.dispose(); receipt.targetGuard.dispose(); continue; }
      if (!frame.nativeAttached) continue;
      if (key(receipt.identity) === key(identity) && receipt.handoff.runId === runId) return { ...receipt.handoff, nativeRunId: receipt.nativeRunId, state: "playing" };
    }
    return null;
  };
  const off = ["proof.read", "proof.frame", "proof.play", "proof.selection", "judge.quote", "judge.start", "judge.cancel"].map(method => registerMachinePluginBridgeMethod("cadre.game-build", "cadre.game-build.execution-editor", method, {
    requiresWrite: method !== "proof.read" && method !== "proof.frame" && method !== "proof.selection",
    // judge.start draws its own nonreusable host gesture after reading the frozen native quote.
    // A generic pre-handler confirmation cannot describe the authoritative images and prompt.
    effect: method === "judge.cancel" ? "confirm" : "read",
    handler: async (raw, identity, context) => {
      const params = object(raw), runtime = requirePluginHostRuntime();
      const authority = runtime.buildProofScope?.(identity);
      const authorized = () => authority !== undefined && current(identity,runtime) && runtime.buildProofScope?.(identity) === authority;
      if (!uuid(params.id) || !authorized()) throw changed();
      if (method === "proof.selection") return binary({ ok: true, value: selection(identity, params.id) });
      let retained = false, targetGuard: AuthorityWatch | undefined;
      const guard = watch(runtime, authorized, context.registerCleanup);
      try {
        if (method === "judge.start") {
          if (!uuid(params.judgeId) || !hash(params.promptSha256) || !Number.isSafeInteger(params.revision)) throw changed();
          const abort = new AbortController();
          guard.onInvalid = () => abort.abort();
            const run = object(nativeBuildValue(await runtime.call(identity, "run.read", {id: params.id})));
            const judgment: Judgment | undefined = Array.isArray(run.judgments) ? run.judgments.map(parseJudgment).find(j => j.id === params.judgeId) : undefined;
            if (!guard.valid() || run.id !== params.id || run.revision !== params.revision || !judgment || judgment.state !== "quoted" || judgment.promptSha256 !== params.promptSha256) throw changed();
            await verifyJudgment(judgment);
            if (!guard.valid()) throw changed();
            const images = await Promise.all([judgment.target, judgment.build].map(async fact => {
              const value = nativeBuildValue(await runtime.call(identity, "proof.frame", {id: params.id, receiptId: fact.receiptId, frameId: fact.frameId}));
              const image = await verifyProofFrame(value, fact.receiptId, fact.frameId);
              if (image.sha256 !== fact.pngSha256) throw changed();
              return image;
            }));
            if (!guard.valid()) throw changed();
            const text = `Provider: ${judgment.provider}\nRequested model: ${judgment.requestedModel}\nProvider configuration: ${judgment.providerVersion}\nPrompt SHA-256: ${judgment.promptSha256}\nTarget PNG SHA-256: ${judgment.target.pngSha256}\nBuild PNG SHA-256: ${judgment.build.pngSha256}\n\nComplete frozen prompt:\n${judgment.prompt}`;
            if (text.length > 65536) throw new Error("Frozen vision request exceeds the review bound.");
            const accepted = await confirm({ ...identity, nonce: crypto.randomUUID(), method, params: {text}, effect: "gesture" },
              {pluginName: "Game Build", effectLabel: VISION_CONFIRM_EFFECT, vision: {text, images: images.map((image, i) => ({label: i === 0 ? "Exact target image" : "Exact build image", png: image.png}))}}, abort.signal);
            if (!guard.valid()) throw changed();
            if (!accepted) throw new Error("this call needs a confirmation in CADRE's own interface");
            const answer = await runtime.call(identity, method, {id: params.id, revision: params.revision, judgeId: judgment.id, promptSha256: judgment.promptSha256, confirmation: "I accept this exact paid vision appraisal"});
            if (!guard.valid()) throw changed();
            return binary(answer);
        }
        const answer = await runtime.call(identity, method, params), value = nativeBuildValue(answer);
        if (!guard.valid()) throw changed();
        if (method === "proof.frame") {
          if (!uuid(params.receiptId) || !uuid(params.frameId)) throw changed();
          await verifyProofFrame(value, params.receiptId, params.frameId);
          if (!guard.valid()) throw changed();
        }
        if (method === "proof.play") {
          if (!native.supported() || !runtime.openBuildProofPlayer) throw new Error("Exact builds require the local Mac player.");
          const handoff = handoffFor(value, params.id), target = {...identity, pluginId: GAME_PREVIEW_ID, contributionId: GAME_PREVIEW_EDITOR, workspacePath: handoff.workspacePath, sessionId: handoff.sessionId ?? undefined};
          const targetAuthority = runtime.buildProofScope?.(target, identity.workspacePath);
          targetGuard = watch(runtime, () => guard.valid() && targetAuthority !== undefined
            && runtime.buildProofScope?.(target, identity.workspacePath) === targetAuthority
            && runtime.canWrite(target.machineId, target.sessionId, target.workspacePath, target.contextId), context.registerCleanup);
          if (!targetGuard.valid()) throw changed();
          const item: Pending = {guard, targetGuard, handoff, identity: {...identity}, runtime, authority: authority!, expires: Date.now() + 60_000}, scope = key(target);
          pending.get(scope)?.guard.dispose();
          pending.get(scope)?.targetGuard.dispose();
          pending.set(scope, item);
          guard.onInvalid = targetGuard.onInvalid = () => { if (pending.get(scope) === item) pending.delete(scope); for (const [key, active] of playing) if (active.guard === guard) { playing.delete(key); if (active.frame.runId === active.nativeRunId) active.frame.stopAndDetach(); } guard.dispose(); item.targetGuard.dispose(); };
          const expiry = setTimeout(() => { if (pending.get(scope) === item) { pending.delete(scope); guard.dispose(); item.targetGuard.dispose(); } }, 60_000);
          const originalDispose = guard.dispose;
          guard.dispose = () => { clearTimeout(expiry); originalDispose(); };
          try { await runtime.openBuildProofPlayer(identity, {workspacePath: handoff.workspacePath, sessionId: handoff.sessionId, nonce: crypto.randomUUID()}); }
          catch (error) { if (pending.get(scope) === item) pending.delete(scope); throw error; }
          if (!guard.valid()) throw changed();
          retained = true;
          return binary({ok: true, value: {...handoff, state: "requested"}});
        }
        return binary(answer);
      } finally { if (!retained) { guard.dispose(); targetGuard?.dispose(); } }
    },
  }));
  off.push(registerMachinePluginBridgeMethod(GAME_PREVIEW_ID, GAME_PREVIEW_EDITOR, "host.receipt.play", {
    requiresWrite: true,
    handler: async (raw, identity, context) => {
      if (Object.keys(object(raw)).length) throw new Error("A captured build is selected by the fixed host.");
      const scope = key(identity), item = pending.get(scope);
      if (!item) return {ok: true, value: null};
      pending.delete(scope);
      const runtime = item.runtime, frame = gamePreviewFrame(identity), eligible = frame?.startEligibility();
      const valid = () => item.guard.valid() && item.targetGuard.valid() && !!frame && native.supported()
        && gamePreviewFrame(identity) === frame && !!eligible?.();
      let returnedRunId: string | undefined, ownedRunId: string | undefined;
      const reservation = frame?.reserveStart();
      const revoke = () => {
        if (playing.get(key(item.identity))?.guard === item.guard) playing.delete(key(item.identity));
        if (ownedRunId && frame?.runId === ownedRunId) frame.stopAndDetach();
        reservation?.release(); item.guard.dispose(); item.targetGuard.dispose();
      };
      item.targetGuard.onInvalid = revoke;
      item.guard.onInvalid = revoke;
      adoptions.add(revoke);
      let adopted = false;
      try {
        if (!valid() || item.expires <= Date.now() || !reservation?.valid()) throw changed();
        context.registerCleanup(revoke);
        if (!valid() || !reservation.valid()) throw changed();
        const answer = await runtime.call(identity, "run.receipt", {receiptId: item.handoff.receiptId});
        const value = object(nativeBuildValue(answer)), run = object(value.run);
        if (uuid(run.id)) returnedRunId = run.id;
        const capture = object(run.capture);
        if (!valid() || !reservation.valid() || frame!.nativeActive || frame!.nativeAttached || !returnedRunId || run.receiptId !== item.handoff.receiptId || capture.revision !== item.handoff.sourceSha256 || run.state !== "running") throw changed();
        const previous = playing.get(key(item.identity));
        if (previous && previous.frame.runId === previous.nativeRunId) previous.frame.stopAndDetach();
        previous?.guard.dispose();
        previous?.targetGuard.dispose();
        ownedRunId = returnedRunId;
        frame!.bindCaptured(run as unknown as import("@cadre/game-preview-plugin/contract").Run, native, valid, runId => runtime.call(identity, "run.stop", {runId}));
        if (!valid() || frame!.failure) throw changed();
        playing.set(key(item.identity), {...item, frame: frame!, nativeRunId: ownedRunId});
        adopted = true;
        return {ok: true, value: {...value, native: frame!.nativeAttached ? "attached" : "attaching"}};
      } catch (error) {
        if (returnedRunId) await runtime.call(identity, "run.stop", {runId: returnedRunId}).catch(() => undefined);
        if (ownedRunId && frame?.runId === ownedRunId) frame.stopAndDetach();
        throw error;
      } finally { adoptions.delete(revoke); reservation?.release(); if (!adopted) { item.guard.dispose(); item.targetGuard.dispose(); } }
    },
  }));
  return () => { disposed = true; for (const cancel of adoptions) cancel(); adoptions.clear(); for (const active of playing.values()) if (active.frame.runId === active.nativeRunId) active.frame.stopAndDetach(); for (const guard of watches) guard.dispose(); pending.clear(); playing.clear(); off.forEach(dispose => dispose()); };
}
