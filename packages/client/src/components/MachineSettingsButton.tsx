import { Settings } from "lucide-react";
import { useState } from "react";
import { useT } from "../i18n/index.js";
import { MachineSettingsModal } from "./machine/MachineSettingsModal.js";
import { FOCUS_RING } from "./ui/focus.js";
import { HIT_TARGET_24 } from "./ui/hit-target.js";

/**
 * The gear on a machine row, and the modal it opens.
 *
 * Open state lives here rather than in `MachineSection` so that the header stays a layout of slots:
 * the gear and its destination are one unit, and hoisting the boolean would put a piece of machine
 * settings in a component whose job is the row.
 *
 * The modal is only *mounted* while open. `SettingsModal` and `WorkspaceSettingsModal` both stay
 * mounted and take an `open` prop, which is why both carry the render-phase re-seed described in
 * them -- but those are singletons, and this one is per machine, so a mounted-always version would
 * hold one modal and one `LocalFoldersSection` subscription per machine in the list.
 */
export function MachineSettingsButton({ machineId, name }: { machineId: string; name: string }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <>
      <button
        type="button"
        aria-label={t("session.chatList.machineSettingsAria", { machine: name })}
        title={t("session.chatList.machineSettingsTitle")}
        className={`shrink-0 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40 ${HIT_TARGET_24} ${FOCUS_RING}`}
        onClick={() => setOpen(true)}
      >
        <Settings className="h-3 w-3" aria-hidden />
      </button>
      {open ? (
        <MachineSettingsModal open machineId={machineId} machineName={name} onClose={() => setOpen(false)} />
      ) : null}
    </>
  );
}
