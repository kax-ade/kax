/**
 * Asset Studio's half of the bridge: the allowlist, the write classification, and the three
 * handlers that are more than a forward.
 *
 * Driven through a real {@link PluginBridgeSession} rather than by calling the handlers directly,
 * because the questions worth asking here are about what a *frame* gets: an unregistered method and
 * a malformed one have to be indistinguishable, a refusal must not reach a runtime at all, and a
 * download must come back without bytes in it. Calling the handler would skip every one of those.
 *
 * The runtime is a fake ({@link fakeRuntime}) for the same reason `pluginClient.test.ts` hand-writes
 * its engine: this file is about which call is made with what, and a real `PluginClient` would only
 * put a correlator between the assertion and the thing it is asserting.
 */

import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import {
  ASSET_STUDIO_EDITOR_CONTRIBUTION,
  ASSET_STUDIO_METHODS,
  ASSET_STUDIO_PLUGIN_ID,
  ASSET_STUDIO_SERVICE_CONTRIBUTION,
  type DownloadTokenMsg,
  type StudioErrorMsg,
} from "./assetStudioContract.js";
import {
  PLUGIN_BRIDGE_GENERIC_FAILURE,
  PLUGIN_BRIDGE_MAX_BLOB_BYTES,
  PluginBridgeSession,
  resetPluginBridgeMethods,
  type PluginBridgeBlobFrame,
  type PluginBridgeCallError,
  type PluginBridgeCallRequest,
  type PluginBridgeCallResult,
} from "../workbench/pluginBridge.js";
import {
  HOST_PREVIEW,
  HOST_SEND_AGENT,
  WRITE_METHODS,
  registerAssetStudioBridge,
} from "./assetStudioBridge.js";
import { AssetStudioDownloadRefused } from "./assetStudioTransfers.js";
import { resetPluginHostRuntime, setPluginHostRuntime, type PluginHostRuntime } from "./hostRuntime.js";

const IDENTITY = {
  pluginId: ASSET_STUDIO_PLUGIN_ID,
  contributionId: ASSET_STUDIO_EDITOR_CONTRIBUTION,
  instanceId: "instance-1",
  machineId: "m-1",
  sessionId: "s-1",
};

/**
 * `crates/cadred/src/asset_studio/router.rs`'s `access_of` write arm, transcribed by hand.
 *
 * Written out rather than imported from the module under test, which would only assert that a list
 * equals itself. This is the copy that has to be checked against the daemon when either moves.
 */
const DAEMON_WRITE_METHODS = [
  "sprite.import",
  "nativeImages.readiness", "nativeImages.start", "nativeImages.cancel", "nativeImages.discard", "nativeImages.place",
  "transfer.assemble", "providerModels", "resource.save", "document.save",
  "createProject",
  "renameProject",
  "archiveProject",
  "saveCanvas",
  "upload",
  "importPath",
  "accept",
  "createAsset",
  "editAsset",
  "startOperation",
  "cancelOperation",
  "export",
  "exportPack",
];

afterEach(() => {
  resetPluginBridgeMethods();
  resetPluginHostRuntime();
  vi.restoreAllMocks();
});

/**
 * {@link PluginHostRuntime}, with every method a spy carrying the *seam's* own signature.
 *
 * Written out rather than inferred from the object literal. The literal used to be
 * `{...spies, ...over} satisfies PluginHostRuntime` with `over: Partial<PluginHostRuntime>`, and
 * spreading a partial of the plain interface widens each field to the union of the spy and the
 * plain method -- so `runtime.upload.mock` stopped existing for `tsc` while every assertion that
 * read it went on passing under Vitest. Naming the spy type is what keeps the two agreeing.
 */
type RuntimeSpies = {
  [K in keyof PluginHostRuntime]: Mock<SeamArgs<K>, SeamReturn<K>>;
};

/**
 * One seam method's parameter list, spelled as a rest parameter on each spy below.
 *
 * `vi.fn(() => true)` infers `Mock<[], boolean>`, and a spy that believes it takes no arguments is
 * not a spy whose `.mock.calls[0]` has a `[1]` in it. Annotating the rest parameter is what pins
 * the tuple, and it costs nothing at runtime -- every default here ignores its arguments anyway.
 */
type SeamArgs<K extends keyof PluginHostRuntime> = Parameters<NonNullable<PluginHostRuntime[K]>>;

/**
 * One seam method's return type, spelled on each spy below for the same reason {@link SeamArgs} is.
 *
 * `Mock` is invariant in it -- `mockImplementation` takes a `TReturns` -- so a `call` spy inferred
 * as `Promise<{ ok: boolean }>` is not a `call` spy at all, however happily it resolves at runtime.
 */
type SeamReturn<K extends keyof PluginHostRuntime> = ReturnType<NonNullable<PluginHostRuntime[K]>>;

/** Every method on {@link PluginHostRuntime}, as a spy, with sane defaults for the happy path. */
function fakeRuntime(over: Partial<RuntimeSpies> = {}): RuntimeSpies {
  const runtime: RuntimeSpies = {
    canWrite: vi.fn((..._args: SeamArgs<"canWrite">): SeamReturn<"canWrite"> => true),
    call: vi.fn(async (..._args: SeamArgs<"call">): SeamReturn<"call"> => ({ ok: true })),
    upload: vi.fn(async (..._args: SeamArgs<"upload">): SeamReturn<"upload"> => ({ uploaded: true })),
    download: vi.fn(async (..._args: SeamArgs<"download">): SeamReturn<"download"> => ({
      filename: "sheet.png",
      mime: "image/png",
      bytes: new Uint8Array([1, 2, 3]),
    })),
    sendInput: vi.fn((..._args: SeamArgs<"sendInput">): SeamReturn<"sendInput"> => true),
    ...over,
  };
  setPluginHostRuntime(runtime);
  return runtime;
}

let nonce = 0;

function request(method: string, params?: unknown, over: Partial<PluginBridgeCallRequest> = {}): PluginBridgeCallRequest {
  return {
    type: "cadre-plugin-bridge.call",
    nonce: `n-${++nonce}`,
    ts: Date.now(),
    ...IDENTITY,
    method,
    ...(params === undefined ? {} : { params }),
    ...over,
  };
}

/** A session with the studio's methods registered against it, and the fake runtime installed. */
function studioSession(canWrite: () => boolean = () => true): PluginBridgeSession {
  registerAssetStudioBridge();
  return new PluginBridgeSession(IDENTITY, canWrite);
}

function isError(response: unknown): response is PluginBridgeCallError {
  return (response as { type?: string } | undefined)?.type === "cadre-plugin-bridge.error";
}

function resultOf(response: PluginBridgeCallResult | PluginBridgeCallError | undefined): unknown {
  if (response === undefined || isError(response)) {
    throw new Error(`expected a result, got ${isError(response) ? response.message : "nothing"}`);
  }
  return response.result;
}

function messageOf(response: PluginBridgeCallResult | PluginBridgeCallError | undefined): string {
  if (!isError(response)) throw new Error("expected a refusal");
  return response.message;
}

const TOKEN: DownloadTokenMsg = {
  token: "0123456789abcdef0123456789abcdef",
  expiresAt: "2026-09-02T00:00:00.000Z",
  filename: "pack.zip",
  mime: "application/zip",
  byteLength: 3,
};

describe("registerAssetStudioBridge allowlist", () => {
  it("registers every wire method but download, plus upload and the host actions", async () => {
    fakeRuntime();
    const session = studioSession();
    expect(ASSET_STUDIO_METHODS).toHaveLength(39);
    // `download` is reached only through `host.preview`; a frame calling it directly gets no handler.
    expect(messageOf(await session.handle(request("download", { token: TOKEN })))).toContain("no handler registered");
    for (const method of [...ASSET_STUDIO_METHODS.filter((m) => m !== "download"), "upload", HOST_SEND_AGENT]) {
      const params = method === "upload"
        ? { projectId: "p", fileName: "a.png", blobId: "missing" }
        : method === HOST_SEND_AGENT
          ? { text: "hi" }
          : {};
      const response = await session.handle(request(method, params));
      // Every one of them is *dispatched*: `upload` still fails (its blob is not staged), but it
      // fails on its own terms rather than with the allowlist's refusal, which is the distinction.
      expect(isError(response) ? response.message : "dispatched").not.toContain("no handler registered");
    }
  });

  it("registers nothing outside that list, and nothing on the service contribution", async () => {
    fakeRuntime();
    const session = studioSession();
    for (const method of ["listProject", "host.sendinput", "host.other", "readiness ", "eval"]) {
      expect(messageOf(await session.handle(request(method)))).toContain("no handler registered");
    }
    // The frame runs as the editor contribution and the bridge refuses any other, so a registration
    // against the service one would be unreachable -- and there is not one.
    const service = new PluginBridgeSession(
      { ...IDENTITY, contributionId: ASSET_STUDIO_SERVICE_CONTRIBUTION },
      () => true,
    );
    expect(messageOf(await service.handle(request("readiness", {}, { contributionId: ASSET_STUDIO_SERVICE_CONTRIBUTION }))))
      .toContain("no handler registered");
  });

  it("classifies write and read exactly as the daemon's access_of does", () => {
    expect([...WRITE_METHODS].sort()).toEqual([...DAEMON_WRITE_METHODS].sort());
    expect(WRITE_METHODS.has("export")).toBe(true);
    expect(WRITE_METHODS.has("exportPack")).toBe(true);
    expect(WRITE_METHODS.has("download")).toBe(false);
  });

  it("refuses every write method for a read-only viewer and serves every read one", async () => {
    const runtime = fakeRuntime();
    const session = studioSession(() => false);
    for (const method of ASSET_STUDIO_METHODS) {
      const params = method === "download" ? { token: TOKEN } : {};
      const response = await session.handle(request(method, params));
      if (WRITE_METHODS.has(method)) {
        expect(messageOf(response)).toBe("this machine is read-only for you");
      } else {
        expect(isError(response) ? response.message : "served").not.toBe("this machine is read-only for you");
      }
    }
    // The refusals never reached the runtime at all -- every wire write refused, and only the reads
    // that are plain forwards got as far as a `plugin.call`. `WRITE_METHODS` also holds `upload`,
    // which has no wire counterpart and so is never a member of this loop at all.
    const writesInLoop = ASSET_STUDIO_METHODS.filter((method) => WRITE_METHODS.has(method)).length;
    expect(runtime.call).toHaveBeenCalledTimes(ASSET_STUDIO_METHODS.length - writesInLoop - 1);
  });

  it("stops dispatching once the registration is disposed", async () => {
    fakeRuntime();
    const dispose = registerAssetStudioBridge();
    const session = new PluginBridgeSession(IDENTITY, () => true);
    expect(resultOf(await session.handle(request("readiness", {})))).toEqual({ ok: true });
    dispose();
    for (const method of ASSET_STUDIO_METHODS) {
      expect(messageOf(await session.handle(request(method, {})))).toContain("no handler registered");
    }
  });

  it("is idempotent: registering twice leaves one registration per method, and one disposer clears it", async () => {
    fakeRuntime();
    registerAssetStudioBridge();
    const dispose = registerAssetStudioBridge();
    const session = new PluginBridgeSession(IDENTITY, () => true);
    expect(resultOf(await session.handle(request("readiness", {})))).toEqual({ ok: true });
    dispose();
    expect(messageOf(await session.handle(request("readiness", {})))).toContain("no handler registered");
  });
});

describe("Asset Studio forwards", () => {
  it("calls with exactly the identity the bridge validated, and forwards the result verbatim", async () => {
    const runtime = fakeRuntime({ call: vi.fn(async (..._args: SeamArgs<"call">): SeamReturn<"call"> => ({ projects: [{ id: "p-1" }] })) });
    const session = studioSession();
    const result = resultOf(await session.handle(request("listProjects", { includeArchived: true })));
    expect(result).toEqual({ projects: [{ id: "p-1" }] });
    expect(runtime.call).toHaveBeenCalledWith(
      {
        machineId: "m-1",
        sessionId: "s-1",
        pluginId: ASSET_STUDIO_PLUGIN_ID,
        contributionId: ASSET_STUDIO_EDITOR_CONTRIBUTION,
        instanceId: "instance-1",
      },
      "listProjects",
      { includeArchived: true },
    );
  });

  it("forwards a domain error the studio answered with, because that is a result and not a failure", async () => {
    const studioError: StudioErrorMsg = { code: "REVISION_CONFLICT", message: "someone else saved", recoverable: true };
    fakeRuntime({ call: vi.fn(async (..._args: SeamArgs<"call">): SeamReturn<"call"> => ({ error: studioError })) });
    const session = studioSession();
    expect(resultOf(await session.handle(request("saveCanvas", { projectId: "p" })))).toEqual({ error: studioError });
  });

  it("collapses a transport failure to the one generic string, forwarding none of its text", async () => {
    fakeRuntime({
      call: vi.fn(async (..._args: SeamArgs<"call">): SeamReturn<"call"> => {
        throw new Error("permission denied reading /Users/x/.cadre/relay-token");
      }),
    });
    const session = studioSession();
    const message = messageOf(await session.handle(request("getProject", { projectId: "p" })));
    expect(message).toBe(PLUGIN_BRIDGE_GENERIC_FAILURE);
    expect(message).not.toContain("relay-token");
  });

  it("refuses with the same generic string when no runtime is installed", async () => {
    resetPluginHostRuntime();
    const session = studioSession();
    expect(messageOf(await session.handle(request("readiness", {})))).toBe(PLUGIN_BRIDGE_GENERIC_FAILURE);
  });
});

describe("Asset Studio upload", () => {
  const BLOB_ID = "b-1";

  function blobFrame(chunk: ArrayBuffer, over: Partial<PluginBridgeBlobFrame> = {}): PluginBridgeBlobFrame {
    return {
      type: "cadre-plugin-bridge.blob",
      nonce: `bn-${++nonce}`,
      ts: Date.now(),
      ...IDENTITY,
      blobId: BLOB_ID,
      seq: 0,
      final: true,
      chunk,
      ...over,
    };
  }

  function stage(session: PluginBridgeSession, bytes: number[]): void {
    const buffer = new ArrayBuffer(bytes.length);
    new Uint8Array(buffer).set(bytes);
    const ack = session.handleBlob(blobFrame(buffer));
    expect(ack).toMatchObject({ type: "cadre-plugin-bridge.blob.ack", complete: true });
  }

  it("consumes the staged blob and carries it on the binary path, never as a plugin.call", async () => {
    const runtime = fakeRuntime();
    const session = studioSession();
    stage(session, [7, 8, 9]);
    const result = resultOf(await session.handle(
      request("upload", { projectId: "p-1", fileName: "hero.png", mime: "image/png", blobId: BLOB_ID }),
    ));
    expect(result).toEqual({ uploaded: true });
    expect(runtime.call).not.toHaveBeenCalled();
    expect(runtime.upload).toHaveBeenCalledTimes(1);
    const [identity, uploadRequest, bytes] = runtime.upload.mock.calls[0] as unknown as [
      unknown,
      unknown,
      Uint8Array,
    ];
    expect(identity).toMatchObject({ machineId: "m-1", sessionId: "s-1", instanceId: "instance-1" });
    // `mime` is the frame's guess, kept only for the bridge's own params shape -- the runtime's
    // request has no use for it, since the stored mime comes from sniffing the staged bytes.
    expect(uploadRequest).toEqual({ projectId: "p-1", fileName: "hero.png" });
    expect([...bytes]).toEqual([7, 8, 9]);
    // The `blobId` itself never reaches the wire: it names bytes in this page, not anything the
    // daemon has heard of.
    expect(uploadRequest).not.toHaveProperty("blobId");
  });

  it("omits `mime` from the request rather than sending an undefined one", async () => {
    const runtime = fakeRuntime();
    const session = studioSession();
    stage(session, [1]);
    await session.handle(request("upload", { projectId: "p-1", fileName: "hero.png", blobId: BLOB_ID }));
    expect(runtime.upload.mock.calls[0]?.[1]).toEqual({ projectId: "p-1", fileName: "hero.png" });
  });

  it("takes the blob exactly once: a replayed upload finds nothing staged", async () => {
    const runtime = fakeRuntime();
    const session = studioSession();
    stage(session, [1, 2]);
    const params = { projectId: "p-1", fileName: "hero.png", blobId: BLOB_ID };
    expect(resultOf(await session.handle(request("upload", params)))).toEqual({ uploaded: true });
    expect(messageOf(await session.handle(request("upload", params)))).toBe(PLUGIN_BRIDGE_GENERIC_FAILURE);
    expect(runtime.upload).toHaveBeenCalledTimes(1);
  });

  it("frees the staged blob even when the transfer fails, so a retry cannot stage a second copy", async () => {
    const runtime = fakeRuntime({
      upload: vi.fn(async (..._args: SeamArgs<"upload">): SeamReturn<"upload"> => {
        throw new Error("the image could not be sent");
      }),
    });
    const session = studioSession();
    stage(session, [1, 2, 3, 4]);
    expect(messageOf(await session.handle(request("upload", { projectId: "p", fileName: "a.png", blobId: BLOB_ID }))))
      .toBe(PLUGIN_BRIDGE_GENERIC_FAILURE);
    expect(session.stagedBytes).toBe(0);
    expect(runtime.upload).toHaveBeenCalledTimes(1);
  });

  it("refuses malformed params generically, and never asks the runtime for the blob", async () => {
    const runtime = fakeRuntime();
    const session = studioSession();
    stage(session, [1]);
    for (const params of [
      undefined,
      null,
      "hero.png",
      {},
      { projectId: "p", fileName: "a.png" },
      { projectId: "", fileName: "a.png", blobId: BLOB_ID },
      { projectId: "p", fileName: "", blobId: BLOB_ID },
      { projectId: "p", fileName: "a.png", blobId: "" },
      { projectId: "p", fileName: "a.png", blobId: BLOB_ID, mime: 7 },
      { projectId: 1, fileName: "a.png", blobId: BLOB_ID },
    ]) {
      expect(messageOf(await session.handle(request("upload", params)))).toBe(PLUGIN_BRIDGE_GENERIC_FAILURE);
    }
    expect(runtime.upload).not.toHaveBeenCalled();
    // And nothing malformed consumed the blob either -- it is still there for the call that names it.
    expect(session.stagedBytes).toBe(1);
  });

  it("refuses an upload naming a blob that was never staged, indistinguishably from a bad shape", async () => {
    const runtime = fakeRuntime();
    const session = studioSession();
    expect(messageOf(await session.handle(request("upload", { projectId: "p", fileName: "a.png", blobId: "nope" }))))
      .toBe(PLUGIN_BRIDGE_GENERIC_FAILURE);
    expect(runtime.upload).not.toHaveBeenCalled();
  });
});

describe("host.preview", () => {
  const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

  /** A runtime whose `download` answers with `bytes` under `mime`, as a preview redemption does. */
  function previewRuntime(bytes: Uint8Array, mime = "image/png"): RuntimeSpies {
    return fakeRuntime({
      download: vi.fn(async (..._args: SeamArgs<"download">): SeamReturn<"download"> => ({
        filename: "sheet.png",
        mime,
        bytes,
      })),
    });
  }

  it("answers with the bytes and the token's mime, as a transferable the bridge will move", async () => {
    const runtime = previewRuntime(PNG, "image/svg+xml");
    const session = studioSession();
    const response = await session.handle(request(HOST_PREVIEW, { token: TOKEN }));
    const result = resultOf(response) as { bytes: ArrayBuffer; mime: string };
    expect(result.mime).toBe("image/svg+xml");
    expect([...new Uint8Array(result.bytes)]).toEqual([...PNG]);
    // Named in the transfer list, which is what makes a 20 MiB preview one move rather than a copy.
    expect((response as PluginBridgeCallResult).transfer).toEqual([result.bytes]);
    expect(runtime.download).toHaveBeenCalledWith(
      expect.objectContaining({ machineId: "m-1", sessionId: "s-1" }),
      TOKEN,
    );
  });

  /**
   * The defect this whole path exists for: a `blob:` URL minted in the host page is refused by a
   * frame at an opaque origin (`Not allowed to load local resource: blob:http://...`). So the host
   * must mint none -- and there is no seam left for it to mint one *with*, which is the point.
   */
  it("mints no URL in this page, and registers no cleanup to revoke one", async () => {
    previewRuntime(PNG);
    const session = studioSession();
    const result = resultOf(await session.handle(request(HOST_PREVIEW, { token: TOKEN })));
    expect(JSON.stringify(Object.keys(result as object))).not.toContain("url");
    expect(session.cleanupCount).toBe(0);
  });

  it("parses the token with the protocol's own schema rather than trusting the frame", async () => {
    const runtime = previewRuntime(PNG);
    const session = studioSession();
    for (const token of [undefined, null, "0123456789abcdef", { ...TOKEN, token: "" }, { ...TOKEN, mime: undefined }]) {
      const params = token === undefined ? {} : { token };
      expect(messageOf(await session.handle(request(HOST_PREVIEW, params)))).toBe(PLUGIN_BRIDGE_GENERIC_FAILURE);
    }
    expect(runtime.download).not.toHaveBeenCalled();
  });

  it("refuses an answer past what the bridge will transfer, and an empty one", async () => {
    for (const bytes of [new Uint8Array(0), new Uint8Array(PLUGIN_BRIDGE_MAX_BLOB_BYTES + 1)]) {
      resetPluginBridgeMethods();
      previewRuntime(bytes);
      const session = studioSession();
      expect(messageOf(await session.handle(request(HOST_PREVIEW, { token: TOKEN }))))
        .toBe(PLUGIN_BRIDGE_GENERIC_FAILURE);
    }
  });

  /**
   * The token declares its `byteLength`, and the transfer layer would happily stream up to
   * `ASSET_MAX_DOWNLOAD_BYTES` (160 MiB) only for the check above to refuse anything over 32 MiB
   * once it had all arrived. A declared size the bridge can never hand over is refused before a
   * byte is asked for. The post-download check stays: the declaration is parsed, not trusted.
   */
  it("refuses a token declaring more than the bridge will transfer without downloading anything", async () => {
    for (const byteLength of [0, PLUGIN_BRIDGE_MAX_BLOB_BYTES + 1]) {
      resetPluginBridgeMethods();
      const runtime = previewRuntime(PNG);
      const session = studioSession();
      expect(messageOf(await session.handle(request(HOST_PREVIEW, { token: { ...TOKEN, byteLength } }))))
        .toBe(PLUGIN_BRIDGE_GENERIC_FAILURE);
      expect(runtime.download).not.toHaveBeenCalled();
    }
  });

  it("returns the studio's typed error when it refused, and no bytes", async () => {
    const studioError: StudioErrorMsg = { code: "NOT_FOUND", message: "no bytes", recoverable: false };
    fakeRuntime({
      download: vi.fn(async (..._args: SeamArgs<"download">): SeamReturn<"download"> => {
        throw new AssetStudioDownloadRefused(studioError);
      }),
    });
    const session = studioSession();
    const response = await session.handle(request(HOST_PREVIEW, { token: TOKEN }));
    expect(resultOf(response)).toEqual({ error: studioError });
    expect((response as PluginBridgeCallResult).transfer).toBeUndefined();
  });

  it("collapses every other failure to the generic string, forwarding no text", async () => {
    fakeRuntime({
      download: vi.fn(async (..._args: SeamArgs<"download">): SeamReturn<"download"> => {
        throw new Error("token redemption failed at /tmp/assets/x.png");
      }),
    });
    const session = studioSession();
    const message = messageOf(await session.handle(request(HOST_PREVIEW, { token: TOKEN })));
    expect(message).toBe(PLUGIN_BRIDGE_GENERIC_FAILURE);
    expect(message).not.toContain("/tmp/assets");
  });

  it("is a read: an observer reviewing somebody else's project still sees the images", async () => {
    const runtime = previewRuntime(PNG);
    const session = studioSession(() => false);
    expect(resultOf(await session.handle(request(HOST_PREVIEW, { token: TOKEN }))))
      .toMatchObject({ mime: "image/png" });
    expect(runtime.download).toHaveBeenCalledTimes(1);
  });
});

describe("host.sendAgent", () => {
  it("types the text into the session the bridge validated, and reports it", async () => {
    const runtime = fakeRuntime();
    const session = studioSession();
    expect(resultOf(await session.handle(request(HOST_SEND_AGENT, { text: "use the walk cycle" })))).toEqual({ sent: true });
    expect(runtime.sendInput).toHaveBeenCalledWith(
      { machineId: "m-1", sessionId: "s-1", pluginId: ASSET_STUDIO_PLUGIN_ID, contributionId: ASSET_STUDIO_EDITOR_CONTRIBUTION, instanceId: "instance-1" },
      "use the walk cycle",
      expect.any(AbortSignal),
    );
  });

  it("is a write: an observer may not prompt the session, and empty text is refused", async () => {
    const runtime = fakeRuntime();
    expect(messageOf(await studioSession(() => false).handle(request(HOST_SEND_AGENT, { text: "x" })))).toBe("this machine is read-only for you");
    for (const params of [{}, { text: "" }, { text: 7 }]) {
      expect(messageOf(await studioSession().handle(request(HOST_SEND_AGENT, params)))).toBe(PLUGIN_BRIDGE_GENERIC_FAILURE);
    }
    expect(runtime.sendInput).not.toHaveBeenCalled();
  });
});
