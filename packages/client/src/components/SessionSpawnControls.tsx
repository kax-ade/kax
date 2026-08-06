import { useEffect, useState } from "react";
import type { MachineInfo, Vendor } from "@cadre/protocol";
import type { Controller } from "../store/controller.js";
import type { PersistedRelayAccount } from "../store/context.js";

// D11: "local" - the daemon's own default machine id, and the id the synthesized local machine
// carries. "gui" matched no machine entry anywhere.
const LOCAL_MACHINE_ID = "local";
const LOCAL_VENDORS: Vendor[] = ["claude", "codex"];

export function SessionSpawnControls({
  controller,
  relayAccount,
  machines,
  cwd = ".",
}: {
  controller: Controller;
  relayAccount?: PersistedRelayAccount;
  machines: Map<string, MachineInfo>;
  cwd?: string;
}) {
  const [selectedMachineId, setSelectedMachineId] = useState("");
  const onlineMachines = [...machines.values()].filter((machine) => machine.online);
  const firstMachineId = onlineMachines[0]?.machineId ?? "";
  const effectiveMachineId = onlineMachines.some((machine) => machine.machineId === selectedMachineId)
    ? selectedMachineId
    : firstMachineId;
  const onlineMachineIds = onlineMachines.map((machine) => machine.machineId).join("\n");

  useEffect(() => {
    if (selectedMachineId !== effectiveMachineId) setSelectedMachineId(effectiveMachineId);
  }, [effectiveMachineId, selectedMachineId, onlineMachineIds]);

  if (!relayAccount) {
    return (
      <div className="flex gap-2 px-1 pb-2">
        {LOCAL_VENDORS.map((vendor) => (
          <button
            key={vendor}
            className="rounded-md border border-border px-2 py-1 text-xs hover:bg-accent"
            onClick={() => controller.spawn(LOCAL_MACHINE_ID, vendor, cwd)}
          >
            + {vendor}
          </button>
        ))}
      </div>
    );
  }

  const selectedMachine = machines.get(effectiveMachineId);
  const vendors = selectedMachine?.capabilities ?? [];

  return (
    <div className="flex flex-col gap-1 px-1 pb-2">
      {onlineMachines.length > 0 ? (
        <select
          aria-label="spawn machine"
          className="min-w-0 rounded-md border border-border bg-background px-2 py-1 text-xs"
          value={effectiveMachineId}
          onChange={(event) => setSelectedMachineId(event.target.value)}
        >
          {onlineMachines.map((machine) => (
            <option key={machine.machineId} value={machine.machineId}>
              {machine.name}
            </option>
          ))}
        </select>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {vendors.map((vendor) => (
          <button
            key={vendor}
            className="rounded-md border border-border px-2 py-1 text-xs hover:bg-accent"
            onClick={() => {
              if (effectiveMachineId) controller.spawn(effectiveMachineId, vendor, cwd);
            }}
          >
            + {vendor}
          </button>
        ))}
      </div>
    </div>
  );
}
