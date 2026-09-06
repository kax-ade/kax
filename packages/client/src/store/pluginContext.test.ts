import { expect, it } from "vitest";
import { createSessionStore } from "./store.js";
it("writes a roster and its capability only into the response's connection", () => {
  const store = createSessionStore();
  const machine = { machineId: "same", name: "Mac", online: true, capabilities: [], lastSeenAt: "" };
  store.getState().setMachines([machine]);
  store.getState().setMachinePlugins("same", [], false);
  const server = { serverId: "relay-b", relayUrl: "https://relay.test", userId: "u", displayName: "User", publicKey: "pk", secretKey: "sk" };
  store.getState().ensureContextForServer(server);
  store.getState().setActiveScope({ contextId: server.serverId });
  store.getState().setMachines([machine]);
  store.getState().setMachinePlugins("same", [], true, server.serverId);
  expect(store.getState().machines.get("same")?.supportsProjectContext).toBe(true);
  expect(store.getState().contexts.get("local")?.machines.get("same")?.supportsProjectContext).toBe(false);
});
