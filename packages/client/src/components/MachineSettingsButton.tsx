import { Settings } from "lucide-react";
import { useT } from "../i18n/index.js";
import { FOCUS_RING } from "./ui/focus.js";

/**
 * The gear on a machine row.
 *
 * A stub that renders and does nothing. Track C of the 2026-08-21 design opens
 * `MachineSettingsModal` from it -- "Local folders" and "Models" for this machine.
 *
 * Disabled rather than absent, and that is the honest state: the affordance is real and its
 * destination is not built yet, so a control that looks clickable and answers nothing would be the
 * worse lie. Track C removes the `disabled` in the same commit that gives it somewhere to go.
 */
export function MachineSettingsButton({ machineId, name }: { machineId: string; name: string }) {
  const t = useT();
  void machineId;
  return (
    <button
      type="button"
      disabled
      aria-label={t("session.chatList.machineSettingsAria", { machine: name })}
      title={t("session.chatList.machineSettingsTitle")}
      className={`shrink-0 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40 ${FOCUS_RING}`}
    >
      <Settings className="h-3 w-3" aria-hidden />
    </button>
  );
}
