import { useState } from "react";
import type { Vendor } from "@cadre/protocol";
import { Modal } from "./Modal.js";
import { cn } from "../lib/utils.js";
import { AppearanceSettings } from "./settings/AppearanceSettings.js";
import { NotificationSettings } from "./settings/NotificationSettings.js";
import { EngineSettings } from "./settings/EngineSettings.js";
import { KeybindingsSettings } from "./settings/KeybindingsSettings.js";
import { AccountSettings } from "./settings/AccountSettings.js";
import { ExperimentsSettings } from "./settings/ExperimentsSettings.js";
import { AboutSettings } from "./settings/AboutSettings.js";
import { MachineSectionBody } from "./machine/MachineSectionBody.js";
import { GeneralSection } from "./machine/GeneralSection.js";
import { DAEMON_SECTIONS, EXPERIMENTAL_VENDORS, PROVIDER_VENDORS, VENDOR_LABELS, type MachineSettingsSection } from "./machine/sections.js";
import { MachineProviderIcon } from "./ProviderIcon.js";
import { ExperimentalBadge } from "./ExperimentalBadge.js";
import { Button } from "./ui/button.js";
import { useT, type MessageKey } from "../i18n/index.js";
import { useSessionState } from "../react/context.js";
import { LOCAL_CONTEXT_ID } from "../store/store.js";
import { useLocalMachineId } from "../store/localMachine.js";
import { usePlatform } from "../platform/context.js";
import { EYEBROW } from "./ui/typography.js";
import { NAV_ROW, navRowState } from "./ui/nav.js";
import { X } from "lucide-react";
import { QuickSetupButton } from "./settings/QuickSetupButton.js";
import { SettingsSectionPicker } from "./settings/SettingsSectionPicker.js";

/**
 * Which page of app settings a caller asks for.
 *
 * Two values are **aliases**, kept rather than removed because callers pass them and every one of
 * them still means what it meant:
 *
 * - `connection` (design 2026-09-06 §3) is what `AppShell`'s daemon routes, the home page and the
 *   daemon panel pass, and every one means "take me to the daemon" -- which is `engine`.
 * - `node` (design 2026-09-07 §D4) was Node.js as a page of its own under This machine. It is the
 *   same page, now one of this machine's sections rather than a peer of Engine, so the value lands on
 *   `machine` with the Node.js section open. `providers` is the same shape for the Providers group,
 *   landing on Claude, which is where the machine page's rail lands too.
 *
 * See {@link normalizeSection}.
 */
export type SettingsSection =
  | "engine" | "machine" | "appearance" | "notifications" | "keybindings" | "account" | "experiments" | "about"
  | "connection" | "node" | "providers";

/** The pages that really exist. The aliases are not among them. */
export type SettingsPage = Exclude<SettingsSection, "connection" | "node" | "providers">;

/** Where a caller lands: the page, and for `machine` which of its sections. */
export interface SettingsPlace {
  readonly page: SettingsPage;
  readonly section: MachineSettingsSection;
}

/**
 * Resolve what a caller asked for to a page that exists, and the section it opens on.
 *
 * Exported so it can be tested as the compatibility seam it is: the callers above must keep landing
 * where they meant to, and a test that only mounted the dialog would not say which value took them
 * there. The section defaults to General for every page but the Node.js alias, because that is where
 * the machine rail lands too.
 */
export function normalizeSection(section: SettingsSection): SettingsPlace {
  if (section === "connection") return { page: "engine", section: "general" };
  if (section === "node") return { page: "machine", section: "node" };
  if (section === "providers") return { page: "machine", section: "providers" };
  return { page: section, section: "general" };
}

/**
 * The rail, holding **keys rather than labels**: the array is module scope, so resolving the text
 * here would translate it once at import and pin the navigation to the launch language.
 */
const SECTIONS = [
  { id: "appearance", labelKey: "settings.modal.appearance" },
  { id: "notifications", labelKey: "settings.modal.notifications" },
  { id: "keybindings", labelKey: "settings.modal.keybindings" },
  { id: "account", labelKey: "settings.modal.account" },
  { id: "experiments", labelKey: "settings.modal.experiments" },
  { id: "about", labelKey: "settings.modal.about" },
] as const satisfies readonly { id: SettingsPage; labelKey: MessageKey }[];

/** Every ungrouped page's label, for the header above the open one. */
const LABELS: Record<Exclude<SettingsPage, "machine">, MessageKey> = {
  engine: "settings.modal.engine",
  appearance: "settings.modal.appearance",
  notifications: "settings.modal.notifications",
  keybindings: "settings.modal.keybindings",
  account: "settings.modal.account",
  experiments: "settings.modal.experiments",
  about: "settings.modal.about",
};

/** A rail row, in the dialog's own chrome: `bg-accent` selected, `hover:bg-accent` otherwise. */
const row = (here: boolean, indent: "none" | "group" | "nested") =>
  cn(NAV_ROW, indent === "none" ? "px-2" : indent === "group" ? "pl-5" : "pl-8", navRowState(here));

export function SettingsModal({
  open,
  onClose,
  initialSection = "machine",
}: {
  open: boolean;
  onClose: () => void;
  initialSection?: SettingsSection;
}) {
  const t = useT();
  const platform = usePlatform();
  const [page, setPage] = useState<SettingsPage>(normalizeSection(initialSection).page);
  /**
   * Which of this machine's sections is open, and which agent's page under Providers.
   *
   * The same pair `MachineSettingsPage` keeps, for the same reason: `ProvidersSection` stays at one
   * position in the tree while `vendor` moves, so React keeps the one instance -- and with it the one
   * `machine.providers.read` the whole group needs. Encoding the vendor in the section would remount
   * on every rail click and ask the machine again each time.
   */
  const [machineSection, setMachineSection] = useState<MachineSettingsSection>(normalizeSection(initialSection).section);
  const [vendor, setVendor] = useState<Vendor>("claude");
  /**
   * Follow the section a caller opens on **during render**, not in an effect.
   *
   * This component stays mounted while the dialog is closed, so `useState(initialSection)` only
   * ever reads the section the *app started* with. Opening on another one - which is what
   * `AppShell` does for the daemon routes, `openSettings("connection")` - therefore arrives as a
   * prop change on an already-mounted component, and an effect can only correct it *after* the
   * render it missed has been committed. The dialog was painted once on Appearance and then
   * swapped to Connection, in the one flow where the app opens Settings by itself rather than
   * because a user asked for a section.
   *
   * That flash was also a CI-only test failure, which is how it was found: `App.test.tsx` awaits
   * the close button and then reads the local-daemon block synchronously, and between those two
   * DOM states sat the Appearance commit. Testing Library's `findBy*` resolves on a
   * MutationObserver callback, so *which* of the two it lands on depends on how the runtime
   * orders one more macrotask - deterministic here, evidently not on the runner.
   *
   * The render-phase update is React's documented answer for exactly this ("adjusting state when
   * a prop changes"): the stale output is thrown away and this component re-rendered before
   * anything is committed, so the wrong section never reaches the DOM at all. `route` mirrors the
   * effect's dependency list, and the `open` guard mirrors its body: a section chosen from the
   * rail must survive re-renders while the dialog stays open.
   */
  const [route, setRoute] = useState({ open, initialSection });
  if (route.open !== open || route.initialSection !== initialSection) {
    setRoute({ open, initialSection });
    if (open) {
      const place = normalizeSection(initialSection);
      setPage(place.page);
      setMachineSection(place.section);
    }
  }

  /*
    The subject of This machine: the box this window runs on, as the local roster names it. The one
    place these features still ask which box that is (design 2026-09-07 §D5) -- the machine page
    never needs to, because every machine's settings are on that machine's own page.
  */
  const localMachineId = useLocalMachineId();
  const localMachineName = useSessionState((s) =>
    localMachineId === undefined ? undefined : s.contexts.get(LOCAL_CONTEXT_ID)?.machines.get(localMachineId)?.name,
  );

  const onMachine = page === "machine";
  const onProviders = onMachine && machineSection === "providers";
  const crumb = onMachine
    ? onProviders
      ? t("settings.modal.thisMachineProviderCrumb", { vendor: VENDOR_LABELS[vendor] })
      : t("settings.modal.thisMachineCrumb", { page: t(DAEMON_SECTIONS.find((s) => s.id === machineSection)?.labelKey ?? "settings.modal.engine") })
    : page === "engine"
      ? t("settings.modal.thisMachineCrumb", { page: t(LABELS.engine) })
      : t(LABELS[page]);

  const openMachine = (section: MachineSettingsSection, agent?: Vendor) => {
    setPage("machine");
    setMachineSection(section);
    if (agent !== undefined) setVendor(agent);
  };

  return (
    <Modal open={open} title={t("settings.modal.title")} onClose={onClose}>
      <div className="settings-frame flex h-[560px] max-h-[80vh] w-[820px] max-w-[90vw]">
        {/* `bg-accent`, not the `bg-background/40` this used to carry beside its rule: the dialog
            is `bg-background`, so a 40% wash of that token over itself is the same pixels, and with
            the rule gone the navigation had nothing left to separate it from the section it opens.
            The translucent accent is the one token that steps in from a dialog surface. */}
        <nav aria-label={t("settings.modal.navAria")} className="settings-rail scrollbar-monaco w-44 shrink-0 overflow-y-auto bg-accent p-2">
          <div className="px-2 pb-2 text-sm font-semibold">{t("settings.modal.title")}</div>

          {/*
            The group, and what is in it (design 2026-09-07 §D4): the engine on this box, then the
            sections of this box's configuration -- the *same* sections its Machine Settings page
            draws, from the same list, for the same machine. A heading rather than a row, as the
            machine page's Providers group is: the parent has nothing of its own to show, so the
            children carry `aria-current`.

            General leads the list. Engine recovery routes still open Engine directly.

            Indented rather than badged, exactly as the machine page's Providers group is: the rail
            stays well short of scrolling at `w-44`, so the structure can be spatial rather than a
            disclosure the reader has to open.
          */}
          <div
            id="settings-this-machine-group"
            className={`${EYEBROW} px-2 py-1`}
          >
            {t("settings.modal.thisMachine")}
          </div>
          <div role="group" aria-labelledby="settings-this-machine-group" className="flex flex-col gap-0.5">
            <button
              type="button"
              aria-current={onMachine && machineSection === "general" ? "page" : undefined}
              className={row(onMachine && machineSection === "general", "group")}
              onClick={() => openMachine("general")}
            >
              {t("machine.settings.general")}
            </button>
            <button
              type="button"
              aria-current={page === "engine" ? "page" : undefined}
              className={row(page === "engine", "group")}
              onClick={() => setPage("engine")}
            >
              {t("settings.modal.engine")}
            </button>
            {DAEMON_SECTIONS.filter((s) => s.id !== "general").map((s) =>
              s.id === "providers" ? (
                <div key={s.id} className="pt-1">
                  <div
                    id="settings-providers-group"
                    className={`${EYEBROW} pl-5 pr-2 py-1`}
                  >
                    {t(s.labelKey)}
                  </div>
                  <div role="group" aria-labelledby="settings-providers-group" className="flex flex-col gap-0.5">
                    {PROVIDER_VENDORS.map((candidate) => {
                      const here = onProviders && candidate === vendor;
                      return (
                        <button
                          key={candidate}
                          type="button"
                          aria-current={here ? "page" : undefined}
                          className={cn(row(here, "nested"), "flex items-center gap-1.5")}
                          onClick={() => openMachine("providers", candidate)}
                        >
                          <MachineProviderIcon machineId={localMachineId ?? ""} vendor={candidate} />{VENDOR_LABELS[candidate]}
                          {/* The space is for the accessible name ("Gemini Experimental"); flex drops it visually. */}
                          {EXPERIMENTAL_VENDORS.has(candidate) ? <>{" "}<ExperimentalBadge /></> : null}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : (
                <button
                  key={s.id}
                  type="button"
                  aria-current={onMachine && machineSection === s.id ? "page" : undefined}
                  className={row(onMachine && machineSection === s.id, "group")}
                  onClick={() => openMachine(s.id)}
                >
                  {t(s.labelKey)}
                </button>
              ),
            )}
          </div>

          {/* The colours are the ones this rail already had: `bg-accent` for the selected row,
              `hover:bg-accent` for the rest. The token is translucent, so a second layer over an
              already-accent column darkens - which is what makes a selection visible here, and what
              `palette-alpha.spec.ts` measures to prove the token has not collapsed.

              An earlier revision moved them to the machine rail's `bg-background` pair for
              consistency. It reddened that suite, and it was a change nobody asked for: the request
              was for structure. Reverted. */}
          {SECTIONS.map((s) => (
            <button
              key={s.id}
              type="button"
              aria-current={s.id === page ? "page" : undefined}
              className={cn("mt-0.5", row(s.id === page, "none"))}
              onClick={() => setPage(s.id)}
            >
              {t(s.labelKey)}
            </button>
          ))}
        </nav>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex items-center justify-between px-4 py-2">
            {/* A breadcrumb on the grouped pages, because "Engine" or "General" alone would not say
                which of the three settings scopes this is. The machine page's Providers header does
                the same. */}
            <span className="settings-breadcrumb flex min-w-0 items-center gap-1.5 text-sm font-medium">{onProviders ? <MachineProviderIcon machineId={localMachineId ?? ""} vendor={vendor} /> : null}<span className="truncate">{crumb}</span></span>
            <SettingsSectionPicker
              value={onMachine ? onProviders ? `providers:${vendor}` : `machine:${machineSection}` : page}
              label={t("settings.modal.navAria")}
              choices={[
                { value: "machine:general", label: t("settings.modal.thisMachineCrumb", { page: t("machine.settings.general") }), onSelect: () => openMachine("general") },
                { value: "engine", label: t("settings.modal.thisMachineCrumb", { page: t(LABELS.engine) }), onSelect: () => setPage("engine") },
                ...DAEMON_SECTIONS.filter((s) => s.id !== "general").flatMap((s) => s.id === "providers"
                  ? PROVIDER_VENDORS.map((candidate) => ({ value: `providers:${candidate}`, label: t("settings.modal.thisMachineProviderCrumb", { vendor: VENDOR_LABELS[candidate] }), onSelect: () => openMachine("providers", candidate) }))
                  : [{ value: `machine:${s.id}`, label: t("settings.modal.thisMachineCrumb", { page: t(s.labelKey) }), onSelect: () => openMachine(s.id) }]),
                ...SECTIONS.map((s) => ({ value: s.id, label: t(s.labelKey), onSelect: () => setPage(s.id) })),
              ]}
            />
            <Button variant="ghost" size="icon" aria-label={t("settings.modal.closeAria")} onClick={onClose}>
              <X aria-hidden />
            </Button>
          </div>
          <div className="settings-content scrollbar-monaco min-h-0 flex-1 overflow-y-auto p-4">
            {page === "engine" ? <EngineSettings /> : null}
            {/*
              This box's sections, or -- with no local machine to be about (the web build, a daemon
              that has not connected) -- one sentence saying so and pointing at Engine, which is where
              that is fixed. A rail entry must never open onto a header and a close button.
            */}
            {onMachine ? (
              localMachineId === undefined ? (
                <p className="text-sm text-muted-foreground">{t("settings.modal.noLocalMachine")}</p>
              ) : machineSection === "general" ? (
                <GeneralSection machineId={localMachineId} machineName={localMachineName ?? localMachineId} />
              ) : (
                <MachineSectionBody
                  machineId={localMachineId}
                  machineName={localMachineName ?? localMachineId}
                  section={machineSection}
                  vendor={vendor}
                />
              )
            ) : null}
            {onMachine && machineSection === "general" && platform.hasLocalDaemon ? <div className="mt-6 border-t pt-4"><QuickSetupButton /></div> : null}
            {page === "appearance" ? <AppearanceSettings /> : null}
            {page === "notifications" ? <NotificationSettings /> : null}
            {page === "keybindings" ? <KeybindingsSettings /> : null}
            {page === "account" ? <AccountSettings /> : null}
            {page === "experiments" ? <ExperimentsSettings /> : null}
            {page === "about" ? <AboutSettings /> : null}
          </div>
        </div>
      </div>
    </Modal>
  );
}
