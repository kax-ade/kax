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
 * The agents, in the order the rail lists them — and *all three* even where a machine cannot run
 * one, for the reason `ProvidersSection` gives: configuration is exactly what somebody does before a
 * vendor has ever run here.
 */
const PROVIDER_VENDORS: readonly Vendor[] = ["claude", "codex", "gemini"];

/** Product names, spelled the same in every language. `SessionPanel` keeps the same map. */
const VENDOR_LABELS: Record<Vendor, string> = { claude: "Claude", codex: "Codex", gemini: "Gemini" };

/**
 * Per-machine settings, opened from the gear on a machine row.
 *
 * The same box as `SettingsModal` -- same `Modal`, same 560x820, same navigation column with
 * `aria-current="page"` -- because they are one kind of thing seen at two scopes: this client and
 * one machine in it. Someone who has opened the other should not have to learn this one.
 *
 * The workspace scope left this family: it is `workspacePages/WorkspaceSettingsPage`, a page in the
 * editor area, because with Members split out of it there were four short sections and a nav column
 * whose whole job was hiding three headings you could otherwise see.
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
  /**
   * Which agent's page the rail opens on under Providers.
   *
   * `initialSection="providers"` is a *group* rather than a page now, so this is what turns it into
   * one. Left as the same prop name and the same default so that every caller which asked for the
   * Providers page still lands somewhere sensible.
   */
  initialVendor?: Vendor;
  /** A test seam, forwarded to the one section that talks to the relay over REST. */
  fetchImpl?: typeof fetch;
}) {
  const t = useT();
  const [section, setSection] = useState<MachineSection>(initialSection);
  /**
   * Which agent's page is open under Providers.
   *
   * Kept **beside** `section` rather than folded into it, and that is what makes the read lazy *and*
   * singular: `ProvidersSection` stays at the same position in the tree while this changes, so React
   * keeps the one instance -- and with it the one `machine.providers.read` the whole group needs.
   * Encoding the vendor in `section` would remount on every rail click and ask the machine again
   * each time, which is the regression a nested rail invites. Fenced by "asks the machine once,
   * however many agent pages are visited".
   */
  const [vendor, setVendor] = useState<Vendor>(initialVendor ?? "claude");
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
  const [route, setRoute] = useState({ open, initialSection, initialVendor });
  if (route.open !== open || route.initialSection !== initialSection || route.initialVendor !== initialVendor) {
    setRoute({ open, initialSection, initialVendor });
    if (open) {
      setSection(initialSection);
      // Only when the caller named one: a caller that opens Providers without saying which agent is
      // asking for "wherever I was", and jumping back to Claude would undo a rail click.
      if (initialVendor !== undefined) setVendor(initialVendor);
    }
  }

  const current = SECTIONS.find((s) => s.id === section) ?? SECTIONS[0];
  const providers = current.id === "providers";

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
          {SECTIONS.map((s) =>
            /*
              **Providers is a group, not a destination.** Each agent gets its own rail entry and its
              own page, because "how does this machine sign in to Claude" and "…to Codex" are two
              settings rather than two tabs of one. A parent that were *also* clickable would have to
              invent a fourth thing to show, so the heading is a label and the three children carry
              `aria-current`.
            */
            s.id === "providers" ? (
              <div key={s.id} className="pt-1">
                <div
                  id="machine-settings-providers-group"
                  className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground"
                >
                  {t(s.labelKey)}
                </div>
                <div
                  role="group"
                  aria-labelledby="machine-settings-providers-group"
                  className="flex flex-col gap-0.5"
                >
                  {PROVIDER_VENDORS.map((candidate) => {
                    const here = providers && candidate === vendor;
                    return (
                      <button
                        key={candidate}
                        type="button"
                        aria-current={here ? "page" : undefined}
                        // Indented rather than badged, which is the whole of the nesting cue: six
                        // rows at `w-44` in an 820px-wide dialog leave the rail well short of
                        // scrolling, so the structure can be spatial rather than a disclosure.
                        className={cn(
                          "w-full rounded-md py-1 pl-5 pr-2 text-left text-xs",
                          here ? "bg-background font-medium" : "hover:bg-background/60",
                        )}
                        onClick={() => {
                          setSection("providers");
                          setVendor(candidate);
                        }}
                      >
                        {VENDOR_LABELS[candidate]}
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : (
              <button
                key={s.id}
                type="button"
                aria-current={s.id === current.id ? "page" : undefined}
                // `bg-background` for the selected row, like `SettingsModal`: this column is
                // itself `bg-accent`, so accent on accent would make the selection invisible.
                className={cn(
                  "w-full rounded-md px-2 py-1 text-left text-xs",
                  s.id === current.id ? "bg-background font-medium" : "hover:bg-background/60",
                )}
                onClick={() => setSection(s.id)}
              >
                {t(s.labelKey)}
              </button>
            ),
          )}
        </nav>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex items-center justify-between px-4 py-2">
            {/* A breadcrumb on the provider pages, because "Claude" alone would not say which of
                the three settings scopes this dialog is. */}
            <span className="text-sm font-medium">
              {providers
                ? t("machine.settings.providerCrumb", { vendor: VENDOR_LABELS[vendor] })
                : t(current.labelKey)}
            </span>
            <Button variant="ghost" size="icon" aria-label={t("machine.settings.closeAria")} onClick={onClose}>
              <span aria-hidden>&times;</span>
            </Button>
          </div>
          <div className="scrollbar-monaco flex-1 overflow-y-auto p-4">
            {current.id === "folders" ? (
              <LocalFoldersSection machineId={machineId} machineName={machineName} />
            ) : null}
            {/*
              Mounted only while one of its pages is current, which is what makes its read lazy: the
              section fires `machine.providers.read` on mount, and rendering both sections would send
              that command to every machine whose gear anybody ever clicked.

              **One element for all three agents, not one per rail entry.** Only `vendor` changes as
              the rail moves inside the group, so React reconciles rather than remounts and the read
              happens once for the whole group -- which is what the tab strip this replaced gave for
              free and a page-per-agent would otherwise have thrown away.
            */}
            {providers ? (
              <ProvidersSection machineId={machineId} machineName={machineName} vendor={vendor} />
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
