/**
 * The composer's **Enhance prompt** action (#1001).
 *
 * A sparkle button beside the model picker -- where the reference UX in #114 puts it -- that sends
 * the draft to the chat's machine (`prompt.enhance`) and puts the rewritten prompt back **in the
 * composer, for review**. Nothing is ever sent by this: the reader edits or sends it themselves, and
 * one click on the undo button beside it restores the draft as it was.
 *
 * - **Where it runs** is the machine the chat is on (a session's machine, or the machine a new chat
 *   will start on), with that machine's own provider and credits. That is why it appears only where
 *   the machine says it is ready *and* the reader may run agents there: an observer sees nothing.
 * - **While it runs** the sparkle becomes a spinner that cancels on click, and the shortcut does the
 *   same. The draft is left alone until an answer arrives.
 * - **The composer is found from the button**, never as "the first composer on the page": a split
 *   editor has several, and the answer belongs to this one. Both composers mark their card
 *   `data-cadre-composer-root` and their field `data-cadre-composer`, so one component serves both.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useAuiState } from "@cadre/assistant-ui-base";
import { Loader2, Sparkles, Undo2 } from "lucide-react";
import { providerLabel, type PromptEnhanceResultMsg } from "@cadre/protocol";
import { useController, useSessionState } from "../react/context.js";
import { matchesChord } from "../hooks/useKeybindings.js";
import { DEFAULT_KEYBINDINGS } from "../store/store.js";
import { useT } from "../i18n/index.js";
import { cn } from "../lib/utils.js";
import { COMPOSER_ICON_BUTTON } from "./composer-chrome.js";
import { useMachineAccessState } from "./MachinePermissionIcon.js";
import { usePromptEnhancement } from "./usePromptEnhancement.js";
import { COMPOSER_FOCUS_ATTR } from "./transcript/Transcript.js";
import { Tooltip } from "./ui/tooltip.js";

/** The daemon's `DRAFT_MAX_CHARS`, for the truncation notice. */
const DRAFT_MAX_CHARS = 20000;

/** Product names, spelled the same in every language, for the provider-specific errors. */

function isMacPlatform(): boolean {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform);
}

const MAC_MODIFIER_GLYPHS: Readonly<Record<string, string>> = { Ctrl: "⌃", Alt: "⌥", Shift: "⇧", Meta: "⌘" };

/**
 * A combo as `eventToCombo` records it (`Meta+Shift+E`), written the way this platform writes one:
 * `⌘⇧E` on macOS, `Ctrl+Shift+E` elsewhere. A single-character key is shown in upper case either way.
 */
export function enhanceShortcutLabel(combo: string): string {
  const parts = combo.split("+");
  // `+` itself is a key: `Ctrl++` splits into ["Ctrl", "", ""].
  const key = parts.length > 1 && parts.at(-1) === "" ? "+" : parts.at(-1) ?? "";
  const modifiers = parts.slice(0, key === "+" ? -2 : -1);
  const shown = key.length === 1 ? key.toUpperCase() : key;
  return isMacPlatform()
    ? `${modifiers.map((part) => MAC_MODIFIER_GLYPHS[part] ?? part).join("")}${shown}`
    : [...modifiers, shown].join("+");
}

/**
 * Whether a keydown is the Enhance shortcut as configured.
 *
 * **The default keeps both modifiers.** Before the shortcut was rebindable it was Cmd *or* Ctrl +
 * Shift + E on every platform, so while `combo` is still the default the other modifier is accepted
 * too; a combo the reader chose is matched exactly (`matchesChord`, letter case aside).
 */
export function matchesEnhanceShortcut(event: KeyboardEvent, combo: string): boolean {
  if (matchesChord(event, combo)) return true;
  return combo === DEFAULT_KEYBINDINGS.enhancePrompt
    && (event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey && event.key.toLowerCase() === "e";
}

/** The `aria-keyshortcuts` value for a combo: the ARIA spelling uses `Control`, not `Ctrl`. */
function ariaKeyShortcuts(combo: string): string {
  if (combo === DEFAULT_KEYBINDINGS.enhancePrompt) return "Meta+Shift+E Control+Shift+E";
  return combo.split("+").map((part) => (part === "Ctrl" ? "Control" : part)).join("+");
}

/**
 * Put `text` in the composer the way a keystroke would -- the same route `appendToComposer` takes, and
 * for its reason: the prototype's setter bypasses React's instrumented one, and the dispatched `input`
 * is what reaches the controlled field's own `onChange` (the store for a new chat, assistant-ui for a
 * session), so neither keeps its old string and puts it back on the next render.
 */
function replaceComposerText(field: HTMLTextAreaElement, text: string, caret: "start" | "end"): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  if (setter === undefined) return;
  setter.call(field, text);
  field.dispatchEvent(new Event("input", { bubbles: true }));
  // Focus only if the reader is still in this composer (or nowhere): an answer that arrives while
  // they type in another pane must not pull their keystrokes into this one.
  const active = document.activeElement;
  const root = field.closest("[data-cadre-composer-root]");
  if (active === null || active === document.body || (root !== null && root.contains(active))) {
    field.focus();
    const at = caret === "start" ? 0 : text.length;
    field.setSelectionRange(at, at);
  }
  // A rewrite is there to be read from its first line; parking the caret at the end would open a
  // long one scrolled to its bottom with the beginning out of sight.
  if (caret === "start") field.scrollTop = 0;
}

type Notice = { kind: "status" | "alert"; text: string };

export interface EnhancePromptButtonProps {
  /** The machine the enhancement runs on. */
  machineId: string;
  /** The draft as the composer holds it now; watched so the undo is dropped once the draft is sent. */
  draft: string;
  /** Where the prompt is going, e.g. "Claude Code session in ~/src/app". Background for the model. */
  context?: string;
  /** Off while the composer cannot send at all (a running turn, a read-only pane). */
  disabled?: boolean;
}

export function EnhancePromptButton({ machineId, draft, context, disabled = false }: EnhancePromptButtonProps) {
  const t = useT();
  const controller = useController();
  const snapshot = usePromptEnhancement(machineId);
  /*
    **Confirmed** permission to run agents, not the optimistic `useMachineWritable`: that one also
    passes while access is still being checked, which is right for a settings form and wrong for a
    paid action -- an observer would be offered a working-looking button until the answer landed.
  */
  const access = useMachineAccessState(machineId);
  const mayRun = access === "local" || access === "write";
  const anchor = useRef<HTMLSpanElement>(null);
  const [running, setRunning] = useState(false);
  /** The draft before the last enhancement, while undo is on offer. */
  const [original, setOriginal] = useState<string | undefined>(undefined);
  const [notice, setNotice] = useState<Notice | undefined>(undefined);
  const abort = useRef<AbortController | undefined>(undefined);

  const field = useCallback((): HTMLTextAreaElement | null => {
    const root = anchor.current?.closest("[data-cadre-composer-root]") ?? null;
    return root?.querySelector<HTMLTextAreaElement>(`textarea[${COMPOSER_FOCUS_ATTR}]`) ?? null;
  }, []);

  /** What the reader should read about a failed enhancement. The draft is untouched in every case. */
  const explain = useCallback(
    (result: PromptEnhanceResultMsg): string => {
      const provider = result.vendor === undefined ? "" : providerLabel(result.vendor) ?? "";
      const message = result.error?.message ?? "";
      switch (result.error?.code) {
        case "refused": return t("session.enhance.refused");
        case "disabled": return t("session.enhance.disabled");
        case "no-model": return t("session.enhance.noModel");
        case "provider-missing": return t("session.enhance.providerMissing");
        case "not-signed-in": return t("session.enhance.notSignedIn", { provider, message });
        case "model-unavailable": return t("session.enhance.modelUnavailable", { provider, message });
        case "timeout": return t("session.enhance.timeout");
        case "busy": return t("session.enhance.busy");
        case "empty": return t("session.enhance.empty");
        default: return t("session.enhance.failed", { message });
      }
    },
    [t],
  );

  const run = useCallback(async () => {
    const node = field();
    const text = node?.value ?? draft;
    if (text.trim() === "" || running) return;
    const controllerForRun = new AbortController();
    abort.current = controllerForRun;
    setRunning(true);
    setNotice(undefined);
    // A new run supersedes the last one's undo: that original belongs to a message this run may not
    // even be about, and restoring it later could replace newer words. (Raised by an independent
    // review.)
    setOriginal(undefined);
    try {
      const result = await controller.enhancePrompt(machineId, text, {
        ...(context === undefined ? {} : { context }),
        signal: controllerForRun.signal,
      });
      if (result.outcome === "ok" && result.text !== undefined) {
        const target = field();
        /*
          **Never over a draft that moved on.** If the field no longer holds what was sent -- the
          reader kept typing, or sent it and started the next message -- the rewrite describes words
          that are no longer there, and writing it in would replace newer text without being asked.
          (Raised by an independent review.)
        */
        if ((target?.value ?? text) !== text) {
          setNotice({ kind: "status", text: t("session.enhance.changed") });
          return;
        }
        setOriginal(text);
        if (target !== null) replaceComposerText(target, result.text, "start");
        setNotice(
          result.truncated === true
            ? { kind: "status", text: t("session.enhance.truncated", { count: DRAFT_MAX_CHARS }) }
            : { kind: "status", text: t("session.enhance.done") },
        );
      } else if (result.outcome === "error") {
        setNotice({ kind: "alert", text: explain(result) });
      }
      // `cancelled`: the reader asked for nothing to change, and nothing did.
    } catch (err: unknown) {
      setNotice({
        kind: "alert",
        text: t("session.enhance.unreachable", { message: err instanceof Error ? err.message : String(err) }),
      });
    } finally {
      if (abort.current === controllerForRun) abort.current = undefined;
      setRunning(false);
    }
  }, [context, controller, draft, explain, field, machineId, running, t]);

  const cancel = useCallback(() => abort.current?.abort(), []);

  const undo = useCallback(() => {
    const node = field();
    if (node !== null && original !== undefined) replaceComposerText(node, original, "end");
    setOriginal(undefined);
    setNotice(undefined);
  }, [field, original]);

  // Once the draft is sent (the composer empties), there is nothing left to undo.
  useEffect(() => {
    if (draft.trim() !== "" || running) return;
    setOriginal(undefined);
    setNotice((current) => (current?.kind === "status" ? undefined : current));
  }, [draft, running]);

  // A pane that unmounts mid-run cancels its turn rather than leaving it to bill for nothing.
  useEffect(() => () => abort.current?.abort(), []);

  /** Whether a *new* enhancement may start. Cancel and undo of one already begun never depend on it. */
  const offered = snapshot?.ready === true && mayRun;
  /*
    Still rendered while a run or an undo is outstanding, even if the machine stops being ready: a
    settings change in another window must not take away the Cancel for a turn that is still billing,
    or the only way back to a draft the rewrite replaced. (Raised by an independent review.)
  */
  const shown = offered || running || original !== undefined;

  // The shortcut, scoped to this composer's card so a split editor's other pane does not answer it.
  const shortcut = useSessionState((s) => s.keybindings.enhancePrompt);
  useEffect(() => {
    if (!shown) return;
    const root = anchor.current?.closest("[data-cadre-composer-root]");
    if (!(root instanceof HTMLElement)) return;
    const onKey = (event: KeyboardEvent) => {
      if (!matchesEnhanceShortcut(event, shortcut)) return;
      event.preventDefault();
      /*
        **Claimed, not only prevented.** The binding is the reader's now, and one the field also
        answers -- Ctrl+Enter reaches its "Enter sends" -- would otherwise both enhance and send the
        draft, since React answers the field from a listener above this card and neither composer's
        send reads `defaultPrevented`. Stopping here keeps the keystroke from every handler above.
      */
      event.stopPropagation();
      if (running) cancel();
      else if (!disabled && offered) void run();
    };
    root.addEventListener("keydown", onKey);
    return () => root.removeEventListener("keydown", onKey);
  }, [cancel, disabled, offered, run, running, shortcut, shown]);

  if (!shown) return null;

  const empty = draft.trim() === "";
  const label = running ? t("session.enhance.cancel") : t("session.enhance.action", { shortcut: enhanceShortcutLabel(shortcut) });
  let noticeNode: ReactNode = null;
  if (notice !== undefined) {
    noticeNode = (
      <Tooltip label={notice.text} anchorClassName="min-w-0 max-w-[18rem]">
        <span
          role={notice.kind}
          data-testid="enhance-notice"
          className={cn(
            "min-w-0 max-w-[18rem] truncate text-xs",
            notice.kind === "alert" ? "text-destructive" : "text-muted-foreground",
          )}
        >
          {notice.text}
        </span>
      </Tooltip>
    );
  }
  return (
    <span ref={anchor} className="flex min-w-0 items-center gap-1" data-testid="enhance-prompt">
      {noticeNode}
      {running ? (
        <span role="status" className="sr-only">
          {t("session.enhance.running")}
        </span>
      ) : null}
      {original !== undefined && !running ? (
        <Tooltip label={t("session.enhance.undo")}><button
          type="button"
          className={COMPOSER_ICON_BUTTON}
          aria-label={t("session.enhance.undoAria")}
          onClick={undo}
        >
          <Undo2 className="h-3.5 w-3.5" aria-hidden />
        </button></Tooltip>
      ) : null}
      <Tooltip label={label}><button
        type="button"
        className={COMPOSER_ICON_BUTTON}
        aria-label={running ? t("session.enhance.cancelAria") : t("session.enhance.actionAria")}
        aria-busy={running}
        aria-keyshortcuts={ariaKeyShortcuts(shortcut)}
        disabled={!running && (disabled || empty || !offered)}
        onClick={() => (running ? cancel() : void run())}
      >
        {running ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
        ) : (
          <Sparkles className="h-3.5 w-3.5" aria-hidden />
        )}
      </button></Tooltip>
    </span>
  );
}

/**
 * The action in a **session's** composer, which reads its draft from assistant-ui's composer state
 * (the field is the library's, not the store's). Must render inside that composer.
 */
export function SessionEnhancePrompt(props: Omit<EnhancePromptButtonProps, "draft">) {
  const draft = useAuiState((s) => s.composer.text);
  return <EnhancePromptButton {...props} draft={draft} />;
}
