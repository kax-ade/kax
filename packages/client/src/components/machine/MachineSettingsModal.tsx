import { useState } from "react";
import type { Vendor } from "@cadre/protocol";
import { useT, type MessageKey } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { Modal } from "../Modal.js";
import { Button } from "../ui/button.js";
import { LocalFoldersSection } from "./LocalFoldersSection.js";
import { ProvidersSection } from "./ProvidersSection.js";
import { PermissionsSection } from "./PermissionsSection.js";

/**
 * Which page of machine settings is open.
 *
 * Both of design 2026-08-21 §3.4's sections are here now. The union was written as a union of one
 * with the second one named, and the second one cost exactly what that note predicted: a member
 * here, an entry in {@link SECTIONS}, and one render line below.
 */
export type MachineSection = "folders" | "providers" | "permissions";

/**
 * Keys, not labels, and for the reason `SettingsModal` gives: the array is module scope, so
 * resolving the text here would translate it once at import and pin the rail to the launch language.
 */
const SECTIONS = [
  { id: "folders", labelKey: "machine.settings.folders" },
  { id: "providers", labelKey: "machine.settings.providers" },
  { id: "permissions", labelKey: "machine.settings.permissions" },
] as const satisfies readonly {
  id: MachineSection;
  labelKey: MessageKey;
}[];

/**
 * Per-machine settings, opened from the gear on a machine row.
 *
 * The same box as `SettingsModal` and `WorkspaceSettingsModal` -- same `Modal`, same 560x820, same
 * navigation column with `aria-current="page"` -- because they are one kind of thing seen at three
 * scopes: this client, the workspace it is looking at, and one machine in it. Someone who has opened
 * either of the others should not have to learn this one.
 */
export function MachineSettingsModal({
  open,
  machineId,
  machineName,
  onClose,
  initialSection = "folders",
  initialVendor,
  fetchImpl,
}: {
  open: boolean;
  machineId: string;
  /** What to call the machine in the rail heading and the section lead. */
  machineName: string;
  onClose: () => void;
  initialSection?: MachineSection;
  /** Which agent's tab the Providers page opens on. See `ProvidersSection`. */
  initialVendor?: Vendor;
  /** A test seam, forwarded to the one section that talks to the relay over REST. */
  fetchImpl?: typeof fetch;
}) {
  const t = useT();
  const [section, setSection] = useState<MachineSection>(initialSection);
  /**
   * Follow the section a caller opens on **during render**, not in an effect -- the argument is
   * `SettingsModal`'s and it is worth repeating rather than discovering again.
   *
   * This component stays mounted while the dialog is closed, so `useState(initialSection)` reads
   * only whatever section the app *started* with. A caller opening on a different one therefore
   * arrives as a prop change on an already-mounted component, and an effect can only correct that
   * *after* the render it missed has been committed: the dialog paints once on the wrong page and
   * then swaps. React's documented answer for "adjusting state when a prop changes" is this
   * render-phase update, which throws the stale output away before anything reaches the DOM.
   *
   * With one section the flash is currently unobservable. It is written this way anyway, because the
   * second section arrives with a caller that opens straight onto it (the composer's "Add folder…"
   * asks for Local folders while Models may be the remembered page), and the bug would then be
   * *introduced* by a change that looks like it is only adding a page.
   */
  const [route, setRoute] = useState({ open, initialSection });
  if (route.open !== open || route.initialSection !== initialSection) {
    setRoute({ open, initialSection });
    if (open) setSection(initialSection);
  }

  const current = SECTIONS.find((s) => s.id === section) ?? SECTIONS[0];

  return (
    <Modal open={open} title={t("machine.settings.title")} onClose={onClose}>
      <div className="flex h-[560px] max-h-[80vh] w-[820px] max-w-[90vw]">
        <nav
          aria-label={t("machine.settings.navAria")}
          className="scrollbar-monaco w-44 shrink-0 overflow-y-auto bg-accent p-2"
        >
          {/* The machine's name, not "Machine settings": the rail heading is the one place that says
              *which* machine is being configured, and a user with six of them needs it. */}
          <div className="truncate px-2 pb-2 text-sm font-semibold" title={machineId}>
            {machineName}
          </div>
          {SECTIONS.map((s) => (
            <button
              key={s.id}
              type="button"
              aria-current={s.id === current.id ? "page" : undefined}
              // `bg-background` for the selected row, like `WorkspaceSettingsModal`: this column is
              // itself `bg-accent`, so accent on accent would make the selection invisible.
              className={cn(
                "w-full rounded-md px-2 py-1 text-left text-xs",
                s.id === current.id ? "bg-background font-medium" : "hover:bg-background/60",
              )}
              onClick={() => setSection(s.id)}
            >
              {t(s.labelKey)}
            </button>
          ))}
        </nav>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex items-center justify-between px-4 py-2">
            <span className="text-sm font-medium">{t(current.labelKey)}</span>
            <Button variant="ghost" size="icon" aria-label={t("machine.settings.closeAria")} onClick={onClose}>
              <span aria-hidden>&times;</span>
            </Button>
          </div>
          <div className="scrollbar-monaco flex-1 overflow-y-auto p-4">
            {current.id === "folders" ? (
              <LocalFoldersSection machineId={machineId} machineName={machineName} />
            ) : null}
            {/*
              Mounted only while it is the current page, which is what makes its read lazy: the
              section fires `machine.providers.read` on mount, and rendering both sections would send
              that command to every machine whose gear anybody ever clicked.
            */}
            {current.id === "providers" ? (
              <ProvidersSection machineId={machineId} machineName={machineName} initialVendor={initialVendor} />
            ) : null}
            {/* Lazy for the same reason: this one reads the relay on mount, and an always-mounted
                copy would ask about every machine whose gear anybody ever clicked. */}
            {current.id === "permissions" ? (
              <PermissionsSection machineId={machineId} machineName={machineName} fetchImpl={fetchImpl} />
            ) : null}
          </div>
        </div>
      </div>
    </Modal>
  );
}
