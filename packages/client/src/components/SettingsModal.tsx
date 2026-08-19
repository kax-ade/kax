import { useEffect, useState } from "react";
import { Modal } from "./Modal.js";
import { cn } from "../lib/utils.js";
import { AppearanceSettings } from "./settings/AppearanceSettings.js";
import { ConnectionSettings } from "./settings/ConnectionSettings.js";
import { KeybindingsSettings } from "./settings/KeybindingsSettings.js";
import { AboutSettings } from "./settings/AboutSettings.js";
import { Button } from "./ui/button.js";
import { useT, type MessageKey } from "../i18n/index.js";

export type SettingsSection = "appearance" | "connection" | "keybindings" | "about";

/**
 * Holds keys, not labels. The array is module scope, so resolving the text here would translate it
 * once at import and leave the navigation in the launch language for the rest of the process.
 */
const SECTIONS = [
  { id: "appearance", labelKey: "settings.modal.appearance" },
  { id: "connection", labelKey: "settings.modal.connection" },
  { id: "keybindings", labelKey: "settings.modal.keybindings" },
  { id: "about", labelKey: "settings.modal.about" },
] as const satisfies readonly { id: SettingsSection; labelKey: MessageKey }[];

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
  const [section, setSection] = useState<SettingsSection>(initialSection);
  useEffect(() => {
    if (open) setSection(initialSection);
  }, [open, initialSection]);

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
            {section === "about" ? <AboutSettings /> : null}
          </div>
        </div>
      </div>
    </Modal>
  );
}
