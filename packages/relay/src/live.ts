import { UplinkMessage, type RegistryEvent, type RegistrySession } from "@cadre/protocol";
import { type Server } from "socket.io";
import { type RelayAuth } from "./auth.js";
import { type RelayStore } from "./store.js";

export type LiveDeps = {
  store: RelayStore;
  auth: RelayAuth;
  online: Set<string>;
};

type MachineRow = Awaited<ReturnType<RelayStore["listMachines"]>>[number];

const toMachineInfo = (machine: MachineRow) => ({
  machineId: machine.id,
  name: machine.name,
  online: true,
  lastSeenAt: new Date(machine.lastSeenAt).toISOString(),
});

const sessionBelongsToMachine = (session: RegistrySession, machineId: string): boolean =>
  session.machineId === machineId;

export const attachLive = (io: Server, deps: LiveDeps): void => {
  const connections = new Map<string, number>();

  const broadcast = (event: RegistryEvent): void => {
    io.to("clients").emit("registry", event);
  };

  const upsertSession = async (machineId: string, session: RegistrySession): Promise<void> => {
    if (!sessionBelongsToMachine(session, machineId)) return;
    await deps.store.upsertSession(session);
    broadcast({ type: "registry.session.upsert", session });
  };

  const removeSession = async (machineId: string, sessionId: string): Promise<void> => {
    const sessions = await deps.store.listSessions(machineId);
    const session = sessions.find((candidate) => candidate.sessionId === sessionId);
    if (!session || !sessionBelongsToMachine(session, machineId)) return;
    await deps.store.removeSession(sessionId);
    broadcast({ type: "registry.session.removed", sessionId });
  };

  io.use((socket, next) => {
    void (async () => {
      const token = typeof socket.handshake.auth.token === "string" ? socket.handshake.auth.token : null;
      const principal = token ? await deps.auth.checkToken(token) : null;
      if (!principal) {
        next(new Error("unauthorized"));
        return;
      }
      socket.data.principal = principal;
      next();
    })().catch(() => next(new Error("unauthorized")));
  });

  io.on("connection", (socket) => {
    const principal = socket.data.principal;
    if (!principal) {
      socket.disconnect(true);
      return;
    }

    if (principal.kind === "user") {
      socket.join("clients");
      return;
    }

    const machineId = principal.id;
    const currentConnections = connections.get(machineId) ?? 0;
    connections.set(machineId, currentConnections + 1);

    const touched = deps.store.touchMachine(machineId, Date.now());
    if (currentConnections === 0) {
      deps.online.add(machineId);
      void touched
        .then(() => deps.store.listMachines())
        .then((machines) => {
          const machine = machines.find((candidate) => candidate.id === machineId);
          if (!machine) return;
          broadcast({ type: "registry.machine.online", machine: toMachineInfo(machine) });
        })
        .catch(() => undefined);
    } else {
      void touched.catch(() => undefined);
    }

    socket.on("uplink", (message: unknown) => {
      void (async () => {
        const parsed = UplinkMessage.safeParse(message);
        if (!parsed.success) return;

        switch (parsed.data.type) {
          case "uplink.hello":
            for (const session of parsed.data.sessions) {
              await upsertSession(machineId, session);
            }
            break;
          case "uplink.session.upsert":
            await upsertSession(machineId, parsed.data.session);
            break;
          case "uplink.session.removed":
            await removeSession(machineId, parsed.data.sessionId);
            break;
        }
      })().catch(() => undefined);
    });

    socket.on("disconnect", () => {
      void deps.store.touchMachine(machineId, Date.now()).catch(() => undefined);

      const remainingConnections = connections.get(machineId);
      if (remainingConnections === undefined) return;
      if (remainingConnections > 1) {
        connections.set(machineId, remainingConnections - 1);
        return;
      }

      connections.delete(machineId);
      deps.online.delete(machineId);
      broadcast({ type: "registry.machine.offline", machineId });
    });
  });
};
