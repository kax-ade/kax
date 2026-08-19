import { useState } from "react";
import { useController, useSessionState } from "../../react/context.js";
import { selectActiveServer } from "../../store/context.js";
import { SharePanel } from "../SharePanel.js";
import { Button } from "../ui/button.js";

/**
 * The machine roster for the **active** server, and per-machine sharing.
 *
 * Lifted out of the retired `RelayControls` popover, minus two things. The popover itself is gone,
 * because a page in a settings modal is already a place to stand. And `RelayOnlySwitch` is gone,
 * because it is a client-wide privacy setting that already lives in app Settings > Connection.
 *
 * `fetchImpl` is a test seam, threaded to `SharePanel`.
 *
 * "No active server" splits in two, and the two need different advice: on a server but looking at a
 * workspace it does not cover, or on no server at all. Telling someone already on a server to join one
 * is the same species of lie as the `/enroll/user` form this component used to carry.
 */
export function MachinesSection({ fetchImpl }: { fetchImpl?: typeof fetch }) {
  const server = useSessionState(selectActiveServer);
  const machines = useSessionState((s) => s.machines);
  const hasAnyServer = useSessionState((s) => s.servers.length > 0);
  const controller = useController();
  const [sharingMachineId, setSharingMachineId] = useState<string>();

  if (!server) {
    return (
      <div className="flex flex-col gap-1 text-sm">
        <p className="font-medium">{hasAnyServer ? "No server for this workspace" : "Not on a server"}</p>
        <p className="text-xs text-muted-foreground">
          {hasAnyServer
            ? "Machines and sharing belong to a server workspace. Pick or add one in the sidebar."
            : "Join a server from the corner of the rail to connect this desktop to one."}
        </p>
      </div>
    );
  }

  return (
    <div className="grid gap-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-medium">Machines</h3>
        <Button type="button" variant="outline" size="sm" onClick={() => void controller.connectRelayFanout()}>
          Connect
        </Button>
      </div>
      <ul>
        {[...machines.values()].map((machine) => (
          <li key={machine.machineId}>
            <div className="flex items-center">
              <div className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-sm">
                <span
                  aria-label={machine.online ? "online" : "offline"}
                  className={`h-2 w-2 rounded-full ${machine.online ? "bg-ok" : "bg-muted-foreground"}`}
                />
                <span>{machine.name}</span>
              </div>
              <button
                type="button"
                title={`share ${machine.name}`}
                className="rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-accent"
                onClick={() =>
                  setSharingMachineId((prev) => (prev === machine.machineId ? undefined : machine.machineId))
                }
              >
                share
              </button>
            </div>
            {machine.capabilities.length > 0 ? (
              <div className="flex flex-wrap gap-1 px-6 pb-1">
                {machine.capabilities.map((capability) => (
                  <span key={capability} className="rounded bg-accent px-1 text-[10px] text-muted-foreground">
                    {capability}
                  </span>
                ))}
              </div>
            ) : null}
            {sharingMachineId === machine.machineId ? (
              <SharePanel machineId={machine.machineId} fetchImpl={fetchImpl} />
            ) : null}
          </li>
        ))}
        {machines.size === 0 ? (
          <li className="px-2 py-1 text-xs text-muted-foreground">no machines paired</li>
        ) : null}
      </ul>
    </div>
  );
}
