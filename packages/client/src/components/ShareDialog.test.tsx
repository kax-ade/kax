import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { b64, generateSigningKeyPair } from "@cadre/crypto";
import { describe, expect, it, vi } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import type { PersistedRelayAccount } from "../store/context.js";
import { ShareDialog } from "./ShareDialog.js";

function noop(): Controller {
  return {} as unknown as Controller;
}

type FetchArgs = [input: RequestInfo | URL, init?: RequestInit];

function seedRelayUser(store: ReturnType<typeof createSessionStore>) {
  const keyPair = generateSigningKeyPair();
  const account: PersistedRelayAccount = {
    accountId: "http://relay.test#u-me",
    relayUrl: "http://relay.test",
    userId: "u-me",
    publicKey: keyPair.publicKey,
    secretKey: keyPair.secretKey,
    displayName: "Me",
  };
  store.getState().addRelayAccount(account);
  store.getState().ensureContextForAccount(account);
  store.getState().setActiveScope({ contextId: account.accountId });
}

describe("ShareDialog", () => {
  it("calls relay /shares with the entered userId + selected role", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seedRelayUser(store);
    const fetchMock = vi.fn<FetchArgs, Promise<Response>>(async (input) => {
      const url = String(input);
      if (url.endsWith("/auth/challenge")) return new Response(JSON.stringify({ challengeId: "c-1", nonce: b64(new Uint8Array(32)) }), { status: 200 });
      if (url.endsWith("/auth/verify")) return new Response(JSON.stringify({ token: "tok-1" }), { status: 200 });
      if (url.endsWith("/machines/m-1/shares")) return new Response("{}", { status: 200 });
      return new Response("not found", { status: 404 });
    });

    render(<AppProvider value={{ store, controller: noop() }}><ShareDialog machineId="m-1" onClose={vi.fn()} fetchImpl={fetchMock} /></AppProvider>);
    fireEvent.change(screen.getByLabelText(/share with user/i), { target: { value: "u-collaborator" } });
    await user.click(screen.getByLabelText(/share role/i));
    await user.click(await screen.findByText("observer"));
    fireEvent.click(screen.getByRole("button", { name: /^Share$/i }));

    await waitFor(() => {
      const sharePost = fetchMock.mock.calls.find(([input]) => String(input).endsWith("/machines/m-1/shares"));
      expect(sharePost).toBeDefined();
      const body = JSON.parse(String(sharePost?.[1]?.body));
      expect(body).toEqual({ userId: "u-collaborator", role: "observer" });
    });
  });

  it("renders an error when the share POST returns non-2xx", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seedRelayUser(store);
    const fetchMock = vi.fn<FetchArgs, Promise<Response>>(async (input) => {
      const url = String(input);
      if (url.endsWith("/auth/challenge")) return new Response(JSON.stringify({ challengeId: "c-1", nonce: b64(new Uint8Array(32)) }), { status: 200 });
      if (url.endsWith("/auth/verify")) return new Response(JSON.stringify({ token: "tok-1" }), { status: 200 });
      if (url.endsWith("/machines/m-1/shares")) return new Response("forbidden", { status: 403 });
      return new Response("not found", { status: 404 });
    });

    render(<AppProvider value={{ store, controller: noop() }}><ShareDialog machineId="m-1" onClose={vi.fn()} fetchImpl={fetchMock} /></AppProvider>);
    fireEvent.change(screen.getByLabelText(/share with user/i), { target: { value: "u-x" } });
    fireEvent.click(screen.getByRole("button", { name: /^Share$/i }));

    await waitFor(() => {
      expect(screen.getByText(/share failed/i)).toBeDefined();
    });
  });
});
