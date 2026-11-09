import type { BuildStatus, Capture, Run } from "@cadre/game-preview-plugin/contract";
import { registerMachinePluginBridgeMethod, type PluginMachineBridgeIdentity } from "../workbench/pluginBridge.js";
import { pluginHostRuntime, requirePluginHostRuntime, type PluginHostRuntime } from "./hostRuntime.js";
import { GAME_PREVIEW_ID, GAME_PREVIEW_EDITOR, gamePreviewFrame, gamePreviewNative, type GamePreviewFrame } from "./gamePreviewNative.js";
import type { GodotNativeApi, GodotNativeIdentity } from "./godotPlayNative.js";
import { confirmPluginAction, BUILD_CONFIRM_EFFECT, BUILD_QUOTE_LIMIT, BUILD_WARNING } from "./pluginConfirm.js";

export type GamePreviewBuildOptions = {
  isLocal(identity: PluginMachineBridgeIdentity): boolean;
  native?: GodotNativeApi;
  start?(identity: GodotNativeIdentity, current: () => boolean): Promise<unknown>;
  confirm?: typeof confirmPluginAction;
};
type Quote = { exactSource?: string; token: string; project: string; expiresInSeconds: number; plan: {
  command: string; script: string; executable: string; directory: string; entry: string; fingerprint: string;
}};
type Owner = {
  frame: GamePreviewFrame; identity: PluginMachineBridgeIdentity; runtime: PluginHostRuntime;
  current(): boolean; scopeCurrent(): boolean; abort: AbortController; cleanups: (() => void)[];
  token?: string; quote?: Quote; build?: BuildStatus; closed: boolean; phase: "prepare" | "review" | "start" | "active" | "finish";
  polling: boolean; previousRun: string | null;
};
const record = (raw: unknown): raw is Record<string, unknown> => !!raw && typeof raw === "object" && !Array.isArray(raw);
const exact = (raw: unknown, keys: string[]): raw is Record<string, unknown> => record(raw) && Object.keys(raw).length === keys.length && keys.every(key => Object.hasOwn(raw, key));
const text = (raw: unknown, limit = 4096): raw is string => typeof raw === "string" && raw.length > 0 && raw.length <= limit && !raw.includes("\0");
const uuid = (raw: unknown): raw is string => typeof raw === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw);
const hash = (raw: unknown): raw is string => typeof raw === "string" && /^[0-9a-f]{64}$/.test(raw);
const changed = () => new Error("The build's tab, player, connection or permissions changed. Request a new build.");
function unwrap(raw: unknown): Record<string, unknown> {
  if (record(raw) && raw.ok === false && record(raw.error) && typeof raw.error.message === "string") throw new Error(raw.error.message.slice(0, 2000));
  if (!record(raw) || raw.ok !== true || !record(raw.value)) throw new Error("Invalid build response");
  return raw.value;
}
function quoteFor(raw: unknown, source: Record<string, unknown>): Quote {
  if (!(exact(raw, ["token", "project", "plan", "expiresInSeconds"]) || exact(raw,["token","project","plan","expiresInSeconds","exactSource"])) || !uuid(raw.token) || !text(raw.project)
    || raw.expiresInSeconds !== 60 || !exact(raw.plan, ["command", "script", "executable", "directory", "entry", "fingerprint"])) throw new Error("Invalid build quote");
  if (source.exactSource === true ? typeof raw.exactSource !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(raw.exactSource) : raw.exactSource !== undefined) throw new Error("Exact-source quote does not match this build request");
  const plan = raw.plan;
  if (!["npm run build", "pnpm run build", "yarn build", "bun run build"].includes(plan.command as string)
    || !text(plan.script) || !text(plan.executable) || !plan.executable.startsWith("/") || !hash(plan.fingerprint)
    || plan.directory !== source.directory || plan.entry !== source.entry) throw new Error("Invalid build quote");
  return raw as unknown as Quote;
}
export function buildQuoteText(quote: Quote): string {
  const lines = [BUILD_WARNING,
    `Project: ${JSON.stringify(quote.project)}`, `Command: ${JSON.stringify(quote.plan.command)}`,
    `Executable: ${JSON.stringify(quote.plan.executable)}`, `Build script (untrusted project text): ${JSON.stringify(quote.plan.script)}`,
    `Output folder: ${JSON.stringify(quote.plan.directory)}`, `HTML entry: ${JSON.stringify(quote.plan.entry)}`,
    `Request fingerprint: ${quote.plan.fingerprint}`, "Approval applies once to this exact request and expires after 60 seconds."];
  if (quote.exactSource) lines.push(`Exact source commit: ${quote.exactSource}`,"Build runs in a private detached checkout of this commit. Cadre does not copy/link node_modules or install dependencies. Use a self-contained build or already installed global tools. Tracked source changes during the build invalidate its provenance.");
  const answer = lines.join("\n");
  if (answer.length > BUILD_QUOTE_LIMIT) throw new Error("This build quote is too long to review safely.");
  return answer;
}
function captureFor(raw: unknown, quote: Quote): Capture {
  if (!exact(raw, ["revision", "directory", "entry", "files", "bytes"]) || !hash(raw.revision)
    || raw.directory !== quote.plan.directory || raw.entry !== quote.plan.entry
    || !Number.isSafeInteger(raw.files) || (raw.files as number) < 1 || (raw.files as number) > 4096
    || !Number.isSafeInteger(raw.bytes) || (raw.bytes as number) < 0 || (raw.bytes as number) > 256 * 1024 * 1024) throw new Error("Invalid build capture");
  return raw as unknown as Capture;
}
function buildFor(raw: unknown, owner: Owner): BuildStatus {
  if (!exact(raw, ["id", "state", "output", "error", "exitCode", "capture"]) || raw.id !== owner.token
    || !["starting", "running", "capturing", "ready", "publishing", "published", "failed", "cancelled", "uncertain"].includes(raw.state as string)
    || !exact(raw.output, ["text", "truncated"]) || typeof raw.output.text !== "string" || raw.output.text.length > 65_536 || typeof raw.output.truncated !== "boolean"
    || !(raw.error === null || typeof raw.error === "string" && raw.error.length <= 8192)
    || !(raw.exitCode === null || Number.isSafeInteger(raw.exitCode))) throw new Error("Invalid build status");
  if (raw.state === "ready") {
    captureFor(raw.capture, owner.quote!);
    if (raw.exitCode !== 0 || raw.error !== null) throw new Error("Invalid successful build status");
  } else if (raw.capture !== null) throw new Error("Invalid build status");
  return raw as unknown as BuildStatus;
}
const terminal = (state: string) => ["failed", "cancelled", "uncertain", "published"].includes(state);

/** Execution capabilities remain in the main host; frames only address their own build slot. */
export function registerGamePreviewBuildBridge(options: GamePreviewBuildOptions): () => void {
  const native = options.native ?? gamePreviewNative, owners = new Map<GamePreviewFrame, Owner>();
  const published = new Map<GamePreviewFrame, {owner: Owner; runId: string; off(): void}>();
  let disposed = false;
  const cancelKnown = async (owner: Owner) => {
    if (owner.token) await owner.runtime.call(owner.identity, "build.cancel", {buildId: owner.token}).catch(() => undefined);
  };
  const release = (owner: Owner) => {
    owner.closed = true; owner.abort.abort();
    for (const off of owner.cleanups.splice(0)) off();
    if (owners.get(owner.frame) === owner) owners.delete(owner.frame);
  };
  const cancel = async (owner: Owner) => { release(owner); await cancelKnown(owner); };
  const cancelFrame = async (frame: GamePreviewFrame) => {
    const owner = owners.get(frame), receipt = published.get(frame);
    if (receipt) {
      published.delete(frame); receipt.off();
      if (frame.runId === receipt.runId) frame.stopAndDetach();
    }
    // Capture both slots before awaiting; an older cancellation cannot claim a newer publication.
    if (owner) await cancel(owner);
    if (receipt) await cancelKnown(receipt.owner);
  };
  const assertCurrent = (owner: Owner) => { if (!owner.current()) throw changed(); };
  const nativeStart = options.start ?? (async (identity: GodotNativeIdentity, current: () => boolean) => {
    const {invoke} = await import("@tauri-apps/api/core");
    if (!current()) throw changed();
    return invoke("game_preview_build_start", {identity});
  });
  const methods = ["host.build", "host.build.poll", "host.build.cancel", "host.build.finish"];
  const disposers = methods.map(method => registerMachinePluginBridgeMethod(GAME_PREVIEW_ID, GAME_PREVIEW_EDITOR, method, {
    requiresWrite: true,
    handler: async (params, identity, context) => {
      if (!(exact(params, method === "host.build" ? ["directory", "entry"] : []) || method === "host.build" && exact(params,["directory","entry","exactSource"]) && typeof params.exactSource === "boolean")
        || method === "host.build" && (!text(params.directory) || !text(params.entry))) throw new Error("Invalid build parameters");
      const frame = gamePreviewFrame(identity);
      if (!frame) throw changed();
      if (method === "host.build.cancel") {
        await cancelFrame(frame);
        return {ok: true, value: {cancelled: true}};
      }
      if (disposed || !native.supported() || !options.isLocal(identity) || !context.canWrite) {
        await cancelFrame(frame);
        throw new Error("Building requires the writable local Mac desktop.");
      }
      if (method === "host.build") {
        if (owners.has(frame)) throw new Error("A build is already being reviewed or running in this tab.");
        const prior = published.get(frame);
        if (prior) {published.delete(frame); prior.off();}
        const runtime = requirePluginHostRuntime(), eligible = frame.startEligibility(), abort = new AbortController();
        const scope = {...identity}, previousRun = frame.nativeActive ? frame.runId ?? null : null;
        const scopeCurrent = () => !disposed && gamePreviewFrame(scope) === frame && frame.iframe.isConnected && frame.pane.isConnected
          && native.supported() && options.isLocal(scope) && pluginHostRuntime() === runtime && eligible()
          && runtime.canWrite(scope.machineId, scope.sessionId, scope.workspacePath, scope.contextId)
          && runtime.isPluginInstalled?.(scope.pluginId) !== false
          && (scope.contextId === undefined || !runtime.currentContextId || runtime.currentContextId() === scope.contextId);
        const owner: Owner = {frame, identity: scope, runtime, abort, previousRun, cleanups: [], closed: false, phase: "prepare", polling: false,
          scopeCurrent, current: () => !owner.closed && !abort.signal.aborted && scopeCurrent()
            && ((frame.nativeActive ? frame.runId ?? null : null) === previousRun
              || owner.phase === "finish" && !frame.nativeActive && frame.runId === previousRun)};
        owners.set(frame, owner);
        const check = () => { if (!owner.current()) void cancel(owner); };
        const monitor = setInterval(check, 250);
        owner.cleanups.push(() => clearInterval(monitor), context.registerCleanup(() => { void cancel(owner); }));
        if (runtime.onAnchorStateChanged) owner.cleanups.push(runtime.onAnchorStateChanged(check));
        const document = frame.iframe.ownerDocument, win = document.defaultView!;
        const pagehide = () => {void cancel(owner);};
        document.addEventListener("visibilitychange", check); win.addEventListener("pagehide", pagehide);
        owner.cleanups.push(() => document.removeEventListener("visibilitychange", check), () => win.removeEventListener("pagehide", pagehide));
        const deadline = Date.now() + 60_000;
        try {
          assertCurrent(owner);
          const raw = unwrap(await runtime.call(scope, "build.prepare", params));
          if (uuid(raw.token)) owner.token = raw.token;
          assertCurrent(owner);
          if (Date.now() >= deadline) throw new Error("The build quote expired. Request a new build.");
          owner.quote = quoteFor(raw, params); owner.phase = "review";
          const quote = buildQuoteText(owner.quote);
          const expiry = setTimeout(() => { void cancel(owner); }, Math.max(0, deadline - Date.now()));
          owner.cleanups.push(() => clearTimeout(expiry));
          const granted = await (options.confirm ?? confirmPluginAction)({nonce: crypto.randomUUID(), ...scope, method: "host.build", effect: "gesture", params: {text: quote}},
            {pluginName: "Game Preview", effectLabel: BUILD_CONFIRM_EFFECT}, abort.signal);
          if (!granted) { await cancel(owner); return {ok: false, error: {code: "BUILD_DECLINED", message: "Build was not approved. The current preview was kept."}}; }
          assertCurrent(owner);
          if (Date.now() >= deadline) throw new Error("The build quote expired. Request a new build.");
          clearTimeout(expiry); owner.phase = "start";
          let rawStart: unknown;
          try {
            rawStart = await nativeStart({machineId: scope.machineId,
              ...(scope.workspacePath === undefined ? {sessionId: scope.sessionId} : {workspacePath: scope.workspacePath}), instanceId: scope.instanceId, runId: owner.token!}, owner.current);
          } catch { await cancel(owner); throw new Error("Build start completion is unknown. Cancellation was requested; the command will not be retried."); }
          assertCurrent(owner);
          if (!exact(rawStart, ["build"])) throw new Error("Invalid native build response; cancellation requested. Do not retry automatically.");
          owner.build = buildFor(rawStart.build, owner); owner.phase = "active";
          const build = owner.build;
          if (terminal(build.state)) release(owner);
          return {ok: true, value: {build}};
        } catch (error) { await cancel(owner); throw error; }
      }
      const owner = owners.get(frame);
      if (!owner) throw new Error("This tab has no pending build.");
      try { assertCurrent(owner); } catch (error) {await cancel(owner); throw error;}
      if (owner.phase !== "active" || owner.polling) throw new Error("The build is still completing another operation.");
      try {
        if (method === "host.build.poll") {
          owner.polling = true;
          const raw = unwrap(await owner.runtime.call(owner.identity, "build.poll", {buildId: owner.token}));
          assertCurrent(owner);
          if (!exact(raw, ["build"])) throw new Error("Invalid build status");
          owner.build = buildFor(raw.build, owner);
          const build = owner.build;
          if (terminal(build.state)) release(owner);
          return {ok: true, value: {build}};
        }
        if (owner.build?.state !== "ready" || !owner.build.capture) throw new Error("Wait for a successful captured build before previewing it.");
        owner.phase = "finish";
        const value = unwrap(await owner.runtime.call(owner.identity, "build.finish", {buildId: owner.token, replaceRunId: frame.nativeActive ? frame.runId : null}));
        const rawRun = value.run;
        assertCurrent(owner);
        if (!exact(value, ["run"]) || !exact(rawRun, ["id", "state", "capture", "stale"]) || !uuid(rawRun.id) || rawRun.id === owner.token || rawRun.id === owner.previousRun
          || rawRun.state !== "running" || typeof rawRun.stale !== "boolean") throw new Error("Invalid built preview");
        const capture = captureFor(rawRun.capture, owner.quote!);
        const expected = owner.build.capture;
        if (capture.revision !== expected.revision || capture.directory !== expected.directory || capture.entry !== expected.entry
          || capture.files !== expected.files || capture.bytes !== expected.bytes) throw new Error("The built preview returned a different capture");
        context.registerCleanup(frame.revoke);
        const run = rawRun as unknown as Run;
        frame.bindCaptured(run, native, owner.scopeCurrent, id => owner.runtime.call(owner.identity, "run.stop", {runId: id}));
        // Keep the consumed build token addressable if the frame never receives this reply.
        const off = context.registerCleanup(() => {
          if (published.get(frame)?.owner === owner) published.delete(frame);
          void cancelKnown(owner);
        });
        published.set(frame, {owner, runId: run.id, off});
        release(owner);
        return {ok: true, value: {run, native: frame.nativeAttached ? "attached" : frame.nativeActive ? "attaching" : "detached"}};
      } catch (error) { await cancel(owner); throw error; }
      finally { owner.polling = false; }
    },
  }));
  return () => { disposed = true; for (const owner of owners.values()) void cancel(owner); for (const frame of published.keys()) void cancelFrame(frame); for (const off of disposers) off(); };
}
