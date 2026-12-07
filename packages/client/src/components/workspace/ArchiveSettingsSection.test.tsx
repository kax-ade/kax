import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { WorkspaceArchiveSettingsResponse, WorkspaceArchivesResponse } from "@cadre/protocol";
import { AppProvider } from "../../react/context.js";
import type { ActiveWorkspace, JoinedServer } from "../../store/context.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { ArchiveSettingsSection } from "./ArchiveSettingsSection.js";

type FetchArgs = [input: RequestInfo | URL, init?: RequestInit];

const SERVER: JoinedServer = {
  serverId: "http://relay.test#u-owner",
  relayUrl: "http://relay.test",
  userId: "u-owner",
  publicKey: "G7af/fGQIF/psdf3c1g5cCs1SE4C34M0BRRdm3hD8i4=",
  secretKey: "pRHfIGzbQgD//cScUO6v1LQnbO089qrZIQJtgwNrnxkbtp/98ZAgX+mx1/dzWDlwKzVITgLfgzQFFF2beEPyLg==",
  displayName: "Owner",
};

const WORKSPACE: ActiveWorkspace = {
  local: false,
  workspaceId: "ws-1",
  name: "Core",
  role: "owner",
};

function setupStore(server: JoinedServer = SERVER) {
  const store = createSessionStore();
  store.getState().addServer(server);
  store.getState().ensureContextForServer(server);
  store.getState().setActiveScope({ contextId: server.serverId });
  store.getState().patchContext(server.serverId, (ctx) => {
    if (ctx.identity) ctx.identity.accessToken = "tok-1";
  });
  return store;
}

function makeSettings(overrides: Partial<WorkspaceArchiveSettingsResponse> = {}): WorkspaceArchiveSettingsResponse {
  return {
    id: "ws-1",
    name: "Core",
    archiveEnabled: false,
    archiveMode: "encrypted",
    archiveRetentionDays: 30,
    archiveQuotaBytes: 0,
    recoveryMode: "none",
    orgRecoveryPublicKey: null,
    storageConfigured: true,
    ...overrides,
  };
}

function makeArchives(archives: WorkspaceArchivesResponse["archives"] = []): WorkspaceArchivesResponse {
  return {
    archives,
    totalBytes: archives.reduce((sum, item) => sum + item.totalBytes, 0),
    quotaBytes: 0,
  };
}

describe("ArchiveSettingsSection", () => {
  it("requires explicit consent confirmation before enabling raw mode", async () => {
    let settings = makeSettings({ archiveEnabled: false, archiveMode: "encrypted" });
    const fetchMock = vi.fn<FetchArgs, Promise<Response>>(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/workspaces/ws-1/archive-settings") && (!init?.method || init.method === "GET")) {
        return new Response(JSON.stringify(settings), { status: 200 });
      }
      if (url.endsWith("/workspaces/ws-1/archive-settings") && init?.method === "PUT") {
        const body = JSON.parse(String(init.body)) as Partial<WorkspaceArchiveSettingsResponse>;
        settings = { ...settings, ...body };
        return new Response(JSON.stringify(settings), { status: 200 });
      }
      if (url.endsWith("/workspaces/ws-1/archives")) {
        return new Response(JSON.stringify(makeArchives()), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });

    render(
      <AppProvider value={{ store: setupStore(), controller: {} as unknown as Controller }}>
        <ArchiveSettingsSection workspace={WORKSPACE} canManage fetchImpl={fetchMock} />
      </AppProvider>,
    );

    const rawRadio = await screen.findByDisplayValue("relay:raw");
    fireEvent.click(rawRadio);
    fireEvent.click(screen.getByRole("button", { name: /save archive settings/i }));

    // Consent dialog must appear before any PUT is issued.
    expect(await screen.findByText(/enable plaintext relay archiving/i)).toBeDefined();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: /i understand, enable raw archiving/i }));
    await waitFor(() => {
      const put = fetchMock.mock.calls.find(([, init]) => init?.method === "PUT");
      expect(put).toBeDefined();
      expect(JSON.parse(String(put?.[1]?.body))).toMatchObject({
        archiveEnabled: true,
        archiveMode: "raw",
      });
    });
  });

  it("shows non-retroactivity confirmation when switching raw -> encrypted", async () => {
    let settings = makeSettings({ archiveEnabled: true, archiveMode: "raw" });
    const fetchMock = vi.fn<FetchArgs, Promise<Response>>(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/workspaces/ws-1/archive-settings") && (!init?.method || init.method === "GET")) {
        return new Response(JSON.stringify(settings), { status: 200 });
      }
      if (url.endsWith("/workspaces/ws-1/archive-settings") && init?.method === "PUT") {
        const body = JSON.parse(String(init.body)) as Partial<WorkspaceArchiveSettingsResponse>;
        settings = { ...settings, ...body };
        return new Response(JSON.stringify(settings), { status: 200 });
      }
      if (url.endsWith("/workspaces/ws-1/archives")) {
        return new Response(JSON.stringify(makeArchives()), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });

    render(
      <AppProvider value={{ store: setupStore(), controller: {} as unknown as Controller }}>
        <ArchiveSettingsSection workspace={WORKSPACE} canManage fetchImpl={fetchMock} />
      </AppProvider>,
    );

    const encRadio = await screen.findByDisplayValue("relay:encrypted");
    fireEvent.click(encRadio);
    fireEvent.click(screen.getByRole("button", { name: /save archive settings/i }));

    expect(await screen.findByText(/not retroactive/i)).toBeDefined();
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: /switch to encrypted/i }));
    await waitFor(() => {
      const put = fetchMock.mock.calls.find(([, init]) => init?.method === "PUT");
      expect(put).toBeDefined();
      expect(JSON.parse(String(put?.[1]?.body))).toMatchObject({
        archiveEnabled: true,
        archiveMode: "encrypted",
      });
    });
  });

  it("disables switching from encrypted to raw mode", async () => {
    const settings = makeSettings({ archiveEnabled: true, archiveMode: "encrypted" });
    const fetchMock = vi.fn<FetchArgs, Promise<Response>>(async (input) => {
      const url = String(input);
      if (url.endsWith("/workspaces/ws-1/archive-settings")) {
        return new Response(JSON.stringify(settings), { status: 200 });
      }
      if (url.endsWith("/workspaces/ws-1/archives")) {
        return new Response(JSON.stringify(makeArchives()), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });

    render(
      <AppProvider value={{ store: setupStore(), controller: {} as unknown as Controller }}>
        <ArchiveSettingsSection workspace={WORKSPACE} canManage fetchImpl={fetchMock} />
      </AppProvider>,
    );

    const rawRadio = (await screen.findByDisplayValue("relay:raw")) as HTMLInputElement;
    expect(rawRadio.disabled).toBe(true);
    expect(document.querySelector("[data-raw-forbidden-note]")).not.toBeNull();
  });

  it("lets the archive owner delete an archived session after confirmation", async () => {
    const settings = makeSettings({ archiveEnabled: false, archiveMode: "raw" });
    const archives = makeArchives([
      {
        id: "a-1",
        sessionId: "sess-owner",
        workspaceId: "ws-1",
        machineId: "m-1",
        ownerUserId: "u-owner",
        vendor: "claude",
        status: "complete",
        hasRawChunks: true,
        hasSealedChunks: false,
        chunkCount: 2,
        totalBytes: 2048,
        createdAt: 1700000000,
        updatedAt: 1700000100,
      },
      {
        id: "a-2",
        sessionId: "sess-other",
        workspaceId: "ws-1",
        machineId: "m-1",
        ownerUserId: "u-someone-else",
        vendor: "codex",
        status: "partial",
        hasRawChunks: false,
        hasSealedChunks: true,
        chunkCount: 1,
        totalBytes: 1024,
        createdAt: 1700000000,
        updatedAt: 1700000100,
      },
    ]);
    const fetchMock = vi.fn<FetchArgs, Promise<Response>>(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/workspaces/ws-1/archive-settings")) {
        return new Response(JSON.stringify(settings), { status: 200 });
      }
      if (url.endsWith("/workspaces/ws-1/archives")) {
        return new Response(JSON.stringify(archives), { status: 200 });
      }
      if (url.endsWith("/archives/sess-owner") && init?.method === "DELETE") {
        return new Response(JSON.stringify({ deleted: true, sessionId: "sess-owner", deletedObjects: 2 }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    });

    render(
      <AppProvider value={{ store: setupStore(), controller: {} as unknown as Controller }}>
        <ArchiveSettingsSection workspace={WORKSPACE} canManage fetchImpl={fetchMock} />
      </AppProvider>,
    );

    expect(await screen.findByText("sess-owner")).toBeDefined();
    expect(screen.getByText("sess-other")).toBeDefined();
    // Owner-only delete: present for sess-owner, absent for sess-other.
    expect(screen.queryByLabelText("Delete archive sess-other")).toBeNull();

    fireEvent.click(screen.getByLabelText("Delete archive sess-owner"));
    fireEvent.click(screen.getByRole("button", { name: /delete permanently/i }));

    await waitFor(() => {
      expect(fetchMock.mock.calls.some(([input, init]) => String(input).endsWith("/archives/sess-owner") && init?.method === "DELETE")).toBe(true);
    });
    await waitFor(() => expect(screen.queryByText("sess-owner")).toBeNull());
  });
});
