import { useState } from "react";
import { Modal } from "./Modal.js";
import { cn } from "../lib/utils.js";
import { AppearanceSettings } from "./settings/AppearanceSettings.js";
import { NotificationSettings } from "./settings/NotificationSettings.js";
import { EngineSettings } from "./settings/EngineSettings.js";
import { KeybindingsSettings } from "./settings/KeybindingsSettings.js";
import { AccountSettings } from "./settings/AccountSettings.js";
import { ExperimentsSettings } from "./settings/ExperimentsSettings.js";
import { AboutSettings } from "./settings/AboutSettings.js";
import { openMachineSettings } from "./workspacePages/route.js";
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
import { GearZeroAutomaticSettings } from "./settings/GearZeroAutomaticSettings.js";
import { SettingsSectionPicker } from "./settings/SettingsSectionPicker.js";

/**
 * Which page of app settings a caller asks for.
 *
 * Four values are **aliases**, kept rather than removed so an older caller still lands somewhere:
 *
 * - `connection` (design 2026-09-06 §3) is what `AppShell`'s daemon routes and the daemon panel
 *   pass, and every one means "take me to the daemon" -- which is `engine`.
 * - `machine`, `node` and `providers` named This machine's own sections, which are the Machine
 *   settings dialog's alone now (owner, 2026-10-20). They land on Engine, the one page App settings'
 *   This machine group still has; a caller that wants a machine section opens that dialog instead.
 *
 * See {@link normalizeSection}.
 */
export type SettingsSection =
  | "engine" | "machine" | "appearance" | "notifications" | "keybindings" | "account" | "experiments" | "about"
  | "connection" | "node" | "providers";

/** The pages that really exist. The aliases are not among them. */
export type SettingsPage = Exclude<SettingsSection, "connection" | "node" | "providers" | "machine">;

/** Where a caller lands. */
export interface SettingsPlace {
  readonly page: SettingsPage;
}

/**
 * Resolve what a caller asked for to a page that exists.
 *
 * Exported so it can be tested as the compatibility seam it is: the callers above must keep landing
 * where they meant to, and a test that only mounted the dialog would not say which value took them
 * there.
 */
export function normalizeSection(section: SettingsSection): SettingsPlace {
  if (section === "connection") return { page: "engine" };
  // This machine's own sections are the Machine settings dialog now (owner, 2026-10-20); App
  // settings keeps the engine, and its This machine group's door opens the dialog. The three
  // aliases that used to land on those sections land on the group's one page, Engine.
  if (section === "machine" || section === "node" || section === "providers") return { page: "engine" };
  return { page: section };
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
const LABELS: Record<SettingsPage, MessageKey> = {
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
  initialSection = "engine",
}: {
  open: boolean;
  onClose: () => void;
  initialSection?: SettingsSection;
}) {
  const t = useT();
  const platform = usePlatform();
  const [page, setPage] = useState<SettingsPage>(normalizeSection(initialSection).page);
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
    }
  }

  /*
    The subject of This machine: the box this window runs on, as the local roster names it. Its
    settings are the Machine settings dialog; this entry opens it, and `AppShell` closes this one.
  */
  const localMachineId = useLocalMachineId();
  const localMachineName = useSessionState((s) =>
    localMachineId === undefined ? undefined : s.contexts.get(LOCAL_CONTEXT_ID)?.machines.get(localMachineId)?.name,
  );
  const openThisMachine = localMachineId === undefined
    ? undefined
    : () => openMachineSettings({ machineId: localMachineId, machineName: localMachineName ?? localMachineId, section: "general" });
  const crumb = page === "engine" ? t("settings.modal.thisMachineCrumb", { page: t(LABELS.engine) }) : t(LABELS[page]);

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
            The group: the engine on this box, and a door to this box's Machine settings. Its own
            sections (General, Node.js, Agents, Prompt enhancement) used to be drawn here too; they
            are the Machine settings dialog's alone now (owner, 2026-10-20), so the door opens that
            dialog and `AppShell` closes this one -- one dialog at a time. A heading rather than a
            row, as before: the parent has nothing of its own to show.

            Indented rather than badged: the rail stays well short of scrolling at `w-44`, so the
            structure can be spatial rather than a disclosure the reader has to open.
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
              aria-current={page === "engine" ? "page" : undefined}
              className={row(page === "engine", "group")}
              onClick={() => setPage("engine")}
            >
              {t("settings.modal.engine")}
            </button>
            {/* A door, not a page: this machine's settings are their own dialog, which replaces this one. */}
            <button
              type="button"
              data-settings-open-machine=""
              {...(openThisMachine ? {} : { "aria-disabled": true, "aria-describedby": "settings-open-machine-reason", title: t("settings.modal.noLocalMachine") })}
              className={cn(row(false, "group"), !openThisMachine && "cursor-default opacity-50")}
              onClick={() => openThisMachine?.()}
            >
              {t("settings.modal.machineSettings")}
            </button>
            {openThisMachine ? null : <span id="settings-open-machine-reason" className="sr-only">{t("settings.modal.noLocalMachine")}</span>}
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
            {/* A breadcrumb on the grouped page, because "Daemon" alone would not say it is this
                machine's engine rather than an app-wide setting. */}
            <span className="settings-breadcrumb flex min-w-0 items-center gap-1.5 text-sm font-medium"><span className="truncate">{crumb}</span></span>
            <SettingsSectionPicker
              value={page}
              label={t("settings.modal.navAria")}
              choices={[
                { value: "engine", label: t("settings.modal.thisMachineCrumb", { page: t(LABELS.engine) }), onSelect: () => setPage("engine") },
                // Offered only when it can open: a picker option has no way to say why it cannot.
                ...(openThisMachine ? [{ value: "machine-settings", label: t("settings.modal.machineSettings"), onSelect: openThisMachine }] : []),
                ...SECTIONS.map((s) => ({ value: s.id, label: t(s.labelKey), onSelect: () => setPage(s.id) })),
              ]}
            />
            <Button variant="ghost" size="icon" aria-label={t("settings.modal.closeAria")} onClick={onClose}>
              <X aria-hidden />
            </Button>
          </div>
          <div className="settings-content scrollbar-monaco min-h-0 flex-1 overflow-y-auto p-4">
            {page === "engine" ? <EngineSettings /> : null}
            {page === "engine" && platform.hasLocalDaemon ? <div className="mt-6 border-t pt-4"><QuickSetupButton /></div> : null}
            {page === "appearance" ? <AppearanceSettings /> : null}
            {page === "notifications" ? <NotificationSettings /> : null}
            {page === "keybindings" ? <KeybindingsSettings /> : null}
            {page === "account" ? <><AccountSettings /><GearZeroAutomaticSettings /></> : null}
            {page === "experiments" ? <ExperimentsSettings /> : null}
            {page === "about" ? <AboutSettings /> : null}
          </div>
        </div>
      </div>
    </Modal>
  );
}
