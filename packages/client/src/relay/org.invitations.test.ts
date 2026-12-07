import { describe, expect, it, vi } from "vitest";
import {
  acceptWorkspaceInvitation,
  createWorkspaceInvitation,
  createWorkspaceJoinRequest,
  decideWorkspaceJoinRequest,
  declineWorkspaceInvitation,
  listMyInvitations,
  listPublicWorkspaces,
  listWorkspaceInvitations,
  listWorkspaceJoinRequests,
  updateWorkspace,
} from "./org.js";
import type { RelayUser } from "../store/store.js";

const relayUser: RelayUser = {
  relayUrl: "https://relay.example.test",
  userId: "u-1",
  displayName: "Alice",
  publicKey: "pk-1",
  secretKey: "sk-1",
};

vi.mock("@cadre/transport/client", () => ({
  relayAuthenticate: vi.fn(async () => "tok-1"),
}));

function stubFetch(payload: unknown): typeof fetch {
  return vi.fn(async () =>
    new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  ) as unknown as typeof fetch;
}

describe("addressed invitations and public workspaces client helpers", () => {
  it("calls the addressed invitation endpoints with expected method, path, and body", async () => {
    const f = stubFetch({ id: "inv-1" });
    await createWorkspaceInvitation(relayUser, "ws-1", { email: "bob@example.test", role: "member" }, f);
    expect(f).toHaveBeenCalledWith(
      "https://relay.example.test/workspaces/ws-1/invitations",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ email: "bob@example.test", role: "member" }),
      }),
    );

    const fList = stubFetch([]);
    await listWorkspaceInvitations(relayUser, "ws-1", fList);
    expect(fList).toHaveBeenCalledWith("https://relay.example.test/workspaces/ws-1/invitations", expect.any(Object));

    const fMine = stubFetch([]);
    await listMyInvitations(relayUser, fMine);
    expect(fMine).toHaveBeenCalledWith("https://relay.example.test/invitations", expect.any(Object));

    const fAccept = stubFetch({ workspaceId: "ws-1" });
    await acceptWorkspaceInvitation(relayUser, "inv-1", fAccept);
    expect(fAccept).toHaveBeenCalledWith(
      "https://relay.example.test/invitations/inv-1/accept",
      expect.objectContaining({ method: "POST" }),
    );

    const fDecline = stubFetch({ ok: true });
    await declineWorkspaceInvitation(relayUser, "inv-1", fDecline);
    expect(fDecline).toHaveBeenCalledWith(
      "https://relay.example.test/invitations/inv-1/decline",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("calls the public workspace and join request endpoints", async () => {
    const fUpdate = stubFetch({ workspaceId: "ws-1" });
    await updateWorkspace(relayUser, "ws-1", { visibility: "public", description: "Open" }, fUpdate);
    expect(fUpdate).toHaveBeenCalledWith(
      "https://relay.example.test/workspaces/ws-1",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ visibility: "public", description: "Open" }),
      }),
    );

    const fPub = stubFetch([]);
    await listPublicWorkspaces(relayUser, fPub);
    expect(fPub).toHaveBeenCalledWith("https://relay.example.test/workspaces/public", expect.any(Object));

    const fReq = stubFetch({ id: "jr-1" });
    await createWorkspaceJoinRequest(relayUser, "ws-1", "Hi!", fReq);
    expect(fReq).toHaveBeenCalledWith(
      "https://relay.example.test/workspaces/ws-1/join-requests",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ message: "Hi!" }),
      }),
    );

    const fListReq = stubFetch([]);
    await listWorkspaceJoinRequests(relayUser, "ws-1", fListReq);
    expect(fListReq).toHaveBeenCalledWith("https://relay.example.test/workspaces/ws-1/join-requests", expect.any(Object));

    const fDecide = stubFetch({ id: "jr-1", status: "approved" });
    await decideWorkspaceJoinRequest(relayUser, "ws-1", "u-2", "approve", fDecide);
    expect(fDecide).toHaveBeenCalledWith(
      "https://relay.example.test/workspaces/ws-1/join-requests/u-2",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ decision: "approve" }),
      }),
    );
  });
});
