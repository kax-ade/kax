import { useState } from "react";
import { Modal } from "./Modal.js";
import { cn } from "../lib/utils.js";
import { AppearanceSettings } from "./settings/AppearanceSettings.js";
import { NotificationSettings } from "./settings/NotificationSettings.js";
import { KeybindingsSettings } from "./settings/KeybindingsSettings.js";
import { AccountSettings } from "./settings/AccountSettings.js";
import { ExperimentsSettings } from "./settings/ExperimentsSettings.js";
import { AboutSettings } from "./settings/AboutSettings.js";
import { Button } from "./ui/button.js";
import { useT, type MessageKey } from "../i18n/index.js";
import { NAV_ROW, navRowState } from "./ui/nav.js";
import { X } from "lucide-react";
import { GearZeroAutomaticSettings } from "./settings/GearZeroAutomaticSettings.js";
import { SettingsSectionPicker } from "./settings/SettingsSectionPicker.js";
import { SETTINGS_DIALOG_SIZE } from "./settings/dialogSize.js";

/**
 * Which page of app settings a caller asks for.
 *
 * Four values are **aliases**, kept rather than removed so an older caller still lands somewhere:
 *
 * - `connection` and `engine` are what `AppShell`'s daemon routes pass. AppShell consumes those
 *   aliases before opening this modal and opens Machine settings › Daemon instead.
 * - `engine`, `machine`, `node` and `providers` are retired machine-scoped destinations. AppShell
 *   routes the daemon aliases to Machine settings; the remaining aliases land on Appearance here
 *   for callers that still send the old request.
 *
 * See {@link normalizeSection}.
 */
export type SettingsSection =
  | "engine" | "machine" | "appearance" | "notifications" | "keybindings" | "account" | "experiments" | "about"
  | "connection" | "node" | "providers";

/** The pages that really exist. The aliases are not among them. */
export type SettingsPage = Exclude<SettingsSection, "connection" | "node" | "providers" | "machine" | "engine">;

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
  // Machine-scoped settings have one home now. App settings keeps only app-wide pages.
  if (section === "connection" || section === "engine" || section === "machine" || section === "node" || section === "providers") return { page: "appearance" };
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
  initialSection = "appearance",
}: {
  open: boolean;
  onClose: () => void;
  initialSection?: SettingsSection;
}) {
  const t = useT();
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

  const crumb = t(LABELS[page]);

  return (
    <Modal open={open} title={t("settings.modal.title")} onClose={onClose}>
      <div className={cn("settings-frame flex", SETTINGS_DIALOG_SIZE)}>
        {/* `bg-accent`, not the `bg-background/40` this used to carry beside its rule: the dialog
            is `bg-background`, so a 40% wash of that token over itself is the same pixels, and with
            the rule gone the navigation had nothing left to separate it from the section it opens.
            The translucent accent is the one token that steps in from a dialog surface. */}
        <nav aria-label={t("settings.modal.navAria")} className="settings-rail scrollbar-monaco w-44 shrink-0 overflow-y-auto bg-accent p-2">
          <div className="px-2 pb-2 text-sm font-semibold">{t("settings.modal.title")}</div>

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
            {/* The app-wide page label stays visible above the content on wide and compact layouts. */}
            <span className="settings-breadcrumb flex min-w-0 items-center gap-1.5 text-sm font-medium"><span className="truncate">{crumb}</span></span>
            <SettingsSectionPicker
              value={page}
              label={t("settings.modal.navAria")}
              choices={SECTIONS.map((s) => ({ value: s.id, label: t(s.labelKey), onSelect: () => setPage(s.id) }))}
            />
            <Button variant="ghost" size="icon" aria-label={t("settings.modal.closeAria")} onClick={onClose}>
              <X aria-hidden />
            </Button>
          </div>
          <div className="settings-content scrollbar-monaco min-h-0 flex-1 overflow-y-auto p-4">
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
