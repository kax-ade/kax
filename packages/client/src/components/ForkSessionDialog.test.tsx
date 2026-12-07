import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  boxOpen,
  boxSeal,
  convertPublicKey,
  convertSecretKey,
  generateSigningKeyPair,
  generateSymmetricKey,
} from "@cadre/crypto";
import type { ArchiveContentsResponse } from "@cadre/protocol";
import { describe, expect, it, vi } from "vitest";
import type { MachineKeyPinStore } from "@cadre/transport/client";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import type { JoinedServer } from "../store/context.js";
import { ForkSessionDialog } from "./ForkSessionDialog.js";

type FetchArgs = [input: RequestInfo | URL, init?: RequestInit];

function noop(): Controller {
  return {} as unknown as Controller;
}

function activateRelayServer(server: JoinedServer, accessToken = "tok-1") {
  const store = createSessionStore();
  store.getState().addServer(server);
  store.getState().ensureContextForServer(server);
  store.getState().setActiveScope({ contextId: server.serverId });
  store.getState().patchContext(server.serverId, (ctx) => {
    if (ctx.identity) ctx.identity.accessToken = accessToken;
  });
  return store;
}

function makePinStore(initial: Record<string, string> = {}): MachineKeyPinStore {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    get: (id) => map.get(id),
    trust: (id, key) => {
      const existing = map.get(id);
      if (existing !== undefined) return existing;
      map.set(id, key);
      return key;
    },
  };
}

function ownerContents(
  sessionKey: string,
  server: JoinedServer,
  senderOverride?: ReturnType<typeof generateSigningKeyPair>,
): ArchiveContentsResponse {
  const sender = senderOverride ?? generateSigningKeyPair();
  const recipientCurve = convertPublicKey(server.publicKey);
  if (recipientCurve === null) throw new Error("bad server public key");
  const sealed = boxSeal(sessionKey, recipientCurve, convertSecretKey(sender.secretKey));
  return {
    archive: {
      id: "a-1",
      sessionId: "s-1",
      workspaceId: "w-1",
      machineId: "m-src",
      ownerUserId: server.userId,
      vendor: "claude",
      status: "complete",
      currentKeyId: 0,
      chunkCount: 0,
      totalBytes: 0,
      createdAt: 1,
      updatedAt: 2,
      ownerRecoveryPublicKey: server.publicKey,
      orgRecoveryPublicKey: null,
    },
    chunks: [],
    unwraps: [{
      kind: "owner",
      boxed: sealed.ciphertext,
      nonce: sealed.nonce,
      senderPublicKey: sender.publicKey,
      keyId: 0,
    }],
    urlTtlSeconds: 60,
  };
}

describe("ForkSessionDialog", () => {
  it("posts a grant to the target machine before requesting the archive fork", async () => {
    const userKey = generateSigningKeyPair();
    const targetKey = generateSigningKeyPair();
    const sessionKey = generateSymmetricKey();
    const server: JoinedServer = {
      serverId: "http://relay.test#u-me",
      relayUrl: "http://relay.test",
      userId: "u-me",
      publicKey: userKey.publicKey,
      secretKey: userKey.secretKey,
      displayName: "Me",
      usk: userKey.secretKey,
    };
    const store = activateRelayServer(server);
    const contents = ownerContents(sessionKey, server);
    const onForked = vi.fn();
    const fetchMock = vi.fn<FetchArgs, Promise<Response>>(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/archives/s-1/contents")) {
        return new Response(JSON.stringify(contents), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.endsWith("/machines/m-target/key-grants")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.endsWith("/archives/s-1/fork")) {
        const body = JSON.parse(String(init?.body)) as { newSessionId: string };
        return new Response(JSON.stringify({ newSessionId: body.newSessionId, archiveId: "a-new" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("not found", { status: 404 });
    });

    render(
      <AppProvider value={{ store, controller: noop() }}>
        <ForkSessionDialog
          sessionId="s-1"
          cwd="C:/work/cadre"
          targetMachines={[{ machineId: "m-target", name: "Target", publicKey: targetKey.publicKey, online: true }]}
          newSessionId={() => "s-new"}
          onClose={vi.fn()}
          onForked={onForked}
          fetchImpl={fetchMock}
          machineKeyPins={makePinStore()}
        />
      </AppProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: /^fork$/i }));

    await waitFor(() => expect(onForked).toHaveBeenCalledWith("s-new"));
    const grantPost = fetchMock.mock.calls.find(([input]) => String(input).endsWith("/machines/m-target/key-grants"));
    const forkPost = fetchMock.mock.calls.find(([input]) => String(input).endsWith("/archives/s-1/fork"));
    expect(grantPost).toBeDefined();
    expect(forkPost).toBeDefined();
    expect(fetchMock.mock.calls.indexOf(grantPost!)).toBeLessThan(fetchMock.mock.calls.indexOf(forkPost!));

    const grant = JSON.parse(String(grantPost?.[1]?.body));
    expect(grant).toMatchObject({
      scope: "session",
      machineId: "m-target",
      sessionId: "s-new",
      granteeUserId: "u-me",
      senderPublicKey: userKey.publicKey,
    });
    const opened = boxOpen(
      { ciphertext: grant.boxedKey, nonce: grant.nonce },
      convertPublicKey(userKey.publicKey)!,
      convertSecretKey(targetKey.secretKey),
    );
    expect(opened).toBe(sessionKey);
    expect(JSON.parse(String(forkPost?.[1]?.body))).toEqual({
      targetMachineId: "m-target",
      newSessionId: "s-new",
      cwd: "C:/work/cadre",
    });
    expect(await screen.findByText(/fork requested/i)).toBeDefined();
  });

  it("renders an error when the fork endpoint fails", async () => {
    const userKey = generateSigningKeyPair();
    const targetKey = generateSigningKeyPair();
    const server: JoinedServer = {
      serverId: "http://relay.test#u-me",
      relayUrl: "http://relay.test",
      userId: "u-me",
      publicKey: userKey.publicKey,
      secretKey: userKey.secretKey,
      displayName: "Me",
      usk: userKey.secretKey,
    };
    const store = activateRelayServer(server);
    const contents = ownerContents(generateSymmetricKey(), server);
    const fetchMock = vi.fn<FetchArgs, Promise<Response>>(async (input) => {
      const url = String(input);
      if (url.endsWith("/archives/s-1/contents")) return new Response(JSON.stringify(contents), { status: 200 });
      if (url.endsWith("/machines/m-target/key-grants")) return new Response("{}", { status: 200 });
      if (url.endsWith("/archives/s-1/fork")) return new Response("collision", { status: 409 });
      return new Response("not found", { status: 404 });
    });

    render(
      <AppProvider value={{ store, controller: noop() }}>
        <ForkSessionDialog
          sessionId="s-1"
          targetMachines={[{ machineId: "m-target", name: "Target", publicKey: targetKey.publicKey }]}
          newSessionId={() => "s-new"}
          onClose={vi.fn()}
          fetchImpl={fetchMock}
          machineKeyPins={makePinStore()}
        />
      </AppProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: /^fork$/i }));

    await waitFor(() => expect(screen.getByText(/fork failed/i)).toBeDefined());
  });

  it("refuses to seal sessionKey to a target machine whose public key changed (#881 / #927)", async () => {
    const userKey = generateSigningKeyPair();
    const genuineTarget = generateSigningKeyPair();
    const forgedTarget = generateSigningKeyPair();
    const server: JoinedServer = {
      serverId: "http://relay.test#u-me",
      relayUrl: "http://relay.test",
      userId: "u-me",
      publicKey: userKey.publicKey,
      secretKey: userKey.secretKey,
      displayName: "Me",
      usk: userKey.secretKey,
    };
    const store = activateRelayServer(server);
    const contents = ownerContents(generateSymmetricKey(), server);
    const pins = makePinStore({ "m-target": genuineTarget.publicKey });
    const fetchMock = vi.fn<FetchArgs, Promise<Response>>(async (input) => {
      const url = String(input);
      if (url.endsWith("/archives/s-1/contents")) return new Response(JSON.stringify(contents), { status: 200 });
      return new Response("should not be called", { status: 500 });
    });

    render(
      <AppProvider value={{ store, controller: noop() }}>
        <ForkSessionDialog
          sessionId="s-1"
          targetMachines={[{ machineId: "m-target", name: "Target", publicKey: forgedTarget.publicKey }]}
          newSessionId={() => "s-new"}
          onClose={vi.fn()}
          fetchImpl={fetchMock}
          machineKeyPins={pins}
        />
      </AppProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: /^fork$/i }));

    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/does not match locally pinned key/i));
    expect(fetchMock.mock.calls.some(([input]) => String(input).endsWith("/key-grants"))).toBe(false);
    expect(fetchMock.mock.calls.some(([input]) => String(input).endsWith("/fork"))).toBe(false);
  });

  it("forks a pure-raw archive without posting a key grant", async () => {
    const userKey = generateSigningKeyPair();
    const targetKey = generateSigningKeyPair();
    const server: JoinedServer = {
      serverId: "http://relay.test#u-me",
      relayUrl: "http://relay.test",
      userId: "u-me",
      publicKey: userKey.publicKey,
      secretKey: userKey.secretKey,
      displayName: "Me",
    };
    const store = activateRelayServer(server);
    const rawContents: ArchiveContentsResponse = {
      archive: {
        id: "a-raw",
        sessionId: "s-raw",
        workspaceId: "w-1",
        machineId: "m-src",
        ownerUserId: "u-me",
        vendor: "claude",
        status: "complete",
        archiveMode: "raw",
        currentKeyId: 0,
        chunkCount: 1,
        totalBytes: 12,
        createdAt: 1,
        updatedAt: 2,
        ownerRecoveryPublicKey: "",
        orgRecoveryPublicKey: null,
      },
      chunks: [{ index: 0, keyId: 0, nonce: "", encoding: "raw", size: 12, getUrl: "https://obj/0" }],
      unwraps: [],
      urlTtlSeconds: 60,
    };
    const onForked = vi.fn();
    const fetchMock = vi.fn<FetchArgs, Promise<Response>>(async (input) => {
      const url = String(input);
      if (url.endsWith("/archives/s-raw/contents")) return new Response(JSON.stringify(rawContents), { status: 200 });
      if (url.endsWith("/archives/s-raw/fork")) {
        return new Response(JSON.stringify({ newSessionId: "s-raw-fork", archiveId: "a-new" }), { status: 200 });
      }
      return new Response("unexpected", { status: 500 });
    });

    render(
      <AppProvider value={{ store, controller: noop() }}>
        <ForkSessionDialog
          sessionId="s-raw"
          expectedMachineId="m-src"
          targetMachines={[{ machineId: "m-target", name: "Target", publicKey: targetKey.publicKey }]}
          newSessionId={() => "s-raw-fork"}
          onClose={vi.fn()}
          onForked={onForked}
          fetchImpl={fetchMock}
          machineKeyPins={makePinStore()}
        />
      </AppProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: /^fork$/i }));

    await waitFor(() => expect(onForked).toHaveBeenCalledWith("s-raw-fork"));
    expect(fetchMock.mock.calls.some(([input]) => String(input).endsWith("/key-grants"))).toBe(false);
  });
});
