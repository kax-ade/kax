/**
 * The generic bridge's security semantics: identity, allowlist, size, expiry, replay and role.
 *
 * `PluginBridgeSession` is tested directly (pure: feed it a raw message, read back the verdict) for
 * everything that does not need a real iframe; `attachPluginBridge` is tested with a real
 * `HTMLIFrameElement` and a real `MessageChannel` for the things that are about wiring rather than
 * policy -- one transferred port per load, the previous one closed on reload, torn down on dispose.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PLUGIN_BRIDGE_BLOB_CHUNK_TOO_LARGE,
  PLUGIN_BRIDGE_BLOB_MALFORMED,
  PLUGIN_BRIDGE_BLOB_TOO_LARGE,
  PLUGIN_BRIDGE_BLOB_TOO_MANY,
  PLUGIN_BRIDGE_BLOB_TTL_MS,
  PLUGIN_BRIDGE_GENERIC_FAILURE,
  PLUGIN_BRIDGE_MAX_BLOB_BYTES,
  PLUGIN_BRIDGE_MAX_BLOB_CHUNK_BYTES,
  PLUGIN_BRIDGE_MAX_CLOCK_SKEW_MS,
  PLUGIN_BRIDGE_MAX_LIVE_NONCES,
  PLUGIN_BRIDGE_MAX_PAYLOAD_BYTES,
  PLUGIN_BRIDGE_MAX_STAGED_BLOBS,
  PLUGIN_BRIDGE_REQUEST_TTL_MS,
  PLUGIN_BRIDGE_BINARY_RESULT,
  PLUGIN_BRIDGE_DOCUMENT_FAILED,
  PLUGIN_BRIDGE_DOCUMENT_TIMED_OUT,
  PLUGIN_BRIDGE_DATA_PERMISSION_REFUSED,
  PLUGIN_BRIDGE_LOADED_TIMEOUT_MS,
  PluginBridgeSession,
  PLUGIN_DATA_PREFIX,
  PLUGIN_DATA_EFFECTS,
  pluginDataEffect,
  attachPluginBridge,
  pluginBridgeBinaryResult,
  postPluginBridgeOutcome,
  randomPluginInstanceId,
  registerPluginBridgeMethod,
  resetPluginBridgeMethods,
  type PluginBridgeBlobFrame,
  type PluginBridgeCallRequest,
  type PluginBridgeCallResult,
  type PluginBridgeIdentity,
} from "./pluginBridge.js";
import { GEAR_ZERO_PURCHASE_QUOTE, GEAR_ZERO_PURCHASE_CONFIRM } from "../plugins/gearZeroPurchase.js";
import { PLUGIN_BRIDGE_OPEN_METHOD, pluginBridgeOpenRegistration } from "../plugins/pluginBridgeOpen.js";
import { PLUGIN_FRAME_DOCUMENT_MESSAGE, PLUGIN_FRAME_HEIGHT_MESSAGE, PLUGIN_FRAME_LOADED_MESSAGE } from "../plugins/frameLoader.js";
import { PLUGIN_PANEL_RESIZE } from "@cadre/protocol/plugin-panel";
import { resetPluginHostRuntime, setPluginHostRuntime, type PluginHostRuntime } from "../plugins/hostRuntime.js";
import { resetPluginRegistry, setMachinePlugins } from "./pluginRegistry.js";
import type { PluginContributionMsg, PluginManifestMsg } from "@cadre/protocol";
import { declaresDataPermission } from "./pluginFrames.js";

afterEach(() => {
  resetPluginBridgeMethods();
  resetPluginHostRuntime();
  resetPluginRegistry();
  vi.unstubAllGlobals();
});

const IDENTITY = {
  pluginId: "cadre.asset-studio",
  contributionId: "cadre.asset-studio.editor",
  instanceId: "instance-1",
  machineId: "m-1",
  sessionId: "s-1",
};

function request(over: Partial<PluginBridgeCallRequest> = {}): PluginBridgeCallRequest {
  return {
    type: "cadre-plugin-bridge.call",
    nonce: "n-1",
    ts: Date.now(),
    pluginId: IDENTITY.pluginId,
    contributionId: IDENTITY.contributionId,
    instanceId: IDENTITY.instanceId,
    machineId: IDENTITY.machineId,
    sessionId: IDENTITY.sessionId,
    method: "generate",
    params: { prompt: "a red sword" },
    ...over,
  };
}

/** The one handler every case that only needs *a* registration shares. */
function registerGenerate(handler: () => unknown = () => "x"): void {
  registerPluginBridgeMethod("cadre.asset-studio", "cadre.asset-studio.editor", "generate", {
    handler: async () => handler(),
  });
}

const BLOB_ID = "b-1";

/** `length` bytes of `fill`, as the `ArrayBuffer` a blob frame has to carry. */
function bytes(length: number, fill: number): ArrayBuffer {
  const buffer = new ArrayBuffer(length);
  new Uint8Array(buffer).fill(fill);
  return buffer;
}

/**
 * One blob frame. The default nonce is derived from `blobId` and `seq` so that a case sending two
 * blobs, or several frames of one, does not accidentally replay a nonce and get refused for the
 * wrong reason -- the nonce window is shared by both message kinds.
 */
function blobFrame(over: Partial<PluginBridgeBlobFrame> = {}): PluginBridgeBlobFrame {
  return {
    type: "cadre-plugin-bridge.blob",
    nonce: `bn-${over.blobId ?? BLOB_ID}-${String(over.seq ?? 0)}`,
    ts: Date.now(),
    pluginId: IDENTITY.pluginId,
    contributionId: IDENTITY.contributionId,
    instanceId: IDENTITY.instanceId,
    machineId: IDENTITY.machineId,
    sessionId: IDENTITY.sessionId,
    blobId: BLOB_ID,
    seq: 0,
    final: true,
    chunk: bytes(4, 7),
    ...over,
  };
}

/** The call that consumes staged bytes, so what `takeBlob` handed over can be asserted on. */
function consumeRequest(over: Partial<PluginBridgeCallRequest> = {}): PluginBridgeCallRequest {
  return request({ method: "consume", nonce: "n-consume", params: { blobId: BLOB_ID }, ...over });
}

/**
 * A registered method that takes the blob its params name and reports the bytes verbatim, which is
 * the only way a test can see them: `takeBlob` is reachable from a handler and nowhere else.
 */
function registerConsume(): { taken: (number[] | undefined)[] } {
  const taken: (number[] | undefined)[] = [];
  registerPluginBridgeMethod("cadre.asset-studio", "cadre.asset-studio.editor", "consume", {
    handler: (params, _identity, context) => {
      const blob = context.takeBlob((params as { blobId: string }).blobId);
      taken.push(blob ? [...blob] : undefined);
      return { length: blob?.length ?? null };
    },
  });
  return { taken };
}

describe("PluginBridgeSession", () => {
  it("accepts complete transferred inputs only with explicit method opt-in and live write authority", async () => {
    const received: Uint8Array[] = [];
    registerPluginBridgeMethod(IDENTITY.pluginId, IDENTITY.contributionId, "snapshot", {
      inputBytesLimit: 1024 * 1024, requiresWrite: true,
      handler: (_params, _identity, context) => { received.push(context.bytes!); return { saved: true }; },
    });
    const buffer = bytes(1024 * 1024, 7);
    const envelope = request({ method: "snapshot", bytes: buffer });
    const observer = new PluginBridgeSession(IDENTITY, () => false);
    expect((await observer.handle(envelope))?.type).toBe("cadre-plugin-bridge.error");
    const session = new PluginBridgeSession(IDENTITY, () => true);
    expect((await session.handle({ ...envelope, sessionId: "someone-else" }))?.type).toBe("cadre-plugin-bridge.error");
    expect(received).toHaveLength(0);
    expect((await session.handle(envelope))?.type).toBe("cadre-plugin-bridge.result");
    expect(received).toEqual([new Uint8Array(buffer)]);
    expect((await session.handle(envelope))?.type).toBe("cadre-plugin-bridge.error");
    session.dispose(); observer.dispose();
  });

  it("bounds binary input separately from metadata and rejects bytes on ordinary methods", async () => {
    const handler = vi.fn(() => true);
    registerPluginBridgeMethod(IDENTITY.pluginId, IDENTITY.contributionId, "snapshot", { inputBytesLimit: 8, handler });
    registerGenerate(handler);
    const session = new PluginBridgeSession(IDENTITY, () => true);
    for (const [i, envelope] of [
      request({ method: "snapshot", bytes: bytes(9, 1) }),
      request({ method: "snapshot", bytes: new ArrayBuffer(0) }),
      request({ method: "snapshot", bytes: new Uint8Array(1) as never }),
      request({ method: "snapshot", bytes: bytes(1, 1), params: "x".repeat(PLUGIN_BRIDGE_MAX_PAYLOAD_BYTES) }),
      request({ bytes: bytes(1, 1) }),
    ].entries()) {
      expect((await session.handle({ ...envelope, nonce: String(i) }))?.type).toBe("cadre-plugin-bridge.error");
    }
    expect(handler).not.toHaveBeenCalled();
    session.dispose();
  });

  it("refuses a call naming no registered method, with the generic disabled/refused semantics", async () => {
    const session = new PluginBridgeSession(IDENTITY, () => true);
    const response = await session.handle(request());
    expect(response).toMatchObject({ type: "cadre-plugin-bridge.error", message: expect.stringContaining("no handler registered") });
  });

  it("dispatches to a registered handler and echoes the call's identity on the result", async () => {
    const handler = vi.fn(async () => ({ url: "https://example/asset.png" }));
    registerPluginBridgeMethod("cadre.asset-studio", "cadre.asset-studio.editor", "generate", { handler });
    const session = new PluginBridgeSession(IDENTITY, () => true);
    const response = await session.handle(request());
    expect(response).toEqual({
      type: "cadre-plugin-bridge.result",
      nonce: "n-1",
      pluginId: IDENTITY.pluginId,
      contributionId: IDENTITY.contributionId,
      instanceId: IDENTITY.instanceId,
      machineId: IDENTITY.machineId,
      sessionId: IDENTITY.sessionId,
      result: { url: "https://example/asset.png" },
    });
    // Three arguments, and the third is the call context: the `canWrite` the gate itself read (so a
    // partly-mutating handler asks the same question rather than a second one) and `takeBlob`.
    expect(handler).toHaveBeenCalledWith(
      { prompt: "a red sword" },
      IDENTITY,
      expect.objectContaining({ canWrite: true, takeBlob: expect.any(Function) }),
    );
  });

  it("refuses a method registered for a different plugin or contribution", async () => {
    registerPluginBridgeMethod("other-plugin", "cadre.asset-studio.editor", "generate", { handler: async () => "x" });
    registerPluginBridgeMethod("cadre.asset-studio", "other.contribution", "generate", { handler: async () => "x" });
    const session = new PluginBridgeSession(IDENTITY, () => true);
    const response = await session.handle(request());
    expect(response?.type).toBe("cadre-plugin-bridge.error");
  });

  it("refuses a request whose declared identity does not match this session's, on every field", async () => {
    registerPluginBridgeMethod("cadre.asset-studio", "cadre.asset-studio.editor", "generate", { handler: async () => "x" });
    const session = new PluginBridgeSession(IDENTITY, () => true);
    for (const field of ["pluginId", "contributionId", "instanceId", "machineId", "sessionId"] as const) {
      const response = await session.handle(request({ [field]: "forged", nonce: `n-${field}` }));
      expect(response, field).toMatchObject({ type: "cadre-plugin-bridge.error", message: "identity mismatch" });
    }
  });

  it("refuses a payload over the size cap", async () => {
    registerGenerate();
    const session = new PluginBridgeSession(IDENTITY, () => true);
    const response = await session.handle(request({ params: { blob: "a".repeat(PLUGIN_BRIDGE_MAX_PAYLOAD_BYTES) } }));
    expect(response).toMatchObject({ type: "cadre-plugin-bridge.error", message: "request too large" });
  });

  it("measures the whole envelope without echoing an oversized correlation field", async () => {
    // `params` is tiny in both of these: a bound that only weighed `params` would pass them.
    registerGenerate();
    const session = new PluginBridgeSession(IDENTITY, () => true);
    const padding = "x".repeat(PLUGIN_BRIDGE_MAX_PAYLOAD_BYTES);
    const method = await session.handle(request({ method: `generate${padding}`, params: { prompt: "small" } }));
    expect(method).toMatchObject({ type: "cadre-plugin-bridge.error", message: "request too large" });

    // `nonce` must be echoed for correlation. Echoing this one would itself break the response
    // ceiling, so silence is the only bounded response.
    const nonce = await session.handle(request({ nonce: `n${padding}`, params: { prompt: "small" } }));
    expect(nonce).toBeUndefined();
  });

  it("does not amplify an oversized forged identity into an oversized error", async () => {
    registerGenerate();
    const session = new PluginBridgeSession(IDENTITY, () => true);
    const response = await session.handle(request({ pluginId: "x".repeat(PLUGIN_BRIDGE_MAX_PAYLOAD_BYTES * 2) }));
    expect(response).toBeUndefined();
  });

  it("accepts an envelope right at the cap", async () => {
    registerGenerate(() => "ok");
    const session = new PluginBridgeSession(IDENTITY, () => true);
    // Everything in the envelope is ASCII, so one JSON character is one byte: pad `params` by
    // exactly the difference between the cap and an otherwise-identical empty-string envelope.
    const overhead = JSON.stringify(request({ params: "" })).length;
    const response = await session.handle(request({ params: "a".repeat(PLUGIN_BRIDGE_MAX_PAYLOAD_BYTES - overhead) }));
    expect(response?.type).toBe("cadre-plugin-bridge.result");
  });

  it("refuses an expired request", async () => {
    registerGenerate();
    const session = new PluginBridgeSession(IDENTITY, () => true);
    const response = await session.handle(request({ ts: Date.now() - PLUGIN_BRIDGE_REQUEST_TTL_MS - 1 }));
    expect(response).toMatchObject({ type: "cadre-plugin-bridge.error", message: "request expired" });
  });

  it("refuses a timestamp that is not a finite number", async () => {
    // `NaN` makes every comparison false, so an unchecked one passes both the TTL and the skew
    // test; `Infinity` passes whichever of the two it is not being compared against.
    registerGenerate();
    const session = new PluginBridgeSession(IDENTITY, () => true);
    for (const ts of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const response = await session.handle(request({ ts, nonce: `n-${String(ts)}` }));
      expect(response, String(ts)).toMatchObject({
        type: "cadre-plugin-bridge.error",
        message: "request timestamp is not a finite number",
      });
    }
  });

  it("refuses a timestamp further ahead of the host clock than the tolerated skew", async () => {
    // A future stamp never satisfies `now - ts > TTL`, so without this bound it would be a
    // request that can be replayed for as long as the attacker cares to keep it.
    registerGenerate();
    const session = new PluginBridgeSession(IDENTITY, () => true);
    const response = await session.handle(request({ ts: Date.now() + PLUGIN_BRIDGE_MAX_CLOCK_SKEW_MS + 60_000 }));
    expect(response).toMatchObject({
      type: "cadre-plugin-bridge.error",
      message: "request timestamp is in the future",
    });
  });

  it("accepts a timestamp inside the tolerated skew", async () => {
    registerGenerate();
    const session = new PluginBridgeSession(IDENTITY, () => true);
    const response = await session.handle(request({ ts: Date.now() + PLUGIN_BRIDGE_MAX_CLOCK_SKEW_MS - 1_000 }));
    expect(response?.type).toBe("cadre-plugin-bridge.result");
  });

  it("refuses a replayed nonce, even though the first delivery succeeded", async () => {
    registerPluginBridgeMethod("cadre.asset-studio", "cadre.asset-studio.editor", "generate", { handler: async () => "x" });
    const session = new PluginBridgeSession(IDENTITY, () => true);
    const first = await session.handle(request());
    const second = await session.handle(request());
    expect(first?.type).toBe("cadre-plugin-bridge.result");
    expect(second).toMatchObject({ type: "cadre-plugin-bridge.error", message: "replayed request" });
  });

  it("does not consume the nonce bound on a request that was refused before dispatch", async () => {
    // A flood of forged-identity or oversized requests, all sharing distinct nonces but never
    // reaching a handler, must not be able to starve out a legitimate nonce recorded later. Refusal
    // before recording is what this proves: the same nonce succeeds once genuine handling occurs.
    registerPluginBridgeMethod("cadre.asset-studio", "cadre.asset-studio.editor", "generate", { handler: async () => "x" });
    const session = new PluginBridgeSession(IDENTITY, () => true);
    await session.handle(request({ pluginId: "forged" }));
    const response = await session.handle(request()); // Same nonce ("n-1") as the forged one above.
    expect(response?.type).toBe("cadre-plugin-bridge.result");
  });

  it("still refuses a replay after far more live nonces than the old fixed-size window held", async () => {
    // The bound used to be 256 entries evicted oldest-first, which handed a replay attacker the
    // exploit directly: churn 256 fresh calls and the nonce you want to reuse falls out of the
    // window while it is still inside its 30s validity. Every one of these is inside one TTL, so
    // nothing may be forgotten.
    registerGenerate();
    const session = new PluginBridgeSession(IDENTITY, () => true);
    for (let i = 0; i < 300; i += 1) {
      const response = await session.handle(request({ nonce: `churn-${i}` }));
      expect(response?.type, `churn-${i}`).toBe("cadre-plugin-bridge.result");
    }
    const replay = await session.handle(request({ nonce: "churn-0" }));
    expect(replay).toMatchObject({ type: "cadre-plugin-bridge.error", message: "replayed request" });
  });

  it("fails closed at the hard nonce cap rather than evicting a live nonce, and recovers as the window ages out", async () => {
    registerGenerate();
    let clock = 1_700_000_000_000;
    const session = new PluginBridgeSession(IDENTITY, () => true, () => clock);
    for (let i = 0; i < PLUGIN_BRIDGE_MAX_LIVE_NONCES; i += 1) {
      // Asserted only on the way out of the happy path: `expect` per call, thousands of times
      // over, costs more than the case is worth and reports nothing extra when it passes.
      const response = await session.handle(request({ nonce: `live-${i}`, ts: clock }));
      if (response?.type !== "cadre-plugin-bridge.result") {
        expect(response, `live-${i}`).toMatchObject({ type: "cadre-plugin-bridge.result" });
      }
    }

    // Full, with every entry still inside its window: refuse rather than make room.
    expect(await session.handle(request({ nonce: "overflow", ts: clock }))).toMatchObject({
      type: "cadre-plugin-bridge.error",
      message: "too many requests in flight",
    });
    // And refusing did not quietly drop the oldest entry to fit the new one.
    expect(await session.handle(request({ nonce: "live-0", ts: clock }))).toMatchObject({
      type: "cadre-plugin-bridge.error",
      message: "replayed request",
    });

    // Once the whole window has aged out, timestamp pruning frees the slots again.
    clock += PLUGIN_BRIDGE_REQUEST_TTL_MS + 1;
    const afterExpiry = await session.handle(request({ nonce: "after-expiry", ts: clock }));
    expect(afterExpiry?.type).toBe("cadre-plugin-bridge.result");
  });

  it("refuses a write-requiring method for a viewer who can only read the machine", async () => {
    registerPluginBridgeMethod("cadre.asset-studio", "cadre.asset-studio.editor", "generate", {
      handler: async () => "x",
      requiresWrite: true,
    });
    const session = new PluginBridgeSession(IDENTITY, () => false);
    const response = await session.handle(request());
    expect(response).toMatchObject({ type: "cadre-plugin-bridge.error", message: expect.stringContaining("read-only") });
  });

  it("allows a write-requiring method for a viewer who can write", async () => {
    registerPluginBridgeMethod("cadre.asset-studio", "cadre.asset-studio.editor", "generate", {
      handler: async () => "x",
      requiresWrite: true,
    });
    const session = new PluginBridgeSession(IDENTITY, () => true);
    const response = await session.handle(request());
    expect(response?.type).toBe("cadre-plugin-bridge.result");
  });

  /*
    The live-predicate cases. `canWrite` is read at dispatch on every call, so both of the ways a
    captured boolean was wrong are asserted here rather than reasoned about: a downgrade takes
    effect without the tab being reopened, and an upgrade reaches a tab that was opened -- or
    restored from a layout -- with no role to capture. Neither case builds a second session: the
    same instance answers both calls, which is the whole point.
  */
  it("reads the write predicate live, so a viewer downgraded mid-session stops being served", async () => {
    registerPluginBridgeMethod("cadre.asset-studio", "cadre.asset-studio.editor", "generate", {
      handler: async () => "x",
      requiresWrite: true,
    });
    let canWrite = true;
    const session = new PluginBridgeSession(IDENTITY, () => canWrite);
    expect((await session.handle(request({ nonce: "n-collaborator" })))?.type).toBe("cadre-plugin-bridge.result");

    canWrite = false; // A `presence` event demoted this viewer to `observer`; nothing was rebuilt.
    expect(await session.handle(request({ nonce: "n-observer" }))).toMatchObject({
      type: "cadre-plugin-bridge.error",
      message: expect.stringContaining("read-only"),
    });
  });

  it("reads it live in the other direction, so a tab opened before any role was known is not read-only forever", async () => {
    registerPluginBridgeMethod("cadre.asset-studio", "cadre.asset-studio.editor", "generate", {
      handler: async () => "x",
      requiresWrite: true,
    });
    let canWrite = false; // A restored tab, before the roster and presence have landed.
    const session = new PluginBridgeSession(IDENTITY, () => canWrite);
    expect(await session.handle(request({ nonce: "n-pending" }))).toMatchObject({
      type: "cadre-plugin-bridge.error",
      message: expect.stringContaining("read-only"),
    });

    canWrite = true;
    expect((await session.handle(request({ nonce: "n-granted" })))?.type).toBe("cadre-plugin-bridge.result");
  });

  it("asks exactly once per call, and hands the handler the same answer the gate read", async () => {
    const seen: boolean[] = [];
    let canWrite = false;
    const predicate = vi.fn(() => canWrite);
    registerPluginBridgeMethod("cadre.asset-studio", "cadre.asset-studio.editor", "generate", {
      handler: (_params, _identity, context) => {
        seen.push(context.canWrite);
        return "x";
      },
    });
    const session = new PluginBridgeSession(IDENTITY, predicate);
    await session.handle(request({ nonce: "n-read-only" }));
    canWrite = true;
    await session.handle(request({ nonce: "n-writable" }));

    // One read per call: a gate and a handler that each asked could get two different answers.
    expect(predicate).toHaveBeenCalledTimes(2);
    expect(seen).toEqual([false, true]);
  });

  it("turns a thrown handler error into one generic refusal, forwarding none of its text", async () => {
    registerGenerate(() => {
      throw new Error("provider token sk-abc123 rejected reading C:/Users/me/.cadre/providers.json");
    });
    const session = new PluginBridgeSession(IDENTITY, () => true);
    const response = await session.handle(request());
    expect(response).toMatchObject({
      type: "cadre-plugin-bridge.error",
      message: PLUGIN_BRIDGE_GENERIC_FAILURE,
    });
    // Nothing from the error reaches the frame -- not the token, not the path, not the wording.
    const posted = JSON.stringify(response);
    for (const secret of ["sk-abc123", "providers.json", "C:/Users", "rejected"]) {
      expect(posted, secret).not.toContain(secret);
    }
  });

  it("reports a thrown non-Error the same way, rather than stringifying whatever it was", async () => {
    // `String(err)` on a plain object is "[object Object]", but on one with a `toString` it is
    // whatever that returns -- a handler's own choice of text, straight into the sandboxed frame.
    registerGenerate(() => {
      throw { toString: () => "/home/me/.cadre/state.json is locked" };
    });
    const session = new PluginBridgeSession(IDENTITY, () => true);
    const response = await session.handle(request());
    expect(response).toMatchObject({ type: "cadre-plugin-bridge.error", message: PLUGIN_BRIDGE_GENERIC_FAILURE });
    expect(JSON.stringify(response)).not.toContain("state.json");
  });

  it("refuses a result too large to post, with the same generic failure a throw gets", async () => {
    registerGenerate(() => ({ blob: "a".repeat(PLUGIN_BRIDGE_MAX_PAYLOAD_BYTES) }));
    const session = new PluginBridgeSession(IDENTITY, () => true);
    const response = await session.handle(request());
    expect(response).toEqual({
      type: "cadre-plugin-bridge.error",
      nonce: "n-1",
      pluginId: IDENTITY.pluginId,
      contributionId: IDENTITY.contributionId,
      instanceId: IDENTITY.instanceId,
      machineId: IDENTITY.machineId,
      sessionId: IDENTITY.sessionId,
      message: PLUGIN_BRIDGE_GENERIC_FAILURE,
    });
  });

  it("refuses a result JSON cannot represent instead of throwing out of the port handler", async () => {
    const cyclic: Record<string, unknown> = { name: "asset" };
    cyclic.self = cyclic;
    registerGenerate(() => cyclic);
    const session = new PluginBridgeSession(IDENTITY, () => true);
    const response = await session.handle(request());
    expect(response).toMatchObject({ type: "cadre-plugin-bridge.error", message: PLUGIN_BRIDGE_GENERIC_FAILURE });
  });

  it("accepts a result right at the cap", async () => {
    registerGenerate(() => "a".repeat(PLUGIN_BRIDGE_MAX_PAYLOAD_BYTES - 2)); // Two bytes for the quotes.
    const session = new PluginBridgeSession(IDENTITY, () => true);
    const response = await session.handle(request());
    expect(response?.type).toBe("cadre-plugin-bridge.result");
  });

  it("says nothing back for a shape too malformed to attribute to any instance", async () => {
    const session = new PluginBridgeSession(IDENTITY, () => true);
    for (const raw of [null, 42, "a string", {}, { type: "cadre-plugin-bridge.call" }]) {
      expect(await session.handle(raw)).toBeUndefined();
    }
  });

  it("ignores every call once disposed", async () => {
    registerPluginBridgeMethod("cadre.asset-studio", "cadre.asset-studio.editor", "generate", { handler: async () => "x" });
    const session = new PluginBridgeSession(IDENTITY, () => true);
    session.dispose();
    expect(await session.handle(request())).toBeUndefined();
  });
});

/**
 * The blob-frame path: the same identity, freshness, replay and bound checks a call gets, plus the
 * four bounds that are about *holding* bytes.
 */
describe("PluginBridgeSession blob frames", () => {
  it("stages a blob across frames and hands the exact bytes to the call that names it", async () => {
    const { taken } = registerConsume();
    const session = new PluginBridgeSession(IDENTITY, () => true);

    const first = session.handleBlob(blobFrame({ seq: 0, final: false, chunk: bytes(3, 1) }));
    expect(first).toEqual({
      type: "cadre-plugin-bridge.blob.ack",
      nonce: "bn-b-1-0",
      pluginId: IDENTITY.pluginId,
      contributionId: IDENTITY.contributionId,
      instanceId: IDENTITY.instanceId,
      machineId: IDENTITY.machineId,
      sessionId: IDENTITY.sessionId,
      blobId: BLOB_ID,
      seq: 0,
      received: 3,
      complete: false,
    });
    // Acknowledged per frame with the running total, which is the only way the frame side can tell
    // that host and frame agree about what arrived. See PluginBridgeBlobAck.
    const second = session.handleBlob(blobFrame({ seq: 1, final: true, chunk: bytes(2, 2) }));
    expect(second).toMatchObject({ seq: 1, received: 5, complete: true });
    expect(session.stagedBytes).toBe(5);

    const response = await session.handle(consumeRequest());
    expect(response).toMatchObject({ type: "cadre-plugin-bridge.result", result: { length: 5 } });
    // Byte for byte, in frame order -- not a short file assembled out of what happened to arrive.
    expect(taken).toEqual([[1, 1, 1, 2, 2]]);
    expect(session.stagedBytes).toBe(0);
  });

  it("refuses a blob frame whose declared identity does not match this session's, on every field", () => {
    const session = new PluginBridgeSession(IDENTITY, () => true);
    for (const field of ["pluginId", "contributionId", "instanceId", "machineId", "sessionId"] as const) {
      const refusal = session.handleBlob(blobFrame({ [field]: "forged", nonce: `bn-${field}` }));
      expect(refusal, field).toMatchObject({ type: "cadre-plugin-bridge.error", message: "identity mismatch" });
    }
    // A forged frame is not a staged frame: nothing was held on the strength of a claim it made.
    expect(session.stagedBytes).toBe(0);
  });

  it("refuses a blob frame whose timestamp is not a finite number", () => {
    const session = new PluginBridgeSession(IDENTITY, () => true);
    for (const ts of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const refusal = session.handleBlob(blobFrame({ ts, nonce: `bn-${String(ts)}` }));
      expect(refusal, String(ts)).toMatchObject({
        type: "cadre-plugin-bridge.error",
        message: "request timestamp is not a finite number",
      });
    }
    expect(session.stagedBytes).toBe(0);
  });

  it("refuses a blob frame stamped further ahead than the tolerated skew, and one already expired", () => {
    const session = new PluginBridgeSession(IDENTITY, () => true);
    expect(session.handleBlob(blobFrame({ ts: Date.now() + PLUGIN_BRIDGE_MAX_CLOCK_SKEW_MS + 60_000, nonce: "bn-future" }))).toMatchObject({
      message: "request timestamp is in the future",
    });
    expect(session.handleBlob(blobFrame({ ts: Date.now() - PLUGIN_BRIDGE_REQUEST_TTL_MS - 1, nonce: "bn-stale" }))).toMatchObject({
      message: "request expired",
    });
    // ...and one inside the skew is honoured, so the bound is two-sided rather than a blanket no.
    expect(session.handleBlob(blobFrame({ ts: Date.now() + PLUGIN_BRIDGE_MAX_CLOCK_SKEW_MS - 1_000, nonce: "bn-skewed" }))).toMatchObject({
      type: "cadre-plugin-bridge.blob.ack",
    });
    expect(session.stagedBytes).toBe(4);
  });

  it("refuses a replayed blob frame, and shares the nonce window with calls", async () => {
    registerGenerate();
    const session = new PluginBridgeSession(IDENTITY, () => true);
    expect(session.handleBlob(blobFrame({ nonce: "shared-nonce", final: false }))?.type).toBe("cadre-plugin-bridge.blob.ack");

    // The same nonce again, as a blob frame: refused, and the blob it would have extended is intact.
    expect(session.handleBlob(blobFrame({ nonce: "shared-nonce", seq: 1 }))).toMatchObject({
      type: "cadre-plugin-bridge.error",
      message: "replayed request",
    });
    expect(session.stagedBytes).toBe(4);

    // And as a *call*: one window, so a nonce spent on bytes cannot be spent again on a method.
    expect(await session.handle(request({ nonce: "shared-nonce" }))).toMatchObject({
      type: "cadre-plugin-bridge.error",
      message: "replayed request",
    });
  });

  it("does not spend a nonce on a blob frame refused before it was staged", () => {
    const session = new PluginBridgeSession(IDENTITY, () => true);
    // Refused on identity, which is checked before the nonce is recorded: a flood of forged frames
    // must not push a legitimate nonce out of the live window. Same rule the call path is held to.
    session.handleBlob(blobFrame({ pluginId: "forged", nonce: "bn-reused" }));
    expect(session.handleBlob(blobFrame({ nonce: "bn-reused" }))).toMatchObject({
      type: "cadre-plugin-bridge.blob.ack",
    });
  });

  it("measures a blob frame's metadata against the payload cap, and never its bytes", () => {
    const session = new PluginBridgeSession(IDENTITY, () => true);
    // `blobId` and `nonce` are attacker-chosen strings of unbounded length, so the metadata has to
    // be weighed even though the bytes it names have a bound of their own.
    const refusal = session.handleBlob(blobFrame({
      blobId: "b".repeat(PLUGIN_BRIDGE_MAX_PAYLOAD_BYTES),
      nonce: "bn-large-metadata",
    }));
    expect(refusal).toMatchObject({ type: "cadre-plugin-bridge.error", message: "request too large" });
    expect(session.stagedBytes).toBe(0);

    // A full-size chunk with small metadata is accepted: the 256 KiB of bytes are not what the
    // 64 KiB envelope bound measures -- `JSON.stringify` renders an `ArrayBuffer` as `{}` anyway.
    const ack = session.handleBlob(blobFrame({ chunk: bytes(PLUGIN_BRIDGE_MAX_BLOB_CHUNK_BYTES, 9), nonce: "bn-full" }));
    expect(ack).toMatchObject({ type: "cadre-plugin-bridge.blob.ack", received: PLUGIN_BRIDGE_MAX_BLOB_CHUNK_BYTES });
  });

  it("says nothing back for a chunk that is not a real ArrayBuffer", () => {
    const session = new PluginBridgeSession(IDENTITY, () => true);
    /*
      A typed-array view may alias a buffer far larger than the length it reports, and a duck-typed
      object with a `byteLength` reports whatever it likes -- so what is measured would not be what
      is held. Neither is a shape this bridge can attribute, so neither gets an answer.
    */
    for (const chunk of [
      new Uint8Array([1, 2, 3]),
      new DataView(bytes(4, 1)),
      { byteLength: 4 },
      "AAAA",
      null,
      undefined,
    ]) {
      expect(session.handleBlob(blobFrame({ chunk: chunk as never })), String(chunk)).toBeUndefined();
    }
    expect(session.stagedBytes).toBe(0);
  });

  it("refuses an empty chunk and one over the per-frame cap, and accepts one exactly at it", () => {
    const session = new PluginBridgeSession(IDENTITY, () => true);
    expect(session.handleBlob(blobFrame({ chunk: bytes(0, 0), nonce: "bn-empty" }))).toMatchObject({
      type: "cadre-plugin-bridge.error",
      message: PLUGIN_BRIDGE_BLOB_CHUNK_TOO_LARGE,
    });
    expect(session.handleBlob(blobFrame({ chunk: bytes(PLUGIN_BRIDGE_MAX_BLOB_CHUNK_BYTES + 1, 1), nonce: "bn-over" }))).toMatchObject({
      type: "cadre-plugin-bridge.error",
      message: PLUGIN_BRIDGE_BLOB_CHUNK_TOO_LARGE,
    });
    expect(session.stagedBytes).toBe(0);

    expect(session.handleBlob(blobFrame({ chunk: bytes(PLUGIN_BRIDGE_MAX_BLOB_CHUNK_BYTES, 1), nonce: "bn-at-cap" }))).toMatchObject({
      type: "cadre-plugin-bridge.blob.ack",
      complete: true,
    });
    expect(session.stagedBytes).toBe(PLUGIN_BRIDGE_MAX_BLOB_CHUNK_BYTES);
  });

  it("requires the first frame of a blob to be seq 0", () => {
    const session = new PluginBridgeSession(IDENTITY, () => true);
    expect(session.handleBlob(blobFrame({ seq: 3 }))).toMatchObject({
      type: "cadre-plugin-bridge.error",
      message: PLUGIN_BRIDGE_BLOB_MALFORMED,
    });
    expect(session.stagedBytes).toBe(0);
  });

  it("refuses a negative or fractional seq as a shape it cannot read", () => {
    const session = new PluginBridgeSession(IDENTITY, () => true);
    for (const seq of [-1, 1.5, Number.NaN]) {
      expect(session.handleBlob(blobFrame({ seq })), String(seq)).toBeUndefined();
    }
  });

  it("discards the whole staged blob on a gap, a repeat, or anything after final", async () => {
    const { taken } = registerConsume();
    for (const [label, torn] of [
      ["gap", blobFrame({ seq: 2, nonce: "bn-gap" })],
      ["repeat", blobFrame({ seq: 0, nonce: "bn-repeat" })],
    ] as const) {
      const session = new PluginBridgeSession(IDENTITY, () => true);
      expect(session.handleBlob(blobFrame({ seq: 0, final: false }))?.type, label).toBe("cadre-plugin-bridge.blob.ack");
      expect(session.handleBlob(torn), label).toMatchObject({
        type: "cadre-plugin-bridge.error",
        message: PLUGIN_BRIDGE_BLOB_MALFORMED,
      });
      // Not merely "this frame was refused": the bytes that had already arrived are gone, because a
      // buffer that accepted a frame it should not have is not one whose earlier frames can be
      // trusted either. So the consuming call finds nothing rather than a file short by a chunk.
      expect(session.stagedBytes, label).toBe(0);
      expect((await session.handle(consumeRequest()))).toMatchObject({ result: { length: null } });
    }
    expect(taken).toEqual([undefined, undefined]);

    // Anything after `final`, including a frame that would otherwise be the next in sequence.
    const session = new PluginBridgeSession(IDENTITY, () => true);
    expect(session.handleBlob(blobFrame({ seq: 0, final: true }))?.type).toBe("cadre-plugin-bridge.blob.ack");
    expect(session.handleBlob(blobFrame({ seq: 1, nonce: "bn-after-final" }))).toMatchObject({
      type: "cadre-plugin-bridge.error",
      message: PLUGIN_BRIDGE_BLOB_MALFORMED,
    });
    expect(session.stagedBytes).toBe(0);
  });

  it("refuses the frame that would take one blob over the total cap, and discards what it held", () => {
    const session = new PluginBridgeSession(IDENTITY, () => true);
    /*
      One `ArrayBuffer` re-used across every frame, deliberately: the session keeps a view over each
      chunk rather than a copy (which is the point -- a 20 MiB import is one move, not a copy), so
      filling the 32 MiB bound this way costs 256 KiB of real memory and measures the same
      accounting. Nothing here reads the bytes back.
    */
    const chunk = bytes(PLUGIN_BRIDGE_MAX_BLOB_CHUNK_BYTES, 3);
    const frames = PLUGIN_BRIDGE_MAX_BLOB_BYTES / PLUGIN_BRIDGE_MAX_BLOB_CHUNK_BYTES;
    for (let seq = 0; seq < frames; seq += 1) {
      const ack = session.handleBlob(blobFrame({ seq, final: false, chunk }));
      if (ack?.type !== "cadre-plugin-bridge.blob.ack") expect(ack, `seq ${seq}`).toMatchObject({ type: "cadre-plugin-bridge.blob.ack" });
    }
    // Exactly at the cap is accepted -- the bound is on what would exceed it, not on reaching it.
    expect(session.stagedBytes).toBe(PLUGIN_BRIDGE_MAX_BLOB_BYTES);

    expect(session.handleBlob(blobFrame({ seq: frames, chunk: bytes(1, 4) }))).toMatchObject({
      type: "cadre-plugin-bridge.error",
      message: PLUGIN_BRIDGE_BLOB_TOO_LARGE,
    });
    expect(session.stagedBytes).toBe(0);
  });

  it("refuses a further blob at the staged-blob cap without evicting one already held", async () => {
    const { taken } = registerConsume();
    const session = new PluginBridgeSession(IDENTITY, () => true);
    for (let i = 0; i < PLUGIN_BRIDGE_MAX_STAGED_BLOBS; i += 1) {
      expect(session.handleBlob(blobFrame({ blobId: `b-${i}`, chunk: bytes(2, i) }))?.type, `b-${i}`).toBe(
        "cadre-plugin-bridge.blob.ack",
      );
    }
    const held = session.stagedBytes;

    expect(session.handleBlob(blobFrame({ blobId: "b-one-too-many" }))).toMatchObject({
      type: "cadre-plugin-bridge.error",
      message: PLUGIN_BRIDGE_BLOB_TOO_MANY,
    });
    // Fail-closed: the frame that would open one too many is refused, and nothing already staged is
    // dropped to make room -- the eviction a caller could otherwise force by opening blobs.
    expect(session.stagedBytes).toBe(held);
    for (let i = 0; i < PLUGIN_BRIDGE_MAX_STAGED_BLOBS; i += 1) {
      await session.handle(consumeRequest({ nonce: `n-take-${i}`, params: { blobId: `b-${i}` } }));
    }
    expect(taken).toEqual([[0, 0], [1, 1]]);

    // And once they are consumed the slots are free again, so the cap bounds rather than latches.
    expect(session.handleBlob(blobFrame({ blobId: "b-later" }))?.type).toBe("cadre-plugin-bridge.blob.ack");
  });

  it("drops a staged blob that has sat past its TTL, freeing both its bytes and its slot", async () => {
    const { taken } = registerConsume();
    let clock = 1_700_000_000_000;
    const session = new PluginBridgeSession(IDENTITY, () => true, () => clock);
    expect(session.handleBlob(blobFrame({ ts: clock, chunk: bytes(2, 1) }))?.type).toBe("cadre-plugin-bridge.blob.ack");
    expect(session.stagedBytes).toBe(2);

    // Lazily, on the next frame or call that looks at the map: there is no timer, so nothing here
    // wakes a session up to tidy itself. See PLUGIN_BRIDGE_BLOB_TTL_MS.
    clock += PLUGIN_BRIDGE_BLOB_TTL_MS + 1;
    expect(await session.handle(consumeRequest({ ts: clock }))).toMatchObject({ result: { length: null } });
    expect(taken).toEqual([undefined]);
    expect(session.stagedBytes).toBe(0);

    // The same blob id may be staged again from seq 0 -- the expired one left nothing behind.
    expect(session.handleBlob(blobFrame({ ts: clock, nonce: "bn-restaged" }))?.type).toBe("cadre-plugin-bridge.blob.ack");
    expect(session.stagedBytes).toBe(4);
  });

  it("does not extend a blob's TTL by refusing a frame of it", () => {
    let clock = 1_700_000_000_000;
    const session = new PluginBridgeSession(IDENTITY, () => true, () => clock);
    session.handleBlob(blobFrame({ ts: clock, final: false, chunk: bytes(2, 1) }));

    // A frame refused for its chunk size is not an accepted frame, so the pause it sat through
    // still counts against the TTL: a sender cannot hold bytes open indefinitely on refusals.
    clock += PLUGIN_BRIDGE_BLOB_TTL_MS - 1;
    expect(session.handleBlob(blobFrame({ ts: clock, seq: 1, chunk: bytes(0, 0), nonce: "bn-refused" }))).toMatchObject({
      message: PLUGIN_BRIDGE_BLOB_CHUNK_TOO_LARGE,
    });
    clock += 2;
    expect(session.handleBlob(blobFrame({ ts: clock, seq: 1, nonce: "bn-late" }))).toMatchObject({
      type: "cadre-plugin-bridge.error",
      message: PLUGIN_BRIDGE_BLOB_MALFORMED, // Pruned, so this reads as a first frame with seq 1.
    });
    expect(session.stagedBytes).toBe(0);
  });

  it("hands a blob over exactly once, and never one that is still incomplete", async () => {
    const { taken } = registerConsume();
    const session = new PluginBridgeSession(IDENTITY, () => true);
    session.handleBlob(blobFrame({ seq: 0, final: false, chunk: bytes(2, 5) }));

    // Incomplete: no `final` has arrived, so there is no whole file to hand over yet -- and the
    // attempt must not consume what has arrived.
    expect(await session.handle(consumeRequest({ nonce: "n-early" }))).toMatchObject({ result: { length: null } });
    expect(session.stagedBytes).toBe(2);

    session.handleBlob(blobFrame({ seq: 1, final: true, chunk: bytes(1, 6) }));
    expect(await session.handle(consumeRequest({ nonce: "n-first" }))).toMatchObject({ result: { length: 3 } });
    // Single use, and taking it is what frees it: a handler that takes and throws has still freed
    // the buffer, because the alternative is a retry loop that stages the whole file per attempt.
    expect(await session.handle(consumeRequest({ nonce: "n-second" }))).toMatchObject({ result: { length: null } });
    expect(taken).toEqual([undefined, [5, 5, 6], undefined]);
    expect(session.stagedBytes).toBe(0);
  });

  it("frees a blob a handler took and then threw on", async () => {
    registerPluginBridgeMethod("cadre.asset-studio", "cadre.asset-studio.editor", "consume", {
      handler: (params, _identity, context) => {
        context.takeBlob((params as { blobId: string }).blobId);
        throw new Error("upload rejected by the daemon");
      },
    });
    const session = new PluginBridgeSession(IDENTITY, () => true);
    session.handleBlob(blobFrame({ chunk: bytes(8, 1) }));
    expect(await session.handle(consumeRequest())).toMatchObject({
      type: "cadre-plugin-bridge.error",
      message: PLUGIN_BRIDGE_GENERIC_FAILURE,
    });
    expect(session.stagedBytes).toBe(0);
  });

  it("stages bytes for a viewer who may not write, and refuses them at the call that would import them", async () => {
    registerPluginBridgeMethod("cadre.asset-studio", "cadre.asset-studio.editor", "consume", {
      handler: () => "unreachable",
      requiresWrite: true,
    });
    const session = new PluginBridgeSession(IDENTITY, () => false);
    // Staging mutates nothing, so there is no role check here -- the one that matters is below, and
    // a second one in a second place would only be a second thing to get wrong.
    expect(session.handleBlob(blobFrame())?.type).toBe("cadre-plugin-bridge.blob.ack");
    expect(await session.handle(consumeRequest())).toMatchObject({
      type: "cadre-plugin-bridge.error",
      message: expect.stringContaining("read-only"),
    });
  });

  it("says nothing back for a blob shape too malformed to attribute to any instance", () => {
    const session = new PluginBridgeSession(IDENTITY, () => true);
    for (const raw of [
      { type: "cadre-plugin-bridge.blob" },
      blobFrame({ blobId: "" }),
      blobFrame({ nonce: "" }),
      { ...blobFrame(), final: "yes" },
      { ...blobFrame(), ts: "now" },
    ]) {
      expect(session.handleBlob(raw)).toBeUndefined();
    }
  });

  it("drops every staged byte on dispose, and stages nothing afterwards", () => {
    const session = new PluginBridgeSession(IDENTITY, () => true);
    session.handleBlob(blobFrame({ chunk: bytes(16, 1) }));
    expect(session.stagedBytes).toBe(16);

    // A reload, a disable and a pane close each dispose the session, which is what makes revocation
    // free: the bytes a document staged do not outlive the document. See attachPluginBridge.
    session.dispose();
    expect(session.stagedBytes).toBe(0);
    expect(session.handleBlob(blobFrame({ nonce: "bn-after-dispose" }))).toBeUndefined();
    expect(session.stagedBytes).toBe(0);
  });
});

describe("PluginBridgeSession binary results", () => {
  /** Register a handler that answers with `bytes` and `metadata`, exactly as `host.preview` does. */
  function registerBinary(bytesOut: Uint8Array, metadata: Record<string, unknown> = { mime: "image/png" }): void {
    registerPluginBridgeMethod("cadre.asset-studio", "cadre.asset-studio.editor", "generate", {
      handler: () => pluginBridgeBinaryResult(bytesOut, metadata),
    });
  }

  async function binaryResultOf(bytesOut: Uint8Array, metadata?: Record<string, unknown>) {
    registerBinary(bytesOut, metadata);
    const session = new PluginBridgeSession(IDENTITY, () => true);
    return await session.handle(request());
  }

  it("posts the metadata's own fields beside the bytes, as an ArrayBuffer to transfer", async () => {
    const response = await binaryResultOf(new Uint8Array([9, 8, 7]), { mime: "image/png", frames: 4 });
    expect(response?.type).toBe("cadre-plugin-bridge.result");
    const result = (response as PluginBridgeCallResult).result as { bytes: ArrayBuffer; mime: string; frames: number };
    // Flat, not `{ metadata, bytes }`: the frame reads `{ bytes, mime }` and nothing unwraps a level.
    expect(result.mime).toBe("image/png");
    expect(result.frames).toBe(4);
    expect(result.bytes).toBeInstanceOf(ArrayBuffer);
    expect([...new Uint8Array(result.bytes)]).toEqual([9, 8, 7]);
    // The buffer is named for the transfer list, by identity: a copy in that slot transfers nothing.
    expect((response as PluginBridgeCallResult).transfer).toEqual([result.bytes]);
  });

  /**
   * A handler's `Uint8Array` may be a window onto a buffer holding somebody else's file. Transfer
   * the underlying buffer and the frame receives every byte of it -- and the host loses it, since a
   * transfer detaches. So the exact slice is copied out first, and that is what crosses.
   */
  it("copies the exact subarray into a standalone buffer, publishing nothing behind it", async () => {
    const backing = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]);
    const view = backing.subarray(2, 5);
    const response = await binaryResultOf(view);
    const result = (response as PluginBridgeCallResult).result as { bytes: ArrayBuffer };
    expect(result.bytes.byteLength).toBe(3);
    expect([...new Uint8Array(result.bytes)]).toEqual([2, 3, 4]);
    expect(result.bytes).not.toBe(backing.buffer);
    // And the handler's own buffer is untouched -- nothing was detached under it.
    expect(backing.byteLength).toBe(8);
    expect([...backing]).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it("detaches the posted buffer from this page, so the bytes are moved rather than copied", async () => {
    const response = await binaryResultOf(new Uint8Array([1, 2, 3, 4]));
    const result = (response as PluginBridgeCallResult).result as { bytes: ArrayBuffer };
    const channel = new MessageChannel();
    const arrived = new Promise<{ bytes: ArrayBuffer }>((resolve) => {
      channel.port2.onmessage = (event: MessageEvent) => resolve(event.data.result);
    });
    postPluginBridgeOutcome(channel.port1, response as PluginBridgeCallResult);

    const received = await arrived;
    expect([...new Uint8Array(received.bytes)]).toEqual([1, 2, 3, 4]);
    // Detached here: a move, not a clone. The whole reason a 20 MiB preview is affordable.
    expect(result.bytes.byteLength).toBe(0);
    channel.port1.close();
    channel.port2.close();
  });

  it("never posts the transfer key itself, and posts an ordinary result unchanged", async () => {
    const response = await binaryResultOf(new Uint8Array([1]));
    const posted: { message: unknown; transfer?: unknown }[] = [];
    const port = { postMessage: (message: unknown, transfer?: unknown) => posted.push({ message, transfer }) };
    postPluginBridgeOutcome(port, response as PluginBridgeCallResult);
    expect(posted[0]!.message).not.toHaveProperty("transfer");
    expect(posted[0]!.transfer).toHaveLength(1);

    resetPluginBridgeMethods();
    registerGenerate(() => ({ ok: true }));
    const plain = await new PluginBridgeSession(IDENTITY, () => true).handle(request({ nonce: "n-plain" }));
    postPluginBridgeOutcome(port, plain as PluginBridgeCallResult);
    // No transfer list at all for a JSON result: `postMessage(message)`, exactly as before.
    expect(posted[1]!.transfer).toBeUndefined();
    expect(posted[1]!.message).toMatchObject({ result: { ok: true } });
  });

  it("refuses bytes past the generic blob ceiling, and refuses an empty answer", async () => {
    for (const length of [0, PLUGIN_BRIDGE_MAX_BLOB_BYTES + 1]) {
      resetPluginBridgeMethods();
      expect(await binaryResultOf(new Uint8Array(length))).toMatchObject({
        type: "cadre-plugin-bridge.error",
        // The same string a thrown handler gets: the frame learns its call produced no answer, and
        // nothing about which of the two ways that happened.
        message: PLUGIN_BRIDGE_GENERIC_FAILURE,
      });
    }
    resetPluginBridgeMethods();
    // One byte under the ceiling still passes, so the bound is a ceiling rather than a cliff.
    expect(await binaryResultOf(new Uint8Array(PLUGIN_BRIDGE_MAX_BLOB_BYTES)))
      .toMatchObject({ type: "cadre-plugin-bridge.result" });
  });

  it("refuses metadata past the payload cap, or metadata that would collide with the bytes", async () => {
    // A binary answer is not a way to smuggle unbounded JSON past the 64 KiB cap by hanging one
    // byte of image off it.
    expect(await binaryResultOf(new Uint8Array([1]), { mime: "x".repeat(PLUGIN_BRIDGE_MAX_PAYLOAD_BYTES) }))
      .toMatchObject({ type: "cadre-plugin-bridge.error", message: PLUGIN_BRIDGE_GENERIC_FAILURE });

    resetPluginBridgeMethods();
    // `bytes` in the metadata would silently replace the buffer -- or silently not.
    expect(await binaryResultOf(new Uint8Array([1]), { bytes: "mine" }))
      .toMatchObject({ type: "cadre-plugin-bridge.error", message: PLUGIN_BRIDGE_GENERIC_FAILURE });

    resetPluginBridgeMethods();
    // Unmeasurable metadata is refused rather than waved through, as everywhere else here.
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(await binaryResultOf(new Uint8Array([1]), cyclic))
      .toMatchObject({ type: "cadre-plugin-bridge.error", message: PLUGIN_BRIDGE_GENERIC_FAILURE });
  });

  it("treats a look-alike JSON result as ordinary JSON, tag and all", async () => {
    // The tag alone proves nothing: `bytes` has to be a real `Uint8Array`, because the bound below
    // is only worth anything if what is measured is what is copied.
    registerGenerate(() => ({ type: PLUGIN_BRIDGE_BINARY_RESULT, bytes: { byteLength: 99 }, metadata: {} }));
    const response = await new PluginBridgeSession(IDENTITY, () => true).handle(request());
    expect(response?.type).toBe("cadre-plugin-bridge.result");
    expect((response as PluginBridgeCallResult).transfer).toBeUndefined();
    expect((response as PluginBridgeCallResult).result).toMatchObject({ bytes: { byteLength: 99 } });
  });

  it("says nothing back at all when the session was disposed mid-download", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    registerPluginBridgeMethod("cadre.asset-studio", "cadre.asset-studio.editor", "generate", {
      handler: async () => {
        await gate;
        return pluginBridgeBinaryResult(new Uint8Array([1, 2]), { mime: "image/png" });
      },
    });
    const session = new PluginBridgeSession(IDENTITY, () => true);
    const pending = session.handle(request());
    session.dispose();
    release();
    // The authority this call was answered under is gone, so the bytes go nowhere -- and nothing
    // was minted in this page that would now need freeing.
    expect(await pending).toBeUndefined();
  });
});

/**
 * The forward for a plugin with no client code (spec 2026-09-08 §3.4): an unregistered method
 * becomes a `plugin.call` when the roster says the plugin has a service, and stays the refusal it
 * always was otherwise. A third-party package's frame speaks the same shape the built-in bridges
 * do, so everything below reuses the session's normal dispatch path.
 */
describe("PluginBridgeSession forwarding to a service", () => {
  /** A frame of the third-party plugin `p`, bound to machine `m`. */
  const FORWARD_IDENTITY: PluginBridgeIdentity = {
    pluginId: "p",
    contributionId: "p.editor",
    instanceId: "instance-p",
    machineId: "m",
    workspacePath: "/w",
  };

  function stubRuntime(): PluginHostRuntime {
    return {
      canWrite: () => true,
      call: async () => null,
      upload: async () => null,
      download: async () => ({ filename: "", mime: "", bytes: new Uint8Array() }),
      sendInput: () => false,
    };
  }

  /** A manifest whose service declares one method, for the two dispatch-ordering cases below. */
  function serviceManifest(method: string): PluginManifestMsg {
    return {
      id: "p",
      name: "P",
      version: "1.0.0",
      engines: { cadre: "*" },
      permissions: [],
      contributions: [
        { kind: "editor", id: "p.editor", title: "P", entry: "frame/p.html", scope: { min: "project", max: "session" } },
        { kind: "service", id: "p.svc", name: "svc", scope: { min: "project", max: "project" }, runtime: "node", methods: [{ name: method, access: "read" }] },
      ],
    };
  }

  /** A valid manifest for `p` with one editor frame, plus whatever contributions the case adds. */
  function manifestWith(...extra: PluginContributionMsg[]): PluginManifestMsg {
    return {
      id: "p",
      name: "P",
      version: "1.0.0",
      engines: { cadre: "*" },
      permissions: [],
      contributions: [
        { kind: "editor", id: "p.editor", title: "P", entry: "frame/p.html", scope: { min: "project", max: "session" } },
        ...extra,
      ],
    };
  }

  const SERVICE: PluginContributionMsg = {
    kind: "service", id: "p.service", name: "S", runtime: "node", entry: "service/s.mjs",
    methods: [{ name: "status", access: "read" }], scope: { min: "project", max: "session" },
  };

  function forwardRequest(over: Partial<PluginBridgeCallRequest> = {}): PluginBridgeCallRequest {
    // `sessionId: undefined` on purpose: `request()` defaults to the studio's session, and this
    // frame is project-scoped, so leaving it would fail the scope guard rather than exercise dispatch.
    return request({ ...FORWARD_IDENTITY, sessionId: undefined, nonce: `fwd-${String(Math.random())}`, method: "status", params: { a: 1 }, ...over });
  }

  it("routes a plugin.data method to the host's family and not to the plugin's own service", async () => {
    /*
      The family is host-owned: answered for a plugin that ships no client code, and never forwarded
      to the calling plugin's service, which must not be the thing answering a question about the
      host's data.

      The forward is made *reachable* rather than assumed absent: the plugin has a roster entry
      declaring a `service`, which is exactly the condition `forwardingRegistration` needs. Without
      that, `forwarded` would be unreachable for an unrelated reason and the assertion would prove
      nothing about which arm ran — the review's point, and a fair one.
    */
    setMachinePlugins("m", [{ manifest: serviceManifest("plugin.data.sessions.list"), enabled: true }]);
    const hostCall = vi.fn(async () => "service");
    setPluginHostRuntime({ ...stubRuntime(), call: hostCall });
    const family = vi.fn(() => ({ handler: () => "from the host" }));
    // The manifest must declare a data permission or the #1113 gate refuses before either arm runs,
    // which would prove nothing about *which* arm answered.
    const session = new PluginBridgeSession(FORWARD_IDENTITY, () => true, undefined, undefined, family, undefined, () => true);
    const answer = await session.handle(forwardRequest({ method: `${PLUGIN_DATA_PREFIX}sessions.list` }));
    // The family answered it, in its own words -- so the test establishes *which* arm produced the
    // answer rather than only that a result came back.
    expect((answer as { result?: unknown }).result).toBe("from the host");
    expect(family).toHaveBeenCalledTimes(1);
    expect(hostCall).not.toHaveBeenCalled();
    session.dispose();
  });

  it("refuses a data-prefixed name the family does not answer, rather than forwarding it", async () => {
    /*
      The namespace is **reserved**, and that is a decision rather than an accident of the lookup.
      A `plugin.data.*` name the host does not answer could have fallen through to the plugin's own
      service — the family returns `undefined` for it, so the forward is the next arm — and then a
      plugin would be answering a question about the host's data under a name that reads as the
      host's own. Refusing it keeps "answered by the host" and "answered by a plugin" distinguishable
      from the name alone, which is the only thing a reader of a frame's code has.

      The service is made reachable here (a roster entry declaring a method), so the refusal is the
      namespace rule rather than an absent forward.
    */
    setMachinePlugins("m", [{ manifest: serviceManifest("plugin.data.notOurs"), enabled: true }]);
    const hostCall = vi.fn(async () => "service");
    setPluginHostRuntime({ ...stubRuntime(), call: hostCall });
    const family = vi.fn(() => undefined);
    // Declares the permission, so what this case reaches is the *namespace* rule rather than the
    // #1113 gate — the two refusals are adjacent at dispatch and must not be confused for each other.
    const session = new PluginBridgeSession(FORWARD_IDENTITY, () => true, undefined, undefined, family, undefined, () => true);
    const answer = await session.handle(forwardRequest({ method: "plugin.data.notOurs" }));
    expect(answer).toMatchObject({ type: "cadre-plugin-bridge.error" });
    expect((answer as { message?: string }).message).toMatch(/no effect class is declared/);
    expect(family).toHaveBeenCalledTimes(1);
    // The plugin's own service was never asked.
    expect(hostCall).not.toHaveBeenCalled();
    session.dispose();
  });

  it("forwards an unregistered method as a plugin.call when the plugin declares a service, and refuses otherwise", async () => {
    const call = vi.fn(async () => ({ answered: true }));
    setPluginHostRuntime({ ...stubRuntime(), call });
    setMachinePlugins("m", [{ manifest: manifestWith(SERVICE), enabled: true }]);
    const session = new PluginBridgeSession(FORWARD_IDENTITY, () => true);

    const answered = await session.handle(forwardRequest({ method: "status", params: { a: 1 } }));
    expect(answered).toMatchObject({ type: "cadre-plugin-bridge.result", result: { answered: true } });
    expect(call).toHaveBeenCalledWith(expect.objectContaining({ pluginId: "p", contributionId: "p.editor" }), "status", { a: 1 });

    setMachinePlugins("m", [{ manifest: manifestWith(), enabled: true }]); // no service contribution
    const refused = await session.handle(forwardRequest({ method: "status" }));
    expect(refused).toMatchObject({ type: "cadre-plugin-bridge.error", message: 'no handler registered for "status"' });
    expect(call).toHaveBeenCalledTimes(1);
  });

  /*
    **The open family's arm, and the one hazard it exists to close.**

    `cadre-plugin-bridge.open` is host-owned, so it must answer for every plugin — including one that
    ships its own `service`. The service forward is the arm after it, and a forward routes a call to
    the *calling plugin's own* service: so a name the host owns reaching it would be a plugin
    answering on the host's behalf. These cases make the forward **reachable** rather than assume it
    absent — the roster entry declares a `service` and a method of exactly that name — which is the
    only way the assertion says anything about *which* arm ran.
  */
  it("answers cadre-plugin-bridge.open from the host, never from the plugin's own service", async () => {
    setMachinePlugins("m", [{ manifest: serviceManifest(PLUGIN_BRIDGE_OPEN_METHOD), enabled: true }]);
    const hostCall = vi.fn(async () => "service");
    setPluginHostRuntime({ ...stubRuntime(), call: hostCall });
    const opener = vi.fn(() => Promise.resolve("from the host"));
    const session = new PluginBridgeSession(FORWARD_IDENTITY, () => true, undefined, undefined, undefined,
      () => ({ effect: "read", handler: opener }));
    const answer = await session.handle(forwardRequest({ method: PLUGIN_BRIDGE_OPEN_METHOD }));
    // The host's opener answered it, in its own words -- so this establishes *which* arm produced
    // the answer rather than merely that a result came back.
    expect((answer as { result?: unknown }).result).toBe("from the host");
    expect(opener).toHaveBeenCalledTimes(1);
    expect(hostCall).not.toHaveBeenCalled();
    session.dispose();
  });

  it("refuses the open method when the host wired no opener, and never forwards it even with no arm at all", async () => {
    /*
      A host built without the opener must **refuse by name**, not fall through to the forward. The
      fall-through is the dangerous outcome: with a service declared the plugin answers its own open
      call, and the frame sees a success for a surface that never appeared.

      The second half is the one that matters, and it is asserted rather than assumed: a session with
      **no open arm at all** — a host that was never wired, or a future build that dropped it — must
      still refuse, because the reservation is on the namespace rather than on any plugin's
      behaviour. Without it this case forwarded to the plugin's own service, which is what the
      reservation exists to stop; that was observed before it was fixed, and this is the test that
      would go red if the guard were removed.
    */
    setMachinePlugins("m", [{ manifest: serviceManifest(PLUGIN_BRIDGE_OPEN_METHOD), enabled: true }]);
    const hostCall = vi.fn(async () => "service");
    setPluginHostRuntime({ ...stubRuntime(), call: hostCall });

    // No arm at all: the namespace reservation is the only thing standing between this call and
    // the plugin's own service, and it produces the "no handler registered" refusal.
    const unarmed = new PluginBridgeSession(FORWARD_IDENTITY, () => true);
    expect(await unarmed.handle(forwardRequest({ method: PLUGIN_BRIDGE_OPEN_METHOD })))
      .toMatchObject({ type: "cadre-plugin-bridge.error", message: `no handler registered for "${PLUGIN_BRIDGE_OPEN_METHOD}"` });

    // The arm a real un-openered host wires — `pluginBridgeOpenRegistration` over the empty
    // opener, *not* a stub returning `undefined`. The two are different answers and the difference
    // is the point: an arm that claimed the name and failed says so generically, where no arm says
    // "no handler registered". Using the real registration is what makes this case a statement
    // about production rather than about a stand-in.
    const wired = new PluginBridgeSession(FORWARD_IDENTITY, () => true, undefined, undefined, undefined,
      (request) => pluginBridgeOpenRegistration(request, { openReviewDiff: () => Promise.reject(new Error("opening a review is not wired in this build")) }));
    expect(await wired.handle(forwardRequest({ method: PLUGIN_BRIDGE_OPEN_METHOD })))
      .toMatchObject({ type: "cadre-plugin-bridge.error", message: PLUGIN_BRIDGE_GENERIC_FAILURE });

    // The plugin's own service was never asked, which is the property every case here is about.
    expect(hostCall).not.toHaveBeenCalled();
    unarmed.dispose();
    wired.dispose();
  });

  it("does not forward a reserved bridge name, but still forwards other unregistered methods", async () => {
    /*
      The reservation is a property of the **namespace**, so it must not swallow ordinary methods.
      `status` is a plugin's own and still reaches its service; a `cadre-plugin-bridge.*` name the
      host does not answer is refused. Both in one case, because the failure mode of a too-broad
      guard is exactly that it stops forwarding something it should.
    */
    setMachinePlugins("m", [{ manifest: serviceManifest("cadre-plugin-bridge.notOurs"), enabled: true }]);
    const hostCall = vi.fn(async () => "service");
    setPluginHostRuntime({ ...stubRuntime(), call: hostCall });
    const session = new PluginBridgeSession(FORWARD_IDENTITY, () => true);

    expect(await session.handle(forwardRequest({ method: "cadre-plugin-bridge.notOurs" })))
      .toMatchObject({ type: "cadre-plugin-bridge.error" });
    expect(hostCall).not.toHaveBeenCalled();
    // Native purchase tokens are host-owned: a frame cannot obtain or redeem one through its service.
    for (const method of [GEAR_ZERO_PURCHASE_QUOTE, GEAR_ZERO_PURCHASE_CONFIRM]) {
      expect(await session.handle(forwardRequest({method}))).toMatchObject({type:"cadre-plugin-bridge.error"});
    }
    expect(hostCall).not.toHaveBeenCalled();

    expect(await session.handle(forwardRequest({ method: "status" })))
      .toMatchObject({ type: "cadre-plugin-bridge.result", result: "service" });
    expect(hostCall).toHaveBeenCalledTimes(1);
    session.dispose();
  });

  it("does not let one plugin's registration answer another plugin's call", async () => {
    /*
      The registry key is `(pluginId, contributionId, method)`, so an entry is private to the plugin
      that made it — **and a registration is host code**, installed by a bridge module compiled for a
      specific package. A third-party plugin has no client code, so it cannot install one at all;
      what it *could* try is naming another plugin's id, which the key already refuses. This pins
      that: a handler registered for `q` answers `q`, and `p`'s identical call reaches the host's own
      arm instead.

      The service forward is made reachable for `p` so that "`p` did not reach `q`'s handler" is not
      an accident of there being no other arm to reach.
    */
    setMachinePlugins("m", [{ manifest: serviceManifest(PLUGIN_BRIDGE_OPEN_METHOD), enabled: true }]);
    const hostCall = vi.fn(async () => "service");
    setPluginHostRuntime({ ...stubRuntime(), call: hostCall });
    const theirs = vi.fn(() => "theirs");
    registerPluginBridgeMethod("q", "q.editor", PLUGIN_BRIDGE_OPEN_METHOD, { handler: theirs });
    const ours = vi.fn(() => "ours");
    const session = new PluginBridgeSession(FORWARD_IDENTITY, () => true, undefined, undefined, undefined,
      () => ({ effect: "read", handler: ours }));

    const answer = await session.handle(forwardRequest({ method: PLUGIN_BRIDGE_OPEN_METHOD }));
    // `p`'s call reached the host's arm, not `q`'s handler and not `p`'s own service.
    expect((answer as { result?: unknown }).result).toBe("ours");
    expect(ours).toHaveBeenCalledTimes(1);
    expect(theirs).not.toHaveBeenCalled();
    expect(hostCall).not.toHaveBeenCalled();
    session.dispose();
  });

  it("refuses when no roster has been read for the machine, and for a plugin the roster does not list", async () => {
    const call = vi.fn(async () => ({ answered: true }));
    setPluginHostRuntime({ ...stubRuntime(), call });
    const session = new PluginBridgeSession(FORWARD_IDENTITY, () => true);

    expect(await session.handle(forwardRequest())).toMatchObject({ type: "cadre-plugin-bridge.error", message: 'no handler registered for "status"' });
    setMachinePlugins("m", [{ manifest: { ...manifestWith(SERVICE), id: "someone-else" }, enabled: true }]);
    expect(await session.handle(forwardRequest())).toMatchObject({ type: "cadre-plugin-bridge.error", message: 'no handler registered for "status"' });
    expect(call).not.toHaveBeenCalled();
  });

  it("does not ask the daemon on behalf of a disabled plugin, service or not", async () => {
    const call = vi.fn(async () => ({ answered: true }));
    setPluginHostRuntime({ ...stubRuntime(), call });
    setMachinePlugins("m", [{ manifest: manifestWith(SERVICE), enabled: false }]);
    const session = new PluginBridgeSession(FORWARD_IDENTITY, () => true);

    expect(await session.handle(forwardRequest())).toMatchObject({ type: "cadre-plugin-bridge.error", message: 'no handler registered for "status"' });
    expect(call).not.toHaveBeenCalled();
  });

  it("lets a registered method win over the forward", async () => {
    const call = vi.fn(async () => ({ answered: "daemon" }));
    setPluginHostRuntime({ ...stubRuntime(), call });
    setMachinePlugins("m", [{ manifest: manifestWith(SERVICE), enabled: true }]);
    const handler = vi.fn(async () => ({ answered: "client" }));
    registerPluginBridgeMethod("p", "p.editor", "status", { handler });
    const session = new PluginBridgeSession(FORWARD_IDENTITY, () => true);

    const answered = await session.handle(forwardRequest());
    expect(answered).toMatchObject({ type: "cadre-plugin-bridge.result", result: { answered: "client" } });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(call).not.toHaveBeenCalled();
  });

  it("forwards the session's validated identity, not a value re-read from the request", async () => {
    const call = vi.fn<Parameters<PluginHostRuntime["call"]>, Promise<unknown>>(async () => null);
    setPluginHostRuntime({ ...stubRuntime(), call });
    setMachinePlugins("m", [{ manifest: manifestWith(SERVICE), enabled: true }]);
    const session = new PluginBridgeSession(FORWARD_IDENTITY, () => true);

    await session.handle(forwardRequest({ params: undefined }));
    expect(call).toHaveBeenCalledTimes(1);
    // The very object the session was constructed with -- the guard has already matched the
    // request's fields against it, and the daemon must see what was matched, never what was sent.
    expect(call.mock.calls[0]?.[0]).toBe(FORWARD_IDENTITY);
    expect(call.mock.calls[0]?.[1]).toBe("status");
    expect(call.mock.calls[0]?.[2]).toBeUndefined();
  });

  it("collapses a rejected forward to the generic failure, never the daemon's text", async () => {
    const call = vi.fn(async () => { throw new Error("read-only-role: token sk-secret at /home/x"); });
    setPluginHostRuntime({ ...stubRuntime(), call });
    setMachinePlugins("m", [{ manifest: manifestWith(SERVICE), enabled: true }]);
    const session = new PluginBridgeSession(FORWARD_IDENTITY, () => true);

    const outcome = await session.handle(forwardRequest());
    expect(outcome).toMatchObject({ type: "cadre-plugin-bridge.error", message: PLUGIN_BRIDGE_GENERIC_FAILURE });
    expect(JSON.stringify(outcome)).not.toContain("sk-secret");
    expect(JSON.stringify(outcome)).not.toContain("read-only-role");
  });

  it("is JSON-only: a forwarded request carrying bytes is refused before the daemon sees it", async () => {
    const call = vi.fn(async () => ({ answered: true }));
    setPluginHostRuntime({ ...stubRuntime(), call });
    setMachinePlugins("m", [{ manifest: manifestWith(SERVICE), enabled: true }]);
    const session = new PluginBridgeSession(FORWARD_IDENTITY, () => true);

    const outcome = await session.handle(forwardRequest({ bytes: bytes(8, 1) }));
    expect(outcome).toMatchObject({ type: "cadre-plugin-bridge.error", message: "binary input is not permitted or exceeds the method limit" });
    expect(call).not.toHaveBeenCalled();
  });
});

/**
 * The declared-permission gate on the data family (#1113): a manifest that declares no `data:*`
 * permission is refused every `plugin.data.*` method, whichever arm of the lookup would have
 * answered it.
 *
 * The finding this closes is the one case where the install screen's list was not merely
 * incomplete but *wrong*: a plugin showing no data chip read everything the family offers. The
 * cases below are written against the three arms separately, because "the gate is at dispatch" is
 * the whole claim and an arm that got past it would be the gate not existing.
 *
 * What is deliberately **not** asserted here is member-level enforcement: `data:git` alone still
 * reaches `plugin.data.sessions.*`. That residual is stated on `declaresDataPermission`, in
 * `docs/known-limitations.md`, and in the PR, and one case below pins it so a later change to it is
 * a decision rather than a drift.
 */
describe("PluginBridgeSession data-permission gate", () => {
  /** The family's own answer, so a case can tell the gate from the arm behind it. */
  const family = () => ({ handler: () => "from the host" });

  function requestData(over: Partial<PluginBridgeCallRequest> = {}): PluginBridgeCallRequest {
    return request({ method: "plugin.data.sessions.list", nonce: `data-${String(Math.random())}`, ...over });
  }

  it("refuses every member of the family when the manifest declares no data permission", async () => {
    for (const method of Object.keys(PLUGIN_DATA_EFFECTS)) {
      const handler = vi.fn(() => "from the host");
      const session = new PluginBridgeSession(IDENTITY, () => true, undefined, undefined, () => ({ handler }), undefined, () => false);
      const answer = await session.handle(requestData({ method }));
      expect(answer, method).toMatchObject({
        type: "cadre-plugin-bridge.error",
        message: PLUGIN_BRIDGE_DATA_PERMISSION_REFUSED,
      });
      // The handler never ran: the refusal is before the arm, not a discarded answer from it.
      expect(handler, method).not.toHaveBeenCalled();
      session.dispose();
    }
  });

  it("names the missing declaration, which is the refusal a plugin author can act on", async () => {
    // Every other refusal here is about the host's state -- the identity, the clock, the replay
    // window -- or collapses to `PLUGIN_BRIDGE_GENERIC_FAILURE` because a handler's text could carry
    // a token. This one is about the package's own manifest, which its author controls, and it
    // carries nothing the frame did not send. A sandboxed frame with no way to see the install
    // screen has nowhere else to learn it.
    const session = new PluginBridgeSession(IDENTITY, () => true, undefined, undefined, family, undefined, () => false);
    const answer = await session.handle(requestData());
    expect((answer as { message?: string }).message).toContain("data:sessions");
    expect((answer as { message?: string }).message).toContain("data:git");
    session.dispose();
  });

  it("admits the family on any one declared data permission, and does not check which", async () => {
    /*
      The residual, pinned rather than left to be rediscovered: `data:git` alone reaches
      `plugin.data.sessions.list`. This is **not** a gap this change leaves by accident — enforcing
      the members individually is the deferral the owner took (spec §5.3), and narrowing it here
      would be enforcement by the back door under a rule about the empty case. A later change to it
      should have to delete this case.
    */
    for (const permission of ["data:sessions", "data:git", "data:files"] as const) {
      // `declaresDataPermission` is what the host passes; the session reads only its answer, so the
      // case drives the same predicate the pane does.
      const session = new PluginBridgeSession(IDENTITY, () => true, undefined, undefined, family, undefined, () => declaresDataPermission([permission]));
      const answer = await session.handle(requestData({ method: "plugin.data.sessions.list" }));
      expect(answer, permission).toMatchObject({ type: "cadre-plugin-bridge.result", result: "from the host" });
      session.dispose();
    }
  });

  it("does not count `panel` alone, which is about rendering rather than reading", async () => {
    // `panel` carries no data reach of its own — `PluginPermission`'s own comment says so — so a
    // manifest declaring it and nothing else is refused exactly like one declaring nothing.
    expect(declaresDataPermission(["panel"])).toBe(false);
    const session = new PluginBridgeSession(IDENTITY, () => true, undefined, undefined, family, undefined, () => declaresDataPermission(["panel", "storage", "network", "downloads"]));
    expect(await session.handle(requestData())).toMatchObject({
      type: "cadre-plugin-bridge.error",
      message: PLUGIN_BRIDGE_DATA_PERMISSION_REFUSED,
    });
    session.dispose();
  });

  it("gates a registered handler too, so the registry arm is not a way past the rule", async () => {
    /*
      The obvious hole, and the reason the gate tests the *method the frame named* rather than
      "whichever arm the lookup chose": the registry is consulted first, so a check written beside
      the family fallback would leave a plugin's own registration as an ungated path to a family
      member. The frame cannot register one from inside its sandbox — the only registrations are
      client-side — but a bundled plugin superseding a member (the registry arm's stated purpose)
      must not be a quieter route to the same data, and a check that has to reason about which arm
      it is sitting behind will eventually reason wrongly.
    */
    const handler = vi.fn(() => "ours");
    registerPluginBridgeMethod(IDENTITY.pluginId, IDENTITY.contributionId, "plugin.data.sessions.list", { handler });
    const session = new PluginBridgeSession(IDENTITY, () => true, undefined, undefined, family, undefined, () => false);
    expect(await session.handle(requestData())).toMatchObject({
      type: "cadre-plugin-bridge.error",
      message: PLUGIN_BRIDGE_DATA_PERMISSION_REFUSED,
    });
    expect(handler).not.toHaveBeenCalled();
    session.dispose();
  });

  it("refuses the family when the host cannot answer the question at all", async () => {
    // Absent is a refusal and not an admission: a host that cannot say whether the manifest declared
    // a data permission must not answer "yes" on the plugin's behalf. This is what makes the
    // predicate's absence the safe direction rather than an oversight, and it is the state every
    // older wiring and every test harness that does not care about this rule is in.
    const session = new PluginBridgeSession(IDENTITY, () => true, undefined, undefined, family);
    expect(await session.handle(requestData())).toMatchObject({
      type: "cadre-plugin-bridge.error",
      message: PLUGIN_BRIDGE_DATA_PERMISSION_REFUSED,
    });
    session.dispose();
  });

  it("leaves every method outside the family alone", async () => {
    // The gate is the data family's, and `plugin.data.` is the whole of the namespace: a plugin that
    // declared nothing still reaches its own methods, which is the ordinary case for the bundled
    // plugins that ship a manifest with no data permission at all.
    registerGenerate(() => ({ ok: true }));
    const session = new PluginBridgeSession(IDENTITY, () => true, undefined, undefined, family, undefined, () => false);
    expect(await session.handle(request())).toMatchObject({ type: "cadre-plugin-bridge.result", result: { ok: true } });
    session.dispose();
  });

  it("reads the declaration live, so a roster write lands on the next call", async () => {
    // `canWrite`'s reason: a manifest re-read under an open frame must take effect on the next call
    // rather than on the next frame. The predicate is consulted per call, never captured.
    let declared = false;
    const asked: number[] = [];
    const session = new PluginBridgeSession(IDENTITY, () => true, undefined, undefined, family, undefined, () => { asked.push(1); return declared; });
    expect(await session.handle(requestData())).toMatchObject({ type: "cadre-plugin-bridge.error" });
    declared = true;
    expect(await session.handle(requestData())).toMatchObject({ type: "cadre-plugin-bridge.result", result: "from the host" });
    expect(asked).toHaveLength(2);
    session.dispose();
  });
});

describe("randomPluginInstanceId", () => {
  it("draws from a CSPRNG and is different every time", () => {
    const a = randomPluginInstanceId();
    const b = randomPluginInstanceId();
    expect(a).not.toBe(b);
    expect(a.length).toBeGreaterThan(8);
  });
});

describe("attachPluginBridge", () => {
  function fakeIframe(): HTMLIFrameElement {
    const iframe = document.createElement("iframe");
    document.body.appendChild(iframe);
    return iframe;
  }

  /**
   * jsdom's `postMessage` does not actually deliver a transferred `MessagePort` to the receiving
   * side's `message` event (`event.ports` comes back empty, confirmed empirically against this
   * repo's jsdom version) -- a jsdom limitation, not a fact about `attachPluginBridge`. So the
   * transfer is observed the way it actually happens in this module: by spying on `postMessage`
   * itself and reading the port straight out of the call it was handed to send, rather than trying
   * to receive it on the other side of a hop jsdom does not implement. The port object captured
   * this way is the **same real `MessagePort`** `channel.port2` was -- Node's `MessageChannel` ports
   * talk to each other directly and do not depend on jsdom's DOM event dispatch -- so everything
   */
  function capturePostedPort(iframe: HTMLIFrameElement): { port: Promise<MessagePort> } {
    const contentWindow = iframe.contentWindow!;
    const original = contentWindow.postMessage.bind(contentWindow);
    let resolvePort!: (port: MessagePort) => void;
    const port = new Promise<MessagePort>((resolve) => { resolvePort = resolve; });
    contentWindow.postMessage = ((data: unknown, origin: string, transfer?: Transferable[]) => {
      const sent = transfer?.[0];
      if (sent instanceof MessagePort) resolvePort(sent);
      return original(data, origin, transfer as never);
    }) as typeof contentWindow.postMessage;
    return { port };
  }

  it("transfers one port only to the first document, naming the pane's identity", () => {
    const iframe = fakeIframe();
    const contentWindow = iframe.contentWindow!;
    const posted: MessageEvent[] = [];
    const originalPostMessage = contentWindow.postMessage.bind(contentWindow);
    contentWindow.postMessage = ((...args: Parameters<typeof originalPostMessage>) => {
      posted.push({ data: args[0] } as MessageEvent);
      return originalPostMessage(...args);
    }) as typeof contentWindow.postMessage;

    const previousLanguage = document.documentElement.lang;
    document.documentElement.lang = "zh-CN";
    const host = attachPluginBridge(iframe, IDENTITY, () => true);
    expect(iframe.dataset.cadrePluginDocument).toBe("loading");
    iframe.dispatchEvent(new Event("load"));
    expect(iframe.dataset.cadrePluginDocument).toBe("loaded");

    document.documentElement.lang = previousLanguage;
    expect(posted).toHaveLength(1);
    expect(posted[0].data).toMatchObject({
      type: "cadre-plugin-bridge.init",
      locale: "zh-CN",
      pluginId: IDENTITY.pluginId,
      contributionId: IDENTITY.contributionId,
      instanceId: IDENTITY.instanceId,
      machineId: IDENTITY.machineId,
      sessionId: IDENTITY.sessionId,
    });

    // A second `load` may be a hostile self-navigation. The host cannot inspect an opaque
    // sandboxed document's origin, so it revokes the old document and never grants the new one.
    iframe.dispatchEvent(new Event("load"));
    expect(posted).toHaveLength(1);
    expect(iframe.dataset.cadrePluginDocument).toBe("revoked");
    host.dispose();
    document.body.removeChild(iframe);
  });

  it("accepts validated native panel content on the same instance port and returns row actions", async () => {
    const iframe = fakeIframe();
    const { port: posted } = capturePostedPort(iframe);
    const render = vi.fn();
    const host = attachPluginBridge(iframe, IDENTITY, () => false, { onPanelRender: render });
    iframe.dispatchEvent(new Event("load"));
    const port = await posted;
    const call = (nonce: string, params: unknown) => new Promise<unknown>((resolve) => {
      port.onmessage = (event) => resolve(event.data);
      port.postMessage(request({ nonce, method: "cadre-plugin-bridge.panel.render", params }));
    });
    const document = { version: 1, blocks: [{ kind: "section", id: "test", title: "Test", rows: [{ id: "one", text: "Row" }] }] };
    expect(await call("native-one", document)).toMatchObject({ type: "cadre-plugin-bridge.result" });
    expect(render).toHaveBeenCalledWith(document);
    expect(await call("native-two", { ...document, html: "<b>unsafe</b>" })).toMatchObject({ type: "cadre-plugin-bridge.error" });
    expect(render).toHaveBeenCalledTimes(1);
    const action = new Promise<unknown>((resolve) => { port.onmessage = (event) => resolve(event.data); });
    host.pushPanelAction!("refresh");
    expect(await action).toEqual({ type: "cadre-plugin-bridge.panel.action", id: "refresh" });
    expect(await call("native-clear", null)).toMatchObject({ type: "cadre-plugin-bridge.result", result: { rendered: false } });
    expect(render).toHaveBeenLastCalledWith(undefined);
    host.dispose();
    port.close();
    iframe.remove();
  });

  it("withdraws native content when the frame ends its channel, so no dead action stays drawn", async () => {
    const iframe = fakeIframe();
    const { port: posted } = capturePostedPort(iframe);
    const render = vi.fn();
    const host = attachPluginBridge(iframe, IDENTITY, () => false, { onPanelRender: render });
    iframe.dispatchEvent(new Event("load"));
    const port = await posted;
    const rendered = new Promise<unknown>((resolve) => { port.onmessage = (event) => resolve(event.data); });
    port.postMessage(request({ nonce: "native", method: "cadre-plugin-bridge.panel.render", params: { version: 1, blocks: [{ kind: "section", id: "s", title: "S", rows: [{ id: "r", text: "Row", action: { url: "https://example.com/" } }] }] } }));
    await rendered;
    expect(render).toHaveBeenLastCalledWith(expect.objectContaining({ version: 1 }));
    port.postMessage(request({ method: "cadre-plugin-bridge.end", nonce: "end" }));
    await vi.waitFor(() => expect(render).toHaveBeenLastCalledWith(undefined));
    host.dispose();
    port.close();
    iframe.remove();
  });

  it("refuses native panel rendering outside an opted-in panel host", async () => {
    const session = new PluginBridgeSession(IDENTITY, () => true);
    expect(await session.handle(request({ method: "cadre-plugin-bridge.panel.render", params: { version: 1, blocks: [] } }))).toMatchObject({ type: "cadre-plugin-bridge.error" });
    expect(await session.handle(request({ method: PLUGIN_PANEL_RESIZE, params: { height: 220 } }))).toMatchObject({ type: "cadre-plugin-bridge.error" });
    session.dispose();
  });

  it("clamps and forwards panel height reports from both the port and the loader, and clears on end (#1103)", async () => {
    const iframe = fakeIframe();
    const contentWindow = iframe.contentWindow!;
    const posted: unknown[] = [];
    let port: MessagePort | undefined;
    contentWindow.postMessage = ((data: unknown, _target?: unknown, transfer?: Transferable[]) => {
      posted.push(data);
      if (transfer?.[0]) port = transfer[0] as MessagePort;
    }) as typeof contentWindow.postMessage;

    const resize = vi.fn();
    const host = attachPluginBridge(iframe, IDENTITY, () => false, {
      document: '<html><body><script type="module">1</script></body></html>',
      onPanelResize: resize,
    });
    iframe.dispatchEvent(new Event("load"));
    expect(posted[0]).toEqual({
      type: PLUGIN_FRAME_DOCUMENT_MESSAGE,
      html: '<html><body><script type="module">1</script></body></html>',
      autoHeight: true,
    });

    // Finish the loader handshake so the channel and height listener are active.
    window.dispatchEvent(new MessageEvent("message", { source: contentWindow, data: { type: PLUGIN_FRAME_LOADED_MESSAGE } }));
    expect(port).toBeDefined();

    // Loader-reported height from the same contentWindow is clamped to [64, 600].
    window.dispatchEvent(new MessageEvent("message", { source: contentWindow, data: { type: PLUGIN_FRAME_HEIGHT_MESSAGE, height: 179.2 } }));
    expect(resize).toHaveBeenLastCalledWith(180);
    window.dispatchEvent(new MessageEvent("message", { source: contentWindow, data: { type: PLUGIN_FRAME_HEIGHT_MESSAGE, height: 9999 } }));
    expect(resize).toHaveBeenLastCalledWith(600);
    window.dispatchEvent(new MessageEvent("message", { source: contentWindow, data: { type: PLUGIN_FRAME_HEIGHT_MESSAGE, height: 12 } }));
    expect(resize).toHaveBeenLastCalledWith(64);

    // Another window cannot resize this section.
    window.dispatchEvent(new MessageEvent("message", { source: window, data: { type: PLUGIN_FRAME_HEIGHT_MESSAGE, height: 300 } }));
    expect(resize).toHaveBeenLastCalledWith(64);

    // Explicit bridge call over the authenticated port works and refuses invalid payloads.
    const call = (nonce: string, params: unknown) => new Promise<unknown>((resolve) => {
      port!.onmessage = (event) => resolve(event.data);
      port!.postMessage(request({ nonce, method: PLUGIN_PANEL_RESIZE, params }));
    });
    expect(await call("resize-ok", { height: 245 })).toMatchObject({ type: "cadre-plugin-bridge.result", result: { height: 245 } });
    expect(resize).toHaveBeenLastCalledWith(245);
    expect(await call("resize-bad", { height: -5 })).toMatchObject({ type: "cadre-plugin-bridge.error" });

    // Once a plugin explicitly calls panel.resize, subsequent automatic loader reports do not overwrite it.
    window.dispatchEvent(new MessageEvent("message", { source: contentWindow, data: { type: PLUGIN_FRAME_HEIGHT_MESSAGE, height: 120 } }));
    expect(resize).toHaveBeenLastCalledWith(245);

    // Ending the channel clears the height override.
    port!.postMessage(request({ method: "cadre-plugin-bridge.end", nonce: "end" }));
    await vi.waitFor(() => expect(resize).toHaveBeenLastCalledWith(undefined));
    host.dispose();
    port!.close();
    iframe.remove();
  });

  it("hands the frame the host's resolved design tokens, read from the document", () => {
    const iframe = fakeIframe();
    const contentWindow = iframe.contentWindow!;
    const posted: MessageEvent[] = [];
    const originalPostMessage = contentWindow.postMessage.bind(contentWindow);
    contentWindow.postMessage = ((...args: Parameters<typeof originalPostMessage>) => {
      posted.push({ data: args[0] } as MessageEvent);
      return originalPostMessage(...args);
    }) as typeof contentWindow.postMessage;

    // What `theme/apply.ts` writes: inline custom properties on the document element. A frame is an
    // opaque origin and cannot read one, so this is the only way it can be styled like the host.
    const root = document.documentElement;
    const previous = { background: root.style.getPropertyValue("--background"), radius: root.style.getPropertyValue("--radius") };
    root.style.setProperty("--background", "#123456");
    root.style.setProperty("--radius", "7px");

    try {
      const host = attachPluginBridge(iframe, IDENTITY, () => true);
      iframe.dispatchEvent(new Event("load"));

      const init = posted[0]!.data as { tokens?: { colors: Record<string, string>; shape: Record<string, string>; mode: string } };
      expect(init.tokens).toBeDefined();
      expect(init.tokens!.colors.background).toBe("#123456");
      expect(init.tokens!.shape.radius).toBe("7px");
      expect(["light", "dark"]).toContain(init.tokens!.mode);

      host.dispose();
    } finally {
      root.style.setProperty("--background", previous.background);
      root.style.setProperty("--radius", previous.radius);
      document.body.removeChild(iframe);
    }
  });

  it("pushes a token change to a live frame without rebuilding it", async () => {
    const iframe = fakeIframe();
    const { port } = capturePostedPort(iframe);
    const received: unknown[] = [];
    const host = attachPluginBridge(iframe, IDENTITY, () => true);
    iframe.dispatchEvent(new Event("load"));

    // Received on the *frame's* end, which is the only place that settles whether this reaches a
    // plugin at all -- `contentWindow.postMessage` is not the path a push takes.
    const framePort = await port;
    framePort.onmessage = (event: MessageEvent) => { received.push(event.data); };
    framePort.start();

    const root = document.documentElement;
    const previous = root.style.getPropertyValue("--background");
    root.style.setProperty("--background", "#abcdef");
    try {
      host.pushTokens();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({ type: "cadre-plugin-bridge.tokens" });
      // The re-read is the point: the value is the one the document has *now*, not the one `init`
      // carried to this frame when it was granted.
      expect((received[0] as { tokens: { colors: Record<string, string> } }).tokens.colors.background).toBe("#abcdef");

      // No second grant: the message rides the port the frame already holds, which is why it is a
      // separate kind rather than another `init`.
      expect(iframe.dataset.cadrePluginDocument).toBe("loaded");
    } finally {
      root.style.setProperty("--background", previous);
      host.dispose();
      document.body.removeChild(iframe);
    }
  });

  it("pushes a locale change to a live frame, so a frame does not have to be reopened", async () => {
    const iframe = fakeIframe();
    const { port } = capturePostedPort(iframe);
    const previousLanguage = document.documentElement.lang;
    document.documentElement.lang = "en";
    const host = attachPluginBridge(iframe, IDENTITY, () => true);
    iframe.dispatchEvent(new Event("load"));
    const framePort = await port;
    const received: unknown[] = [];
    framePort.onmessage = (event: MessageEvent) => { received.push(event.data); };
    framePort.start();

    document.documentElement.lang = "zh-CN";
    try {
      host.pushLocale();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(received).toEqual([{ type: "cadre-plugin-bridge.locale.changed", locale: "zh-CN" }]);
    } finally {
      document.documentElement.lang = previousLanguage;
      host.dispose();
      document.body.removeChild(iframe);
    }
  });

  it("drops a push once the channel is gone, rather than posting into nothing", () => {
    const iframe = fakeIframe();
    const contentWindow = iframe.contentWindow!;
    const posted: MessageEvent[] = [];
    const originalPostMessage = contentWindow.postMessage.bind(contentWindow);
    contentWindow.postMessage = ((...args: Parameters<typeof originalPostMessage>) => {
      posted.push({ data: args[0] } as MessageEvent);
      return originalPostMessage(...args);
    }) as typeof contentWindow.postMessage;

    // Before the grant there is no port to post on: a pane that reconciles on a theme change while
    // its frame is still loading must not throw.
    const host = attachPluginBridge(iframe, IDENTITY, () => true);
    expect(() => host.pushTokens()).not.toThrow();
    expect(() => host.pushLocale()).not.toThrow();
    iframe.dispatchEvent(new Event("load"));
    expect(posted).toHaveLength(1);

    // And after the document is revoked, the authority the port carried is gone with it.
    iframe.dispatchEvent(new Event("load"));
    expect(() => host.pushTokens()).not.toThrow();
    expect(posted).toHaveLength(1);

    host.dispose();
    document.body.removeChild(iframe);
  });

  it("revokes the channel on a later load and never grants the replacement document", async () => {
    registerPluginBridgeMethod("cadre.asset-studio", "cadre.asset-studio.editor", "generate", {
      handler: async () => ({ ok: true }),
    });
    const iframe = fakeIframe();
    const contentWindow = iframe.contentWindow!;
    const ports: MessagePort[] = [];
    const original = contentWindow.postMessage.bind(contentWindow);
    contentWindow.postMessage = ((data: unknown, origin: string, transfer?: Transferable[]) => {
      const sent = transfer?.[0];
      if (sent instanceof MessagePort) ports.push(sent);
      return original(data, origin, transfer as never);
    }) as typeof contentWindow.postMessage;

    const host = attachPluginBridge(iframe, IDENTITY, () => true);
    iframe.dispatchEvent(new Event("load"));
    expect(ports).toHaveLength(1);
    // Registered before the reload, and on the *iframe's* end of the first channel: a `close`
    // there is the only outside-visible proof the host actually closed its own end, as opposed to
    // merely disposing the session and leaving a live port dangling on a dead document.
    const firstChannelClosed = new Promise<void>((resolve) => {
      ports[0].addEventListener("close", () => resolve());
    });
    ports[0].start();

    iframe.dispatchEvent(new Event("load"));
    expect(ports).toHaveLength(1);
    await firstChannelClosed;

    // The port the previous document held is closed, and there is no second port an untrusted
    // replacement document could spend.
    let stale = false;
    ports[0].onmessage = () => { stale = true; };
    ports[0].postMessage(request({ nonce: "n-stale" }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stale).toBe(false);

    host.dispose();
    document.body.removeChild(iframe);
  });

  it("tells its owner once, after the grant is gone, when a later load revokes the document", () => {
    const iframe = fakeIframe();
    const contentWindow = iframe.contentWindow!;
    const ports: MessagePort[] = [];
    const original = contentWindow.postMessage.bind(contentWindow);
    contentWindow.postMessage = ((data: unknown, origin: string, transfer?: Transferable[]) => {
      const sent = transfer?.[0];
      if (sent instanceof MessagePort) ports.push(sent);
      return original(data, origin, transfer as never);
    }) as typeof contentWindow.postMessage;
    const seen: string[] = [];
    const host = attachPluginBridge(iframe, IDENTITY, () => true, {
      // Observed from inside the callback: the dataset already says revoked and no second port
      // has been posted, so an owner that rebuilds here cannot race a grant to the old document.
      onRevoked: () => seen.push(`${iframe.dataset.cadrePluginDocument}:${ports.length}`),
    });

    iframe.dispatchEvent(new Event("load"));
    expect(seen).toEqual([]);
    iframe.dispatchEvent(new Event("load"));
    expect(seen).toEqual(["revoked:1"]);
    // A third load is not news: the owner heard, and declined or already replaced this element.
    iframe.dispatchEvent(new Event("load"));
    expect(seen).toEqual(["revoked:1"]);
    expect(ports).toHaveLength(1);

    host.dispose();
    // Nor is anything after dispose.
    iframe.dispatchEvent(new Event("load"));
    expect(seen).toEqual(["revoked:1"]);
    document.body.removeChild(iframe);
  });

  /*
    With a `document`, the frame's own `srcdoc` is the loader (`plugins/frameLoader.ts`): the first
    `load` is the loader's, the plugin's document is posted across, and the port is granted only once
    the loader says the document ran. These simulate the loader's half by dispatching its `loaded`
    on this window with the frame's `contentWindow` as `source`, which is what a real one looks like.
  */
  describe("with a document for the loader", () => {
    const DOCUMENT = '<html><body><script type="module">connect()</script></body></html>';

    function recordPosts(iframe: HTMLIFrameElement): { data: unknown; transfer: Transferable[] | undefined }[] {
      const contentWindow = iframe.contentWindow!;
      const posted: { data: unknown; transfer: Transferable[] | undefined }[] = [];
      const original = contentWindow.postMessage.bind(contentWindow);
      contentWindow.postMessage = ((data: unknown, origin: string, transfer?: Transferable[]) => {
        posted.push({ data, transfer });
        return original(data, origin, transfer as never);
      }) as typeof contentWindow.postMessage;
      return posted;
    }

    function loaderSays(iframe: HTMLIFrameElement, data: unknown, source: Window | null = iframe.contentWindow): void {
      window.dispatchEvent(new MessageEvent("message", { data, source: source as Window }));
    }

    it("posts the document on the first load and grants nothing until the loader answers loaded", () => {
      const iframe = fakeIframe();
      const posted = recordPosts(iframe);
      const blocked = vi.fn();
      const host = attachPluginBridge(iframe, IDENTITY, () => true, { document: DOCUMENT, onBlocked: blocked });
      iframe.dispatchEvent(new Event("load"));

      expect(posted).toHaveLength(1);
      expect(posted[0].data).toEqual({ type: PLUGIN_FRAME_DOCUMENT_MESSAGE, html: DOCUMENT });
      expect(posted[0].transfer).toBeUndefined();
      // Not loaded yet: the loader has the document but has not said it ran.
      expect(iframe.dataset.cadrePluginDocument).toBe("loading");

      loaderSays(iframe, { type: PLUGIN_FRAME_LOADED_MESSAGE });
      expect(posted).toHaveLength(2);
      expect(posted[1].data).toMatchObject({ type: "cadre-plugin-bridge.init", instanceId: IDENTITY.instanceId });
      expect(posted[1].transfer).toHaveLength(1);
      expect(posted[1].transfer![0]).toBeInstanceOf(MessagePort);
      expect(iframe.dataset.cadrePluginDocument).toBe("loaded");
      expect(blocked).not.toHaveBeenCalled();

      // A second `loaded` is not a second grant.
      loaderSays(iframe, { type: PLUGIN_FRAME_LOADED_MESSAGE });
      expect(posted).toHaveLength(2);
      host.dispose();
      document.body.removeChild(iframe);
    });

    it("blocks with the fixed sentence, never the loader's text, when the document failed to run", () => {
      const iframe = fakeIframe();
      const posted = recordPosts(iframe);
      const blocked = vi.fn();
      const host = attachPluginBridge(iframe, IDENTITY, () => true, { document: DOCUMENT, onBlocked: blocked });
      iframe.dispatchEvent(new Event("load"));
      loaderSays(iframe, { type: PLUGIN_FRAME_LOADED_MESSAGE, error: "TypeError: secret /home/me/token was refused" });

      expect(blocked).toHaveBeenCalledTimes(1);
      expect(blocked).toHaveBeenCalledWith(PLUGIN_BRIDGE_DOCUMENT_FAILED);
      expect(blocked.mock.calls[0][0]).not.toContain("token");
      expect(posted).toHaveLength(1); // the document; no init, no port
      expect(iframe.dataset.cadrePluginDocument).toBe("loading");
      // Too late to change its mind.
      loaderSays(iframe, { type: PLUGIN_FRAME_LOADED_MESSAGE });
      expect(posted).toHaveLength(1);
      host.dispose();
      document.body.removeChild(iframe);
    });

    it("blocks when the loader says nothing within the timeout, and grants nothing after it", () => {
      vi.useFakeTimers();
      try {
        const iframe = fakeIframe();
        const posted = recordPosts(iframe);
        const blocked = vi.fn();
        const host = attachPluginBridge(iframe, IDENTITY, () => true, { document: DOCUMENT, onBlocked: blocked });
        iframe.dispatchEvent(new Event("load"));
        vi.advanceTimersByTime(PLUGIN_BRIDGE_LOADED_TIMEOUT_MS - 1);
        expect(blocked).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(blocked).toHaveBeenCalledWith(PLUGIN_BRIDGE_DOCUMENT_TIMED_OUT);
        // A `loaded` arriving after the deadline is refused: the frame was marked blocked.
        loaderSays(iframe, { type: PLUGIN_FRAME_LOADED_MESSAGE });
        expect(posted).toHaveLength(1);
        host.dispose();
        document.body.removeChild(iframe);
      } finally {
        vi.useRealTimers();
      }
    });

    it("ignores a loaded whose source is not this frame's window, and one of another type", () => {
      const iframe = fakeIframe();
      const other = fakeIframe();
      const posted = recordPosts(iframe);
      const blocked = vi.fn();
      const host = attachPluginBridge(iframe, IDENTITY, () => true, { document: DOCUMENT, onBlocked: blocked });
      iframe.dispatchEvent(new Event("load"));
      loaderSays(iframe, { type: PLUGIN_FRAME_LOADED_MESSAGE }, other.contentWindow);
      loaderSays(iframe, { type: PLUGIN_FRAME_LOADED_MESSAGE }, null);
      loaderSays(iframe, { type: "cadre-plugin-bridge.something-else" });
      loaderSays(iframe, "loaded");
      expect(posted).toHaveLength(1);
      expect(blocked).not.toHaveBeenCalled();
      loaderSays(iframe, { type: PLUGIN_FRAME_LOADED_MESSAGE });
      expect(posted).toHaveLength(2);
      host.dispose();
      document.body.removeChild(iframe);
      document.body.removeChild(other);
    });

    it("stops listening on dispose, and a later load still revokes a frame that never got its port", () => {
      vi.useFakeTimers();
      try {
        const iframe = fakeIframe();
        const posted = recordPosts(iframe);
        const blocked = vi.fn();
        const revoked = vi.fn();
        const host = attachPluginBridge(iframe, IDENTITY, () => true, { document: DOCUMENT, onBlocked: blocked, onRevoked: revoked });
        iframe.dispatchEvent(new Event("load"));
        // The loader reloaded (or navigated) before answering: revoked, the wait is over, no grant.
        iframe.dispatchEvent(new Event("load"));
        expect(revoked).toHaveBeenCalledTimes(1);
        expect(iframe.dataset.cadrePluginDocument).toBe("revoked");
        loaderSays(iframe, { type: PLUGIN_FRAME_LOADED_MESSAGE });
        vi.advanceTimersByTime(PLUGIN_BRIDGE_LOADED_TIMEOUT_MS);
        expect(posted).toHaveLength(1);
        expect(blocked).not.toHaveBeenCalled();
        host.dispose();
        document.body.removeChild(iframe);

        const second = fakeIframe();
        const secondPosted = recordPosts(second);
        const secondBlocked = vi.fn();
        const secondHost = attachPluginBridge(second, IDENTITY, () => true, { document: DOCUMENT, onBlocked: secondBlocked });
        second.dispatchEvent(new Event("load"));
        secondHost.dispose();
        loaderSays(second, { type: PLUGIN_FRAME_LOADED_MESSAGE });
        vi.advanceTimersByTime(PLUGIN_BRIDGE_LOADED_TIMEOUT_MS);
        expect(secondPosted).toHaveLength(1);
        expect(secondBlocked).not.toHaveBeenCalled();
        document.body.removeChild(second);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("routes a request that arrives on the transferred port through the session", async () => {
    registerPluginBridgeMethod("cadre.asset-studio", "cadre.asset-studio.editor", "generate", {
      handler: async () => ({ ok: true }),
    });
    const iframe = fakeIframe();
    const { port: gotPort } = capturePostedPort(iframe);
    const host = attachPluginBridge(iframe, IDENTITY, () => true);
    iframe.dispatchEvent(new Event("load"));
    const iframeSidePort = await gotPort;

    const reply = new Promise<unknown>((resolve) => {
      iframeSidePort.onmessage = (event) => resolve(event.data);
    });
    iframeSidePort.start();
    iframeSidePort.postMessage(request());

    await expect(reply).resolves.toMatchObject({ type: "cadre-plugin-bridge.result", result: { ok: true } });
    host.dispose();
    document.body.removeChild(iframe);
  });

  /**
   * Point the global `ArrayBuffer` at the realm a real `MessagePort` deserializes into here.
   *
   * Under vitest's jsdom, a transferred buffer arrives carrying **Node's** `ArrayBuffer.prototype`
   * while this file's `ArrayBuffer` is the window's, so `isBlobFrame`'s `instanceof` -- correct in
   * the app, where structured deserialization targets this page's own realm -- reads false. This
   * aligns the two so the port path can be exercised end to end; it is a fix for the harness, and
   * the check it lets through is the same one the app applies. `Buffer` is Node's own global, so
   * its buffer's constructor is exactly the intrinsic the port delivers.
   */
  function alignArrayBufferRealm(): void {
    vi.stubGlobal("ArrayBuffer", Buffer.alloc(1).buffer.constructor);
  }

  /** Every port the host transferred, newest last -- one per `load`. */
  function collectPorts(iframe: HTMLIFrameElement): MessagePort[] {
    const contentWindow = iframe.contentWindow!;
    const ports: MessagePort[] = [];
    const original = contentWindow.postMessage.bind(contentWindow);
    contentWindow.postMessage = ((data: unknown, origin: string, transfer?: Transferable[]) => {
      const sent = transfer?.[0];
      if (sent instanceof MessagePort) ports.push(sent);
      return original(data, origin, transfer as never);
    }) as typeof contentWindow.postMessage;
    return ports;
  }

  /** One request out, the next message back. The frame side's whole protocol, for one exchange. */
  async function exchange(port: MessagePort, message: unknown, transfer: Transferable[] = []): Promise<unknown> {
    const reply = new Promise<unknown>((resolve) => { port.onmessage = (event) => resolve(event.data); });
    port.postMessage(message, transfer);
    return reply;
  }

  it.each([0, 100])("drains an already-posted snapshot before rebuilding after %d ms of blocked layout work", async (blockedMs) => {
    alignArrayBufferRealm();
    const retained: number[][] = [], ordinary = vi.fn(() => true), write = vi.fn(() => true);
    const cleanup = vi.fn();
    registerPluginBridgeMethod(IDENTITY.pluginId, IDENTITY.contributionId, "snapshot", {
      inputBytesLimit: 8, retainOnReload: true,
      handler: (_params, _identity, context) => { retained.push([...context.bytes!]); return true; },
    });
    registerPluginBridgeMethod(IDENTITY.pluginId, IDENTITY.contributionId, "ordinary", { handler: ordinary });
    registerPluginBridgeMethod(IDENTITY.pluginId, IDENTITY.contributionId, "write", { inputBytesLimit: 8, retainOnReload: true, requiresWrite: true, handler: write });
    registerPluginBridgeMethod(IDENTITY.pluginId, IDENTITY.contributionId, "warmup", { handler: (_params, _identity, context) => { context.registerCleanup(cleanup); return true; } });
    const iframe = fakeIframe(), ports = collectPorts(iframe);
    let atRebuild: number[][] = [];
    let rebuilt!: () => void;
    const rebuilding = new Promise<void>((resolve) => { rebuilt = resolve; });
    const host = attachPluginBridge(iframe, IDENTITY, () => true, { onRevoked: () => { atRebuild = retained.slice(); rebuilt(); } });
    iframe.dispatchEvent(new Event("load"));
    const port = ports[0]!;
    port.start();
    await exchange(port, request({ method: "warmup", nonce: "warmup" }));
    const replied = vi.fn(); port.onmessage = replied;
    const buffer = bytes(4, 7);
    port.postMessage(request({ method: "snapshot", bytes: buffer }), [buffer]);
    port.postMessage(request({ method: "ordinary", nonce: "ordinary" }));
    port.postMessage(request({ method: "write", nonce: "write", bytes: bytes(4, 1) }));
    port.postMessage(request({ method: "snapshot", nonce: "forged", sessionId: "another-session", bytes: bytes(4, 1) }));
    port.postMessage(request({ method: "snapshot", nonce: "oversize", bytes: bytes(9, 1) }));
    port.postMessage(request({ method: "snapshot", bytes: bytes(4, 1) })); // replay
    port.postMessage(request({ method: "cadre-plugin-bridge.end", nonce: "forged-end", instanceId: "another-frame" }));
    port.postMessage(request({ method: "cadre-plugin-bridge.end", nonce: "document-end" }));
    port.postMessage(request({ method: "snapshot", nonce: "after-end", bytes: bytes(4, 9) }));
    // Synchronous load happens before the real MessageChannel dispatches its first queued event.
    iframe.dispatchEvent(new Event("load"));
    const busyUntil = performance.now() + blockedMs;
    while (performance.now() < busyUntil) { /* Workbench layout can occupy this same task. */ }
    expect(cleanup).toHaveBeenCalledOnce();
    await rebuilding;
    expect(atRebuild).toEqual([[7, 7, 7, 7]]);
    expect(ordinary).not.toHaveBeenCalled(); expect(write).not.toHaveBeenCalled();
    expect(replied).not.toHaveBeenCalled();
    expect(ports).toHaveLength(1);
    host.dispose(); port.close(); iframe.remove();
  });

  it("closes immediately on owner disposal even while a reload is draining local snapshots", async () => {
    alignArrayBufferRealm();
    const retained = vi.fn(), rebuilt = vi.fn();
    registerPluginBridgeMethod(IDENTITY.pluginId, IDENTITY.contributionId, "snapshot", { inputBytesLimit: 8, retainOnReload: true, handler: retained });
    const iframe = fakeIframe(), ports = collectPorts(iframe);
    const host = attachPluginBridge(iframe, IDENTITY, () => true, { onRevoked: rebuilt });
    iframe.dispatchEvent(new Event("load"));
    const port = ports[0]!; port.start();
    const closed = new Promise<void>((resolve) => port.addEventListener("close", () => resolve(), { once: true }));
    const buffer = bytes(4, 7);
    port.postMessage(request({ method: "snapshot", bytes: buffer }), [buffer]);
    iframe.dispatchEvent(new Event("load"));
    host.dispose(); // This is the explicit plugin-disable path.
    await closed;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(retained).not.toHaveBeenCalled();
    expect(rebuilt).not.toHaveBeenCalled();
    port.close(); iframe.remove();
  });

  it("warns on a missing fence without discarding a late snapshot or declaring recovery complete", async () => {
    alignArrayBufferRealm();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const retained = vi.fn(), blocked = vi.fn();
    registerPluginBridgeMethod(IDENTITY.pluginId, IDENTITY.contributionId, "snapshot", { inputBytesLimit: 8, retainOnReload: true, handler: retained });
    const iframe = fakeIframe(), ports = collectPorts(iframe);
    let rebuilt!: () => void;
    const rebuilding = new Promise<void>((resolve) => { rebuilt = resolve; });
    const onRevoked = vi.fn(rebuilt);
    const host = attachPluginBridge(iframe, IDENTITY, () => true, { onRevoked, onReloadBlocked: blocked });
    iframe.dispatchEvent(new Event("load"));
    iframe.dispatchEvent(new Event("load"));
    vi.advanceTimersByTime(2500);
    expect(blocked).toHaveBeenCalledOnce();
    expect(onRevoked).not.toHaveBeenCalled();
    ports[0]!.postMessage(request({ method: "snapshot", bytes: bytes(4, 7) }));
    ports[0]!.postMessage(request({ method: "cadre-plugin-bridge.end", nonce: "late-end" }));
    await rebuilding;
    expect(retained).toHaveBeenCalledOnce();
    expect(onRevoked).toHaveBeenCalledOnce();
    host.dispose(); ports[0]!.close(); iframe.remove(); vi.useRealTimers();
  });

  it("never gives a mutating or nonbinary registration a reload drain", () => {
    registerPluginBridgeMethod(IDENTITY.pluginId, IDENTITY.contributionId, "write", { inputBytesLimit: 8, retainOnReload: true, requiresWrite: true, handler: vi.fn() });
    registerPluginBridgeMethod(IDENTITY.pluginId, IDENTITY.contributionId, "ordinary", { retainOnReload: true, handler: vi.fn() });
    const iframe = fakeIframe(), rebuilt = vi.fn();
    const host = attachPluginBridge(iframe, IDENTITY, () => true, { onRevoked: rebuilt });
    iframe.dispatchEvent(new Event("load"));
    iframe.dispatchEvent(new Event("load"));
    expect(rebuilt).toHaveBeenCalledOnce();
    host.dispose(); iframe.remove();
  });

  it("carries a blob frame over the transferred port and acks it there", async () => {
    alignArrayBufferRealm();
    const { taken } = registerConsume();
    const iframe = fakeIframe();
    const ports = collectPorts(iframe);
    const host = attachPluginBridge(iframe, IDENTITY, () => true);
    iframe.dispatchEvent(new Event("load"));
    const port = ports[0]!;
    port.start();

    const chunk = bytes(4, 3);
    const ack = await exchange(port, blobFrame({ chunk }), [chunk]);
    expect(ack).toMatchObject({ type: "cadre-plugin-bridge.blob.ack", blobId: BLOB_ID, received: 4, complete: true });
    // Answered synchronously by the session, and on the same port the frame sent it down -- the
    // frame side needs the acknowledgement before it sends the next chunk.
    const result = await exchange(port, consumeRequest());
    expect(result).toMatchObject({ type: "cadre-plugin-bridge.result", result: { length: 4 } });
    expect(taken).toEqual([[3, 3, 3, 3]]);

    host.dispose();
    document.body.removeChild(iframe);
  });

  it("invalidates staged blobs and grants no new channel after a later document loads", async () => {
    alignArrayBufferRealm();
    registerConsume();
    const iframe = fakeIframe();
    const ports = collectPorts(iframe);
    const host = attachPluginBridge(iframe, IDENTITY, () => true);
    iframe.dispatchEvent(new Event("load"));
    const first = ports[0]!;
    first.start();

    const lost = bytes(6, 2);
    expect(await exchange(first, blobFrame({ blobId: "b-lost", chunk: lost }), [lost])).toMatchObject({
      type: "cadre-plugin-bridge.blob.ack",
      received: 6,
      complete: true,
    });

    iframe.dispatchEvent(new Event("load"));
    expect(ports).toHaveLength(1);
    let replied = false;
    first.onmessage = () => { replied = true; };
    first.postMessage(consumeRequest({ params: { blobId: "b-lost" } }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(replied).toBe(false);

    host.dispose();
    document.body.removeChild(iframe);
  });

  it("reads the write predicate live on the channel it already handed over", async () => {
    registerPluginBridgeMethod("cadre.asset-studio", "cadre.asset-studio.editor", "generate", {
      handler: async () => ({ ok: true }),
      requiresWrite: true,
    });
    let canWrite = false;
    const iframe = fakeIframe();
    const { port: gotPort } = capturePostedPort(iframe);
    const host = attachPluginBridge(iframe, IDENTITY, () => canWrite);
    iframe.dispatchEvent(new Event("load"));
    const port = await gotPort;
    port.start();

    expect(await exchange(port, request({ nonce: "n-observer" }))).toMatchObject({
      type: "cadre-plugin-bridge.error",
      message: expect.stringContaining("read-only"),
    });

    // The grant arrives as a `presence` event, not as a reload: same iframe, same channel, same
    // session, and the next call is served. A boolean captured at load could not do this.
    canWrite = true;
    expect(await exchange(port, request({ nonce: "n-collaborator" }))).toMatchObject({
      type: "cadre-plugin-bridge.result",
      result: { ok: true },
    });

    host.dispose();
    document.body.removeChild(iframe);
  });

  it("stops answering once disposed, even if a message still arrives on the port", async () => {
    registerPluginBridgeMethod("cadre.asset-studio", "cadre.asset-studio.editor", "generate", { handler: async () => "x" });
    const iframe = fakeIframe();
    const { port: gotPort } = capturePostedPort(iframe);
    const host = attachPluginBridge(iframe, IDENTITY, () => true);
    iframe.dispatchEvent(new Event("load"));
    const iframeSidePort = await gotPort;
    iframeSidePort.start();

    host.dispose();
    let replied = false;
    iframeSidePort.onmessage = () => { replied = true; };
    iframeSidePort.postMessage(request());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(replied).toBe(false);
    document.body.removeChild(iframe);
  });
});

it("binds a project-only call and blob to the exact directory and connection", async () => {
  const identity = { ...IDENTITY, sessionId: undefined, workspacePath: "/game", contextId: "relay-a" };
  const handler = vi.fn(() => "project-result");
  registerGenerate(handler);
  const session = new PluginBridgeSession(identity, () => true);
  expect(await session.handle(request({ ...identity }))).toMatchObject({ type: "cadre-plugin-bridge.result", workspacePath: "/game", contextId: "relay-a", result: "project-result" });
  for (const changed of [{ workspacePath: "/other" }, { contextId: "relay-b" }, { sessionId: "forged" }]) {
    expect(await session.handle(request({ ...identity, ...changed, nonce: JSON.stringify(changed) }))).not.toMatchObject({ type: "cadre-plugin-bridge.result" });
    expect(session.handleBlob(blobFrame({ ...identity, ...changed }))).not.toMatchObject({ type: "cadre-plugin-bridge.blob.ack" });
  }
  expect(handler).toHaveBeenCalledTimes(1);
  session.dispose();
});


/**
 * The delegation rule (D4) and the `plugin.data.*` family's dispatch arm.
 *
 * Both are properties of the *dispatch*, not of any handler, so both are tested on a bare session
 * with no iframe: the question is what the bridge does with a call, and a real port would only add
 * a way for the test to be flaky.
 */
describe("the effect class and the data family", () => {
  /**
   * The data-permission predicate every case here needs to get *past* the #1113 gate.
   *
   * This block is about the effect rule and the family's dispatch arm, both of which sit **behind**
   * the declared-permission gate — so a case that left the predicate out would be refused before
   * reaching what it is testing, and would fail for a reason that has nothing to do with its
   * subject. Declaring the permission here is what keeps each case about its own rule; the gate
   * itself is tested in its own block above, including the absent case.
   */
  const declaresData = (): boolean => true;

  it("refuses a data method whose class the host cannot name", async () => {
    /*
      An unclassified `plugin.data.*` method is refused rather than defaulted, and this is the case
      the whole rule rests on: the service forward builds a registration with no `effect` at all, so
      a default of "read" here would be the hole a third-party plugin reaches an ungestured effect
      through. A *plugin-registered* method is allowed to default — it is host-written code.
    */
    const handler = vi.fn(() => "ok");
    registerPluginBridgeMethod(IDENTITY.pluginId, IDENTITY.contributionId, "plugin.data.unknown", { handler });
    const session = new PluginBridgeSession(IDENTITY, () => true, undefined, undefined, undefined, undefined, declaresData);
    const answer = await session.handle(request({ method: "plugin.data.unknown" }));
    expect(answer?.type).toBe("cadre-plugin-bridge.error");
    // The *namespace* rule, named: with the declaration satisfied this case must reach the effect
    // check rather than stop at the #1113 gate, or it would be asserting nothing about the effect
    // rule it is named for.
    expect((answer as { message?: string }).message).toMatch(/no effect class is declared/);
    expect(handler).not.toHaveBeenCalled();
    session.dispose();
  });

  it("does not run a confirm-class handler until the person answers, and refuses on no", async () => {
    const handler = vi.fn(() => "typed");
    registerPluginBridgeMethod(IDENTITY.pluginId, IDENTITY.contributionId, "plugin.data.gated", { handler, effect: "confirm" });
    const surface = vi.fn();
    const session = new PluginBridgeSession(IDENTITY, () => true, undefined, surface, () => ({ handler, effect: "confirm" }), undefined, declaresData);
    const answer = session.handle(request({ method: "plugin.data.gated" }));
    // Raised, and nothing has run: the question is the gate, not a log line beside it.
    expect(surface).toHaveBeenCalledTimes(1);
    expect(handler).not.toHaveBeenCalled();
    // Declining is an ordinary outcome, and the frame learns only that it produced no answer.
    surface.mock.calls[0]![1].dispatchEvent(new Event("abort"));
    expect((await answer)?.type).toBe("cadre-plugin-bridge.error");
    expect(handler).not.toHaveBeenCalled();
    session.dispose();
  });

  it("runs the handler once the surface answers yes", async () => {
    const handler = vi.fn(() => "typed");
    registerPluginBridgeMethod(IDENTITY.pluginId, IDENTITY.contributionId, "plugin.data.gated", { handler, effect: "confirm" });
    let resolveConfirm: ((granted: boolean) => void) | undefined;
    const surface = vi.fn(() => new Promise<boolean>((resolve) => { resolveConfirm = resolve; }));
    const session = new PluginBridgeSession(IDENTITY, () => true, undefined, surface, () => ({ handler, effect: "confirm" }), undefined, declaresData);
    const answer = session.handle(request({ method: "plugin.data.gated" }));
    expect(handler).not.toHaveBeenCalled();
    resolveConfirm!(true);
    expect((await answer)?.type).toBe("cadre-plugin-bridge.result");
    expect(handler).toHaveBeenCalledTimes(1);
    session.dispose();
  });

  it("refuses every confirm-class method when the host has no surface to draw on at all", async () => {
    // A build that cannot draw the gesture must not run the effect. Silent execution is the defect
    // the rule exists to prevent, so a missing surface is a refusal rather than a pass-through.
    const handler = vi.fn(() => "typed");
    registerPluginBridgeMethod(IDENTITY.pluginId, IDENTITY.contributionId, "plugin.data.gated", { handler, effect: "confirm" });
    // The registration is present and the declaration is satisfied, so what refuses here is the
    // *absent surface* and not the #1113 gate or the lookup — the check this case is named for.
    const session = new PluginBridgeSession(IDENTITY, () => true, undefined, undefined, () => ({ handler, effect: "confirm" }), undefined, declaresData);
    expect((await session.handle(request({ method: "plugin.data.gated" })))?.type).toBe("cadre-plugin-bridge.error");
    expect(handler).not.toHaveBeenCalled();
    session.dispose();
  });

  it("harvests a truthy answer as a refusal, since a permission is granted by a person and not by a value", async () => {
    const handler = vi.fn(() => "typed");
    registerPluginBridgeMethod(IDENTITY.pluginId, IDENTITY.contributionId, "plugin.data.gated", { handler, effect: "confirm" });
    const session = new PluginBridgeSession(IDENTITY, () => true, undefined, () => "yes" as never, () => ({ handler, effect: "confirm" }), undefined, declaresData);
    expect((await session.handle(request({ method: "plugin.data.gated" })))?.type).toBe("cadre-plugin-bridge.error");
    expect(handler).not.toHaveBeenCalled();
    session.dispose();
  });

  it("does not run a pending handler when its frame is torn down while the question is open", async () => {
    /*
      The case the design calls out and the one that actually happens: a person walks away from the
      dialog and the pane closes underneath it. The abort is what stops the handler running at all --
      checking `disposed` after the await would only discard the *answer*, and a discarded answer is
      not a prevented effect.
    */
    const handler = vi.fn(() => "typed");
    registerPluginBridgeMethod(IDENTITY.pluginId, IDENTITY.contributionId, "plugin.data.gated", { handler, effect: "confirm" });
    const signals: AbortSignal[] = [];
    const session = new PluginBridgeSession(IDENTITY, () => true, undefined, (_r, signal) => {
      signals.push(signal);
      return new Promise<boolean>(() => {});   // never answered; only the abort can settle it
    }, () => ({ handler, effect: "confirm" }), undefined, declaresData);
    const answer = session.handle(request({ method: "plugin.data.gated" }));
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(false);
    session.dispose();
    expect(signals[0]!.aborted).toBe(true);
    // Settled by the race and not by the surface: the surface never resolves, and the dispatch is
    // not parked on it. The effect is what matters -- the handler does not run.
    const outcome = await answer;
    expect(outcome?.type).not.toBe("cadre-plugin-bridge.result");
    expect(handler).not.toHaveBeenCalled();
  });

  it("cancels every open confirmation on teardown, not only the newest", async () => {
    /*
      Two calls can be awaiting answers at once, and a single abort slot would have the second
      overwrite the first — after which teardown would cancel only the newer one and the older
      handler would run against an authority that is gone. That is the exact outcome the gate
      exists to prevent, so the slot is a set and this is the case that says why.
    */
    const handler = vi.fn(() => "typed");
    registerPluginBridgeMethod(IDENTITY.pluginId, IDENTITY.contributionId, "plugin.data.gated", { handler, effect: "confirm" });
    const signals: AbortSignal[] = [];
    const session = new PluginBridgeSession(IDENTITY, () => true, undefined, (_r, signal) => {
      signals.push(signal);
      return new Promise<boolean>(() => {});
    }, () => ({ handler, effect: "confirm" }), undefined, declaresData);
    const first = session.handle(request({ method: "plugin.data.gated", nonce: "n-a" }));
    const second = session.handle(request({ method: "plugin.data.gated", nonce: "n-b" }));
    expect(signals).toHaveLength(2);
    session.dispose();
    expect(signals[0]!.aborted).toBe(true);
    expect(signals[1]!.aborted).toBe(true);
    await Promise.all([first, second]);
    expect(handler).not.toHaveBeenCalled();
  });

  it("cancels an open confirmation as soon as reload drain begins", async () => {
    const handler = vi.fn(() => "typed");
    registerPluginBridgeMethod(IDENTITY.pluginId, IDENTITY.contributionId, "plugin.data.gated", { handler, effect: "confirm" });
    registerPluginBridgeMethod(IDENTITY.pluginId, IDENTITY.contributionId, "snapshot", {
      handler: vi.fn(),
      inputBytesLimit: 8,
      retainOnReload: true,
    });
    const signals: AbortSignal[] = [];
    const session = new PluginBridgeSession(IDENTITY, () => true, undefined, (_request, signal) => {
      signals.push(signal);
      return new Promise<boolean>(() => {});
    }, () => ({ handler, effect: "confirm" }), undefined, declaresData);
    const pending = session.handle(request({ method: "plugin.data.gated" }));
    try {
      expect(signals).toHaveLength(1);
      expect(session.beginReloadDrain()).toBe(true);
      expect(signals[0]!.aborted).toBe(true);
      expect((await pending)?.type).toBe("cadre-plugin-bridge.error");
      expect(handler).not.toHaveBeenCalled();
    } finally {
      session.dispose();
      await pending;
    }
  });

  it("lets a plugin's own registration win over the host family, so a bundled plugin may supersede one", async () => {
    const handler = vi.fn(() => "ours");
    registerPluginBridgeMethod(IDENTITY.pluginId, IDENTITY.contributionId, `${PLUGIN_DATA_PREFIX}sessions.list`, { handler });
    const family = vi.fn(() => ({ handler: () => "host" }));
    const session = new PluginBridgeSession(IDENTITY, () => true, undefined, undefined, family, undefined, declaresData);
    await session.handle(request({ method: `${PLUGIN_DATA_PREFIX}sessions.list` }));
    expect(handler).toHaveBeenCalledTimes(1);
    expect(family).not.toHaveBeenCalled();
    session.dispose();
  });

  it("declares a class for every member of the family, and reads it from the table rather than the frame", () => {
    // The table is the single declaration: a member added to a reader and not here is refused at
    // dispatch, and one here with no reader answers nothing -- both loud, neither silent.
    for (const method of Object.keys(PLUGIN_DATA_EFFECTS)) {
      expect(method.startsWith(PLUGIN_DATA_PREFIX)).toBe(true);
      expect(pluginDataEffect(method)).toBe("read");
    }
    expect(pluginDataEffect(`${PLUGIN_DATA_PREFIX}not.a.member`)).toBeUndefined();
    // A prototype key is not a member: `hasOwnProperty`, not `in`, or `constructor` would answer.
    expect(pluginDataEffect("plugin.data.constructor")).toBeUndefined();
    expect(pluginDataEffect("toString")).toBeUndefined();
  });
});
