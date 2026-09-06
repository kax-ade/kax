import { useState } from "react";
import { Modal } from "./Modal.js";
import { cn } from "../lib/utils.js";
import { AppearanceSettings } from "./settings/AppearanceSettings.js";
import { EngineSettings } from "./settings/EngineSettings.js";
import { NodeRuntimeSettings } from "./settings/NodeRuntimeSettings.js";
import { KeybindingsSettings } from "./settings/KeybindingsSettings.js";
import { AccountSettings } from "./settings/AccountSettings.js";
import { AboutSettings } from "./settings/AboutSettings.js";
import { Button } from "./ui/button.js";
import { useT, type MessageKey } from "../i18n/index.js";

/**
 * Which page of app settings is open.
 *
 * `connection` is **retained as an alias** rather than removed (design 2026-09-06 §3). It is the
 * value four call sites pass -- `AppShell`'s three daemon routes, the machine page's General
 * section, and the local home page -- and every one of them means "take me to the daemon", which is
 * what `engine` is now called. Deleting the value would have turned one rename into five edits and a
 * type error at each; keeping it is one function at the door. See {@link normalizeSection}.
 */
export type SettingsSection = "engine" | "node" | "appearance" | "keybindings" | "account" | "about" | "connection";

/** The pages that really exist. `connection` is not one of them; it resolves to `engine`. */
export type SettingsPage = Exclude<SettingsSection, "connection">;

/**
 * Resolve what a caller asked for to a page that exists.
 *
 * Exported so it can be tested as the compatibility seam it is: the four callers above must keep
 * landing on the daemon, and a test that only mounted the dialog would not say which value took
 * them there.
 */
export function normalizeSection(section: SettingsSection): SettingsPage {
  return section === "connection" ? "engine" : section;
}

/**
 * The rail, holding **keys rather than labels**: the array is module scope, so resolving the text
 * here would translate it once at import and pin the navigation to the launch language.
 *
 * `THIS_MACHINE` is a group in the sense `ProvidersSection`'s is -- a heading that is *not* a
 * destination, with the pages indented beneath it. The parent has nothing of its own to show, so
 * making it clickable would need a fourth thing invented for it; the children carry
 * `aria-current`.
 *
 * The group is first, and for the reason Connection was first before it: it is where a fresh install
 * has something to do, and where every "why does this not work" route lands.
 */
const THIS_MACHINE = [
  { id: "engine", labelKey: "settings.modal.engine" },
  { id: "node", labelKey: "settings.modal.node" },
] as const satisfies readonly { id: SettingsPage; labelKey: MessageKey }[];

const SECTIONS = [
  { id: "appearance", labelKey: "settings.modal.appearance" },
  { id: "keybindings", labelKey: "settings.modal.keybindings" },
  { id: "account", labelKey: "settings.modal.account" },
  { id: "about", labelKey: "settings.modal.about" },
] as const satisfies readonly { id: SettingsPage; labelKey: MessageKey }[];

/** Every page's label, whichever list it is in — for the header above the open one. */
const LABELS: Record<SettingsPage, MessageKey> = {
  engine: "settings.modal.engine",
  node: "settings.modal.node",
  appearance: "settings.modal.appearance",
  keybindings: "settings.modal.keybindings",
  account: "settings.modal.account",
  about: "settings.modal.about",
};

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
  const [section, setSection] = useState<SettingsPage>(normalizeSection(initialSection));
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
    if (open) setSection(normalizeSection(initialSection));
  }

  return (
    <Modal open={open} title={t("settings.modal.title")} onClose={onClose}>
      <div className="flex h-[560px] max-h-[80vh] w-[820px] max-w-[90vw]">
        {/* `bg-accent`, not the `bg-background/40` this used to carry beside its rule: the dialog
            is `bg-background`, so a 40% wash of that token over itself is the same pixels, and with
            the rule gone the navigation had nothing left to separate it from the section it opens.
            The translucent accent is the one token that steps in from a dialog surface. */}
        <nav aria-label={t("settings.modal.navAria")} className="scrollbar-monaco w-44 shrink-0 overflow-y-auto bg-accent p-2">
          <div className="px-2 pb-2 text-sm font-semibold">{t("settings.modal.title")}</div>

          {/*
            The group, and the reason it is not one more row: "the daemon on this box" and "the Node
            that daemon runs services with" are two settings rather than two halves of one, and the
            single column they shared held seven unrelated things under a word that described two of
            them (design 2026-09-06 §1).

            Indented rather than badged, exactly as the machine page's Providers group is: six rows
            at `w-44` leave the rail well short of scrolling, so the structure can be spatial rather
            than a disclosure the reader has to open.
          */}
          <div
            id="settings-this-machine-group"
            className="px-2 py-1 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground"
          >
            {t("settings.modal.thisMachine")}
          </div>
          <div role="group" aria-labelledby="settings-this-machine-group" className="flex flex-col gap-0.5">
            {THIS_MACHINE.map((s) => (
              <button
                key={s.id}
                type="button"
                aria-current={s.id === section ? "page" : undefined}
                className={cn(
                  "w-full rounded-md py-1 pl-5 pr-2 text-left text-xs",
                  s.id === section ? "bg-accent font-medium" : "hover:bg-accent",
                )}
                onClick={() => setSection(s.id)}
              >
                {t(s.labelKey)}
              </button>
            ))}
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
              aria-current={s.id === section ? "page" : undefined}
              className={cn(
                "mt-0.5 w-full rounded-md px-2 py-1 text-left text-xs",
                s.id === section ? "bg-accent font-medium" : "hover:bg-accent",
              )}
              onClick={() => setSection(s.id)}
            >
              {t(s.labelKey)}
            </button>
          ))}
        </nav>
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex items-center justify-between px-4 py-2">
            {/* A breadcrumb on the two grouped pages, because "Engine" alone would not say which of
                the three settings scopes this is. The machine page's Providers header does the same. */}
            <span className="text-sm font-medium">
              {section === "engine" || section === "node"
                ? t("settings.modal.thisMachineCrumb", { page: t(LABELS[section]) })
                : t(LABELS[section])}
            </span>
            <Button variant="ghost" size="icon" aria-label={t("settings.modal.closeAria")} onClick={onClose}>
              <span aria-hidden>&times;</span>
            </Button>
          </div>
          <div className="scrollbar-monaco flex-1 overflow-y-auto p-4">
            {section === "engine" ? <EngineSettings /> : null}
            {/* `standalone`: as a page it must say something even when there is no runtime to
                configure, or the rail entry opens onto a header and a close button. */}
            {section === "node" ? <NodeRuntimeSettings standalone /> : null}
            {section === "appearance" ? <AppearanceSettings /> : null}
            {section === "keybindings" ? <KeybindingsSettings /> : null}
            {section === "account" ? <AccountSettings /> : null}
            {section === "about" ? <AboutSettings /> : null}
          </div>
        </div>
      </div>
    </Modal>
  );
}
