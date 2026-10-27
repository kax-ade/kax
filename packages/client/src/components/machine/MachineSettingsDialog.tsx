import { X } from "lucide-react";
import { useT } from "../../i18n/index.js";
import { Modal } from "../Modal.js";
import { Button } from "../ui/button.js";
import { MachineSettingsPage } from "../workspacePages/MachineSettingsPage.js";
import { closeMachineSettingsDialog, useMachineSettingsDialog } from "./machineSettingsDialogStore.js";
import { Tooltip } from "../ui/tooltip.js";

/**
 * Machine settings as a dialog of its own, beside App settings rather than inside it (owner,
 * 2026-10-20). Same frame and size as `SettingsModal`, so the two scopes read alike; the body is the
 * same `MachineSettingsPage` the editor area used to host, for any machine -- remote ones included,
 * each section keeping its own permission rules.
 *
 * Keyed on the machine and only the machine, for the reason the page host keyed it: a second machine
 * must not inherit the first's rail position, and the rail moving between agent pages must not
 * remount `ProvidersSection` and ask the machine again.
 */
export function MachineSettingsDialog({ fetchImpl }: { fetchImpl?: typeof fetch }) {
  const t = useT();
  const request = useMachineSettingsDialog();
  const title = request === undefined ? t("workspace.nav.machineSettings") : t("machine.settings.pageTitle", { machine: request.machineName });
  return (
    <Modal open={request !== undefined} title={title} onClose={closeMachineSettingsDialog}>
      {request !== undefined ? (
        <div className="flex h-[560px] max-h-[80vh] w-[820px] max-w-[90vw] flex-col" data-cadre-machine-settings={request.machineId}>
          <div className="flex items-center justify-between border-b border-divider px-4 py-2">
            <span className="truncate text-sm font-semibold">{title}</span>
            <Tooltip label={t("settings.modal.closeAria")}><Button variant="ghost" size="icon" aria-label={t("settings.modal.closeAria")} onClick={closeMachineSettingsDialog}>
              <X aria-hidden />
            </Button></Tooltip>
          </div>
          <div className="min-h-0 flex-1">
            <MachineSettingsPage key={request.machineId} route={request} {...(fetchImpl ? { fetchImpl } : {})} />
          </div>
        </div>
      ) : null}
    </Modal>
  );
}
