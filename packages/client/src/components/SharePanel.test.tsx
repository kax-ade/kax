import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { b64, generateSigningKeyPair } from "@cadre/crypto";
import { createSessionStore } from "../store/store.js";
import type { PersistedRelayAccount } from "../store/context.js";
import { AppProvider } from "../react/context.js";
import { SharePanel } from "./SharePanel.js";
import type { Controller } from "../store/controller.js";

const kp = generateSigningKeyPair();

function storeWithUser() {
  const store = createSessionStore();
  const account: PersistedRelayAccount = {
    accountId: "http://relay.test#u-1",
    relayUrl: "http://relay.test", userId: "u-1",
    publicKey: kp.publicKey, secretKey: kp.secretKey, displayName: "Owner",
  };
  store.getState().addRelayAccount(account);
  store.getState().ensureContextForAccount(account);
  store.getState().setActiveScope({ contextId: account.accountId });
  return store;
}

function fakeFetch(routes: Record<string, (init?: RequestInit) => { status?: number; body?: unknown }>) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/auth/challenge")) {
      return { ok: true, status: 200, json: async () => ({ challengeId: "c-1", nonce: b64(new Uint8Array(32)) }) };
    }
    if (url.endsWith("/auth/verify")) return { ok: true, status: 200, json: async () => ({ token: "tok-1" }) };
    for (const [suffix, handler] of Object.entries(routes)) {
      if (url.endsWith(suffix)) {
        const out = handler(init);
        const status = out.status ?? 200;
        return { ok: status < 400, status, json: async () => out.body ?? {} };
      }
    }
    throw new Error(`unexpected fetch ${url}`);
  }) as unknown as typeof fetch;
}

const noop = {} as Partial<Controller>;

function renderPanel(store: ReturnType<typeof createSessionStore>, fetchImpl: typeof fetch) {
  return render(
    <AppProvider value={{ store, controller: noop as Controller }}>
      <SharePanel machineId="m-1" fetchImpl={fetchImpl} />
    </AppProvider>,
  );
}

describe("SharePanel", () => {
  it("owner: lists shares and creates one via the form", async () => {
    const posts: string[] = [];
    let shares = [{ machineId: "m-1", userId: "u-2", role: "observer", publicKey: "pk", displayName: "Bea" }];
    const fetchImpl = fakeFetch({
      "/users": () => ({
        body: [
          { userId: "u-1", displayName: "Owner", online: true }, // self - excluded from the picker
          { userId: "u-2", displayName: "Bea", online: true },
          { userId: "u-3", displayName: "Cal", online: false },
        ],
      }),
      "/machines/m-1/shares": (init) => {
        if (init?.method === "POST") {
          posts.push(init.body as string);
          shares = [...shares, { machineId: "m-1", userId: "u-3", role: "collaborator", publicKey: "pk3", displayName: "Cal" }];
          return { body: { machineId: "m-1", userId: "u-3", role: "collaborator" } };
        }
        return { body: shares };
      },
    });
    renderPanel(storeWithUser(), fetchImpl);
    await screen.findByText(/bea - observer/i); // existing share row

    const userSelect = screen.getByLabelText(/share with/i) as HTMLSelectElement;
    expect([...userSelect.options].map((o) => o.value)).toEqual(["u-2", "u-3"]); // no self
    fireEvent.change(userSelect, { target: { value: "u-3" } });
    fireEvent.change(screen.getByLabelText(/role/i), { target: { value: "collaborator" } });
    fireEvent.click(screen.getByText(/^share$/i));

    await waitFor(() => expect(posts).toHaveLength(1));
    expect(JSON.parse(posts[0]!)).toEqual({ userId: "u-3", role: "collaborator" });
    await screen.findByText(/cal - collaborator/i); // list refreshed with the new share
  });

  it("non-owner: renders the not-owner message and no form", async () => {
    const fetchImpl = fakeFetch({
      "/users": () => ({ body: [] }),
      "/machines/m-1/shares": () => ({ status: 401, body: {} }),
    });
    renderPanel(storeWithUser(), fetchImpl);
    await screen.findByText(/only this machine's owner can manage shares/i);
    expect(screen.queryByText(/^share$/i)).toBeNull();
  });

  it("a failed load says so and offers a retry instead of loading forever", async () => {
    // A 500 from `/machines/m-1/shares` rejects `reload()`, which sets `error` and never sets
    // `shares` - the state the old `!shares` test claimed was "loading...", permanently.
    let attempt = 0;
    const fetchImpl = fakeFetch({
      "/users": () => ({ body: [{ userId: "u-1", displayName: "Owner", online: true }, { userId: "u-2", displayName: "Bea", online: true }] }),
      "/machines/m-1/shares": () => {
        attempt += 1;
        return attempt === 1 ? { status: 500, body: {} } : { body: [] };
      },
    });
    renderPanel(storeWithUser(), fetchImpl);

    await screen.findByText(/could not load the shares/i);
    expect(screen.queryByText(/loading/i)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /try again/i }));
    await screen.findByLabelText(/share with/i); // the retry succeeded and the form is back
  });

  it("owner with no other enrolled users: explains instead of an empty picker", async () => {
    const fetchImpl = fakeFetch({
      "/users": () => ({ body: [{ userId: "u-1", displayName: "Owner", online: true }] }),
      "/machines/m-1/shares": () => ({ body: [] }),
    });
    renderPanel(storeWithUser(), fetchImpl);
    await screen.findByText(/no other enrolled users/i);
  });
});
