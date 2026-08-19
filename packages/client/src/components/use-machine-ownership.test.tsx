import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { b64, generateSigningKeyPair } from "@cadre/crypto";
import { createSessionStore, type SessionState } from "../store/store.js";
import type { StoreApi } from "zustand/vanilla";
import type { JoinedServer } from "../store/context.js";
import type { Controller } from "../store/controller.js";
import { AppProvider } from "../react/context.js";
import { resetMachineOwnershipCache, useMachineOwnership } from "./use-machine-ownership.js";

const kp = generateSigningKeyPair();

function joinedServer(userId: string): JoinedServer {
  return {
    serverId: `http://relay.test#${userId}`,
    relayUrl: "http://relay.test", userId,
    publicKey: kp.publicKey, secretKey: kp.secretKey, displayName: `Owner ${userId}`,
  };
}

function relayStore(userId = "u-1"): StoreApi<SessionState> {
  const store = createSessionStore();
  const server = joinedServer(userId);
  store.getState().addServer(server);
  store.getState().ensureContextForServer(server);
  store.getState().setActiveScope({ contextId: server.serverId });
  return store;
}

/** The relay's own two-step login, plus whatever `/machines/{id}/owner` should answer this time. */
function fakeFetch(owner: () => { status: number; body?: unknown }) {
  return vi.fn(async (url: string) => {
    if (url.endsWith("/auth/challenge")) {
      return { ok: true, status: 200, json: async () => ({ challengeId: "c-1", nonce: b64(new Uint8Array(32)) }) };
    }
    if (url.endsWith("/auth/verify")) return { ok: true, status: 200, json: async () => ({ token: "tok-1" }) };
    if (url.includes("/owner")) {
      const out = owner();
      return { ok: out.status < 400, status: out.status, json: async () => out.body ?? {}, text: async () => "" };
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as unknown as typeof fetch;
}

function Probe({ store, machineId, enabled, fetchImpl }: {
  store: StoreApi<SessionState>; machineId: string; enabled: boolean; fetchImpl?: typeof fetch;
}) {
  return (
    <AppProvider value={{ store, controller: {} as Controller }}>
      <Answer machineId={machineId} enabled={enabled} fetchImpl={fetchImpl} />
    </AppProvider>
  );
}

function Answer({ machineId, enabled, fetchImpl }: {
  machineId: string; enabled: boolean; fetchImpl?: typeof fetch;
}) {
  const ownership = useMachineOwnership(machineId, enabled, fetchImpl);
  return <span data-testid="ownership">{ownership}</span>;
}

/**
 * Ownership is what unlocks registering a directory on a machine, so the two answers that are not
 * "yes" have to be indistinguishable in effect: the relay conceals "not yours" and "your token
 * expired" behind the same 401 on purpose, and a relay this client could not reach has said nothing
 * at all. None of the three may be read as permission.
 */
describe("useMachineOwnership", () => {
  beforeEach(() => {
    resetMachineOwnershipCache();
  });

  it("reads a 200 from the owner route as own", async () => {
    const fetchImpl = fakeFetch(() => ({ status: 200, body: { userId: "u-1", publicKey: kp.publicKey } }));
    render(<Probe store={relayStore()} machineId="m-2" enabled fetchImpl={fetchImpl} />);

    expect(screen.getByTestId("ownership").textContent).toBe("pending");
    await waitFor(() => expect(screen.getByTestId("ownership").textContent).toBe("own"));
  });

  it("reads the relay's concealing 401 as another user's machine", async () => {
    const fetchImpl = fakeFetch(() => ({ status: 401 }));
    render(<Probe store={relayStore()} machineId="m-2" enabled fetchImpl={fetchImpl} />);

    await waitFor(() => expect(screen.getByTestId("ownership").textContent).toBe("other"));
  });

  /**
   * The machine this GUI is attached to is this user's by construction, and answering it from the
   * relay would make the one case that always works depend on the network being up.
   */
  it("answers for the local machine with no request at all", () => {
    const store = createSessionStore();
    store.getState().setMachines([{
      machineId: "m-1", name: "Studio Workstation", online: true,
      lastSeenAt: "2026-06-24T08:00:00Z", capabilities: [],
    }]);
    const fetchImpl = fakeFetch(() => ({ status: 200 }));

    render(<Probe store={store} machineId="m-1" enabled fetchImpl={fetchImpl} />);

    expect(screen.getByTestId("ownership").textContent).toBe("own");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("asks nothing, and claims nothing, when the answer is not load-bearing", () => {
    const fetchImpl = fakeFetch(() => ({ status: 200 }));
    render(<Probe store={relayStore()} machineId="m-2" enabled={false} fetchImpl={fetchImpl} />);

    expect(screen.getByTestId("ownership").textContent).toBe("other");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("probes a machine once, however many dialogs ask", async () => {
    let owners = 0;
    const fetchImpl = fakeFetch(() => {
      owners += 1;
      return { status: 200, body: { userId: "u-1", publicKey: kp.publicKey } };
    });
    const store = relayStore();

    render(<Probe store={store} machineId="m-2" enabled fetchImpl={fetchImpl} />);
    await waitFor(() => expect(screen.getByTestId("ownership").textContent).toBe("own"));
    render(<Probe store={store} machineId="m-2" enabled fetchImpl={fetchImpl} />);
    await waitFor(() => {
      for (const node of screen.getAllByTestId("ownership")) expect(node.textContent).toBe("own");
    });

    expect(owners).toBe(1);
  });

  /**
   * A relay that was briefly down has not answered the question, so remembering "other" would lock
   * the reader out of their own machine for the rest of the session with no way to retry.
   */
  it("does not remember a failure as an answer", async () => {
    let status = 503;
    let owners = 0;
    const fetchImpl = fakeFetch(() => {
      owners += 1;
      return { status, body: { userId: "u-1", publicKey: kp.publicKey } };
    });
    const store = relayStore();

    const first = render(<Probe store={store} machineId="m-2" enabled fetchImpl={fetchImpl} />);
    await waitFor(() => expect(screen.getByTestId("ownership").textContent).toBe("other"));
    first.unmount();

    status = 200;
    render(<Probe store={store} machineId="m-2" enabled fetchImpl={fetchImpl} />);
    await waitFor(() => expect(screen.getByTestId("ownership").textContent).toBe("own"));
    expect(owners).toBe(2);
  });
  /**
   * Two accounts on one relay are two different questions about the same machine.
   *
   * The cache used to be keyed on the relay and the machine alone, so whichever account asked first
   * answered for the other - handing the second one "New path..." on a machine it does not own, or
   * refusing an owner who does. The relay would have refused the write, but the dialog would have
   * offered it, which is the part this hook exists to get right.
   */
  it("does not answer for one account with another account's answer", async () => {
    const owners: string[] = [];
    const fetchImpl = fakeFetch(() => {
      owners.push("asked");
      // The first account owns the machine; the second gets the relay's concealing refusal.
      return owners.length === 1
        ? { status: 200, body: { userId: "u-1", publicKey: kp.publicKey } }
        : { status: 401 };
    });

    const first = render(<Probe store={relayStore("u-1")} machineId="m-2" enabled fetchImpl={fetchImpl} />);
    await waitFor(() => expect(screen.getByTestId("ownership").textContent).toBe("own"));
    first.unmount();

    render(<Probe store={relayStore("u-2")} machineId="m-2" enabled fetchImpl={fetchImpl} />);
    await waitFor(() => expect(screen.getByTestId("ownership").textContent).toBe("other"));
    expect(owners).toHaveLength(2);
  });

  /**
   * And an answer already on screen stops being one the moment the question changes.
   *
   * The hook held a bare boolean, so switching context under a mounted dialog left the previous
   * account's `true` reading as "own" until the new probe resolved - a window in which the button
   * that registers a directory on somebody else's machine was live.
   */
  it("goes back to pending when the identity changes underneath it", async () => {
    const fetchImpl = fakeFetch(() => ({ status: 200, body: { userId: "u-1", publicKey: kp.publicKey } }));
    const store = relayStore("u-1");
    const second = joinedServer("u-2");
    store.getState().addServer(second);
    store.getState().ensureContextForServer(second);

    render(<Probe store={store} machineId="m-2" enabled fetchImpl={fetchImpl} />);
    await waitFor(() => expect(screen.getByTestId("ownership").textContent).toBe("own"));

    act(() => store.getState().setActiveScope({ contextId: second.serverId }));
    expect(screen.getByTestId("ownership").textContent).toBe("pending");
  });
});
