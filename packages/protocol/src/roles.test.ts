import { describe, it, expect } from "vitest";
import { ClientCommand, DaemonEvent, Role, RoleGrant, PresenceViewer } from "./index.js";

describe("phase 3d role schemas", () => {
  it("Role parses the three roles", () => {
    expect(Role.options).toEqual(["owner", "collaborator", "observer"]);
  });

  it("parses role.grant and accepts it in the command union", () => {
    const cmd = { type: "role.grant", sessionId: "s-1", userId: "u-2", role: "observer" };
    expect(RoleGrant.parse(cmd)).toEqual(cmd);
    expect(ClientCommand.parse(cmd)).toEqual(cmd);
  });

  it("PresenceViewer parses with and without a role (role is optional)", () => {
    expect(PresenceViewer.parse({ userId: "u-1", name: "Alice", role: "owner" })).toEqual({ userId: "u-1", name: "Alice", role: "owner" });
    expect(PresenceViewer.parse({ userId: "u-1", name: "Alice" })).toEqual({ userId: "u-1", name: "Alice" });
  });

  it("a presence event with role-bearing viewers parses + is in the event union", () => {
    const ev = { type: "presence", sessionId: "s-1", viewers: [{ userId: "u-1", name: "Alice", role: "owner" }] };
    expect(DaemonEvent.parse(ev)).toEqual(ev);
  });
});
