import { useEffect, useState } from "react";
import type { MachineInfo, Vendor } from "@cadre/protocol";
import type { Controller } from "../store/controller.js";
import type { PersistedRelayAccount } from "../store/context.js";
import {
  SpawnModeChoice,
  effectiveSpawnInterface,
  effectiveSpawnInterfaceFor,
  spawnModeArgs,
  vendorSupportsTerminal,
  type SpawnInterface,
} from "./SpawnModeChoice.js";
import { DEFAULT_TERMINAL_SIZE, sizeLabel, type TerminalSize } from "./terminalSize.js";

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
  /**
   * Which interface the next session is born with (§7.1) - the same choice `SpawnFlow` offers, and for
   * the same reason: `SpawnArgs.mode` has always accepted it, no spawn surface set it, so every session
   * started here was born `sdk` and could only reach a terminal through a T1 restart.
   *
   * One choice for the whole control rather than one per vendor, because here the vendor **is** the
   * button you press. `spawnModeArgs` reconciles the two at the click, and `vendorSupportsTerminal`
   * disables the buttons this choice cannot apply to instead of letting the daemon refuse them.
   */
  const [spawnInterface, setSpawnInterface] = useState<SpawnInterface>("chat");
  const [terminalSize, setTerminalSize] = useState<TerminalSize>(DEFAULT_TERMINAL_SIZE);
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
      <div className="flex flex-col gap-1 px-1 pb-2">
        <InterfaceRow
          vendors={LOCAL_VENDORS}
          value={effectiveSpawnInterfaceFor(LOCAL_VENDORS, spawnInterface)}
          size={terminalSize}
          onChange={setSpawnInterface}
          onSize={setTerminalSize}
        />
        <div className="flex flex-wrap gap-2">
          {LOCAL_VENDORS.map((vendor) => (
            <VendorSpawnButton
              key={vendor}
              vendor={vendor}
              chosen={effectiveSpawnInterfaceFor(LOCAL_VENDORS, spawnInterface)}
              size={terminalSize}
              onSpawn={(args) => controller.spawn(LOCAL_MACHINE_ID, vendor, cwd, args)}
            />
          ))}
        </div>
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
      {/*
        **One derived value for the whole surface**, handed to the radio group and to every button.
        `effectiveSpawnInterfaceFor` is applied in render rather than corrected in an effect, so the
        control and the args it will produce cannot disagree even for a frame.

        This used to be `key={effectiveMachineId}` in the belief that a remount would reset the choice
        when the machine changed. It could not: `spawnInterface` is *this* component's state, so keying a
        stateless child reset nothing, and switching from a Claude-capable machine to a Codex-only one
        left the group showing `Chat` while the buttons were still handed `"terminal"` and disabled
        themselves over it - a surface disagreeing with itself, which is what the derivation removes.
      */}
      <InterfaceRow
        vendors={vendors}
        value={effectiveSpawnInterfaceFor(vendors, spawnInterface)}
        size={terminalSize}
        onChange={setSpawnInterface}
        onSize={setTerminalSize}
      />
      <div className="flex flex-wrap gap-2">
        {vendors.map((vendor) => (
          <VendorSpawnButton
            key={vendor}
            vendor={vendor}
            chosen={effectiveSpawnInterfaceFor(vendors, spawnInterface)}
            size={terminalSize}
            onSpawn={(args) => {
              if (effectiveMachineId) controller.spawn(effectiveMachineId, vendor, cwd, args);
            }}
          />
        ))}
      </div>
    </div>
  );
}

/**
 * The interface choice, rendered only when there is a vendor to render it for.
 *
 * An empty `vendors` list means the selected machine advertised no capabilities, and then a radio group
 * offering to run *what* in a terminal would be a control over nothing - the vendor buttons beside it
 * are absent for the same reason.
 */
function InterfaceRow({
  vendors,
  value,
  size,
  onChange,
  onSize,
}: {
  vendors: readonly Vendor[];
  value: SpawnInterface;
  size: TerminalSize;
  onChange: (next: SpawnInterface) => void;
  onSize: (next: TerminalSize) => void;
}) {
  if (vendors.length === 0) return null;
  return <SpawnModeChoice vendors={vendors} value={value} size={size} onChange={onChange} onSize={onSize} />;
}

/**
 * `+ claude`, and what it will actually do.
 *
 * The vendor is the *button* on this surface, not a select, so this is where the interface choice and
 * the vendor finally meet - and where a choice that cannot apply has to be visible rather than silently
 * ignored. A `codex` button under a `terminal` selection is **disabled**, because the alternative is
 * spawning a chat session from a control that says "Terminal + chat": the daemon would accept it (it
 * would be sent without a mode) and the user would get a session with no terminal and no explanation.
 *
 * The label carries the size for the same reason `SpawnFlow`'s Spawn button does: this is the last
 * moment before a size is fixed for the life of the binding (§7.3).
 */
function VendorSpawnButton({
  vendor,
  chosen,
  size,
  onSpawn,
}: {
  vendor: Vendor;
  chosen: SpawnInterface;
  size: TerminalSize;
  onSpawn: (args: Record<string, unknown>) => void;
}) {
  const wantsTerminal = chosen === "terminal";
  const blocked = wantsTerminal && !vendorSupportsTerminal(vendor);
  const terminal = effectiveSpawnInterface(vendor, chosen) === "terminal";
  return (
    <button
      className={
        blocked
          ? "cursor-not-allowed rounded-md border border-border px-2 py-1 text-xs opacity-50"
          : "rounded-md border border-border px-2 py-1 text-xs hover:bg-accent"
      }
      disabled={blocked}
      /*
        Names the reason on the control itself. `title` rather than only the note above, because the
        note explains the *choice* while a reader hovering a greyed-out button is asking about the
        button - and a disabled button is not in the tab order, so this is the one place left to say it.
      */
      title={blocked ? `${vendor} cannot run in a terminal` : undefined}
      onClick={() => onSpawn(spawnModeArgs(vendor, chosen, size))}
    >
      + {vendor}
      {terminal ? <span className="pl-1 opacity-70">in a terminal at {sizeLabel(size)}</span> : null}
    </button>
  );
}
