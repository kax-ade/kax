import { useState } from "react";
import { Modal } from "./Modal.js";
import { cn } from "../lib/utils.js";
import { AppearanceSettings } from "./settings/AppearanceSettings.js";
import { ConnectionSettings } from "./settings/ConnectionSettings.js";
import { KeybindingsSettings } from "./settings/KeybindingsSettings.js";
import { AccountSettings } from "./settings/AccountSettings.js";
import { AboutSettings } from "./settings/AboutSettings.js";
import { Button } from "./ui/button.js";
import { useT, type MessageKey } from "../i18n/index.js";

export type SettingsSection = "appearance" | "connection" | "keybindings" | "account" | "about";

/**
 * Holds keys, not labels. The array is module scope, so resolving the text here would translate it
 * once at import and leave the navigation in the launch language for the rest of the process.
 */
// Connection first: it is where a fresh install has something to do (the daemon, the machine's
// name, the Node runtime a plugin needs) and where every "why does this not work" route lands.
const SECTIONS = [
  { id: "connection", labelKey: "settings.modal.connection" },
  { id: "appearance", labelKey: "settings.modal.appearance" },
  { id: "keybindings", labelKey: "settings.modal.keybindings" },
  { id: "account", labelKey: "settings.modal.account" },
  { id: "about", labelKey: "settings.modal.about" },
] as const satisfies readonly { id: SettingsSection; labelKey: MessageKey }[];

export function SettingsModal({
  open,
  onClose,
  initialSection = "connection",
}: {
  open: boolean;
  onClose: () => void;
  initialSection?: SettingsSection;
}) {
  const t = useT();
  const [section, setSection] = useState<SettingsSection>(initialSection);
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
    if (open) setSection(initialSection);
  }

  const current = SECTIONS.find((s) => s.id === section) ?? SECTIONS[0];

  return (
    <Modal open={open} title={t("settings.modal.title")} onClose={onClose}>
      <div className="flex h-[560px] max-h-[80vh] w-[820px] max-w-[90vw]">
        {/* `bg-accent`, not the `bg-background/40` this used to carry beside its rule: the dialog
            is `bg-background`, so a 40% wash of that token over itself is the same pixels, and with
            the rule gone the navigation had nothing left to separate it from the section it opens.
            The translucent accent is the one token that steps in from a dialog surface. */}
        <nav aria-label={t("settings.modal.navAria")} className="scrollbar-monaco w-44 shrink-0 overflow-y-auto bg-accent p-2">
          <div className="px-2 pb-2 text-sm font-semibold">{t("settings.modal.title")}</div>
          {SECTIONS.map((s) => (
            <button
              key={s.id}
              aria-current={s.id === section ? "page" : undefined}
              className={cn("w-full rounded-md px-2 py-1 text-left text-xs", s.id === section ? "bg-accent font-medium" : "hover:bg-accent")}
              onClick={() => setSection(s.id)}
            >
              {t(s.labelKey)}
            </button>
          ))}
        </nav>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex items-center justify-between px-4 py-2">
            <span className="text-sm font-medium">{t(current.labelKey)}</span>
            <Button variant="ghost" size="icon" aria-label={t("settings.modal.closeAria")} onClick={onClose}>
              <span aria-hidden>&times;</span>
            </Button>
          </div>
          <div className="scrollbar-monaco flex-1 overflow-y-auto p-4">
            {section === "appearance" ? <AppearanceSettings /> : null}
            {section === "connection" ? <ConnectionSettings /> : null}
            {section === "keybindings" ? <KeybindingsSettings /> : null}
            {section === "account" ? <AccountSettings /> : null}
            {section === "about" ? <AboutSettings /> : null}
          </div>
        </div>
      </div>
    </Modal>
  );
}
