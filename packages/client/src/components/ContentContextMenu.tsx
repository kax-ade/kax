import { ClipboardPaste, Copy, TextSelect, type LucideIcon } from "lucide-react";
import { Fragment, useEffect, useRef, useState } from "react";
import type { TFunction } from "i18next";
import { useT } from "../i18n/index.js";
import { reportWorkbenchProblem } from "../workbench/problems.js";
import { imageContextActions } from "./chatImages/imageContextActions.js";
import { fileLinkContextActions } from "./transcript/fileActions.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "./ui/dropdown-menu.js";
import { Tooltip } from "./ui/tooltip.js";

export interface ContentAction {
  label: string;
  icon: LucideIcon;
  disabled?: boolean;
  title?: string;
  actionId?: string;
  run: () => void | Promise<void>;
}

type TextField = HTMLTextAreaElement | HTMLInputElement;
const FIELD = 'textarea, input:not([type]), input:is([type="text"],[type="search"],[type="url"],[type="tel"],[type="password"])';
const EDITABLE = '[contenteditable]:not([contenteditable="false"])';
const TEXT_SCOPE = "[data-markdown], pre, [data-context-text], td, th";

function within(selection: Selection | null, scope: Element): boolean {
  return selection !== null && !selection.isCollapsed &&
    scope.contains(selection.anchorNode) && scope.contains(selection.focusNode);
}

function selectContents(scope: Element) {
  const range = document.createRange();
  range.selectNodeContents(scope);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

function fieldActions(field: TextField, t: TFunction): ContentAction[][] {
  const password = field instanceof HTMLInputElement && field.type === "password";
  const start = field.selectionStart ?? 0;
  const end = field.selectionEnd ?? start;
  const value = field.value;
  const selected = value.slice(start, end);
  const focus = () => field.focus({ preventScroll: true });
  return [[
    { label: t("common.contextMenu.copy"), icon: Copy, disabled: password || !selected,
      run: () => navigator.clipboard.writeText(selected) },
    { label: t("common.contextMenu.paste"), icon: ClipboardPaste, disabled: field.readOnly || field.disabled,
      run: async () => {
        const text = await navigator.clipboard.readText();
        if (!text || !field.isConnected || field.disabled || field.readOnly || field.value !== value) return;
        focus();
        field.setSelectionRange(start, end);
        if (document.execCommand?.("insertText", false, text)) return;
        // The browser command preserves undo. The fallback still notifies controlled inputs.
        const prototype = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const insert = text.slice(0, field.maxLength < 0 ? undefined : Math.max(0, field.maxLength - (value.length - end + start)));
        Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(field, value.slice(0, start) + insert + value.slice(end));
        field.setSelectionRange(start + insert.length, start + insert.length);
        field.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertFromPaste", data: insert }));
      } },
    { label: t("common.contextMenu.selectAll"), icon: TextSelect, disabled: field.disabled,
      run: () => { focus(); field.select(); } },
  ]];
}

function textActions(target: HTMLElement, t: TFunction): ContentAction[][] | undefined {
  const field = target.closest<TextField>(FIELD);
  if (field) return fieldActions(field, t);
  // Leave non-text widgets and inputs with platform-specific editing (e.g. date and number) alone.
  if (target.closest("input, select, [contenteditable=false]")) return undefined;
  const editable = target.closest<HTMLElement>(EDITABLE);
  // Prefer a deliberately scoped surface such as one markdown message or one code block.
  // Otherwise walk only through inline markup; don't promote an empty surface to the app shell.
  let scope: HTMLElement | null = editable ?? target.closest<HTMLElement>(TEXT_SCOPE);
  if (!scope) {
    for (let node: HTMLElement | null = target; node && node !== document.body; node = node.parentElement) {
      if ([...node.childNodes].some((child) => child.nodeType === Node.TEXT_NODE && child.textContent?.trim())) {
        scope = node;
        break;
      }
      if (getComputedStyle(node).display !== "inline") break;
    }
  }
  if (!scope || (!editable && !scope.textContent?.trim())) return undefined;
  const selection = window.getSelection();
  const selected = within(selection, scope) ? selection?.toString() : undefined;
  const range = editable && selection?.rangeCount && editable.contains(selection.anchorNode) &&
    editable.contains(selection.focusNode) ? selection.getRangeAt(0).cloneRange() : undefined;
  const actions: ContentAction[] = [{
    label: t("common.contextMenu.copy"), icon: Copy, disabled: Boolean(editable && !selected),
    run: () => navigator.clipboard.writeText(selected ?? scope.innerText ?? scope.textContent ?? ""),
  }];
  if (editable) actions.push({
    label: t("common.contextMenu.paste"), icon: ClipboardPaste,
    run: async () => {
      const text = await navigator.clipboard.readText();
      if (!text || !editable.isConnected || !editable.isContentEditable) return;
      editable.focus({ preventScroll: true });
      if (range && editable.contains(range.commonAncestorContainer)) {
        selection?.removeAllRanges();
        selection?.addRange(range);
      }
      if (!window.getSelection()?.rangeCount || !editable.contains(window.getSelection()?.focusNode ?? null)) return;
      if (!document.execCommand("insertText", false, text)) throw new Error(t("common.contextMenu.paste"));
    },
  });
  actions.push({
    label: t("common.contextMenu.selectAll"), icon: TextSelect,
    run: () => { editable?.focus({ preventScroll: true }); selectContents(scope); },
  });
  return [actions];
}

interface OpenMenu {
  id: number;
  x: number;
  y: number;
  groups: ContentAction[][];
  fileActionsPath?: string | undefined;
  dialog: HTMLElement | null;
  returnFocus: HTMLElement | null;
}

/** One fallback for the document; specialized menus keep the event by preventing or stopping it. */
export function ContentContextMenu() {
  const t = useT();
  const [menu, setMenu] = useState<OpenMenu>();
  const anchor = useRef<HTMLSpanElement>(null);
  const serial = useRef(0);
  useEffect(() => {
    const open = (event: MouseEvent, fieldsOnly: boolean) => {
      const target = event.target;
      if (!(target instanceof HTMLElement) ||
        target.closest('.monaco-editor, .monaco-inputbox, .quick-input-widget, .xterm, [role="menu"], [data-native-context-menu]')) return;
      // The editor part cancels the browser's menu on its entire container, including Cadre panes
      // where it supplies no menu of its own. Menus that handle the event stop it before this point.
      if (event.defaultPrevented &&
        (fieldsOnly || !target.closest("[data-cadre-session-pane], [data-image-pane]"))) return;
      if (event.shiftKey && event.button === 2) return;
      const field = target.closest(FIELD + ", " + EDITABLE);
      if (fieldsOnly !== Boolean(field)) return;
      const fileMenu = fieldsOnly ? undefined : fileLinkContextActions(event, t);
      const groups = fileMenu?.groups ?? (fieldsOnly ? undefined : imageContextActions(event, target, t)) ?? textActions(target, t);
      if (!groups) return;
      event.preventDefault();
      const keyboard = event.button !== 2 && !event.clientX && !event.clientY;
      const rect = keyboard ? target.getBoundingClientRect() : undefined;
      setMenu({
        id: ++serial.current,
        x: rect?.left ?? event.clientX,
        y: rect?.bottom ?? event.clientY,
        groups,
        fileActionsPath: fileMenu?.path,
        dialog: target.closest('[role="dialog"], [role="alertdialog"]'),
        returnFocus: document.activeElement instanceof HTMLElement && document.activeElement !== document.body
          ? document.activeElement : null,
      });
    };
    const fields = (event: MouseEvent) => open(event, true);
    const content = (event: MouseEvent) => open(event, false);
    // VS Code opens its generic input menu on the bubble path unless already prevented.
    window.addEventListener("contextmenu", fields, true);
    document.addEventListener("contextmenu", content);
    return () => {
      window.removeEventListener("contextmenu", fields, true);
      document.removeEventListener("contextmenu", content);
    };
  }, [t]);

  if (!menu) return null;
  return (
    <DropdownMenu key={menu.id} open modal={false} onOpenChange={(open) => { if (!open) setMenu(undefined); }}>
      <span
        ref={anchor}
        aria-hidden
        className="pointer-events-none fixed size-0"
        style={{ left: menu.x, top: menu.y }}
      />
      <DropdownMenuContent
        container={menu.dialog ?? undefined}
        anchor={anchor}
        align="start"
        sideOffset={2}
        aria-label={t("common.contextMenu.label")}
        data-cadre-file-actions={menu.fileActionsPath}
        finalFocus={(interaction) => interaction === "keyboard" && menu.returnFocus?.isConnected ? menu.returnFocus : false}
      >
        {menu.groups.map((group, index) => (
          <Fragment key={group[0]?.label}>
            {index > 0 ? <DropdownMenuSeparator /> : null}
            {group.map(({ label, icon: Icon, disabled, title, actionId, run }) => {
              const item = (
                <DropdownMenuItem
                  key={label}
                  disabled={disabled}
                  aria-description={title}
                  data-cadre-file-action={actionId}
                  onClick={() => {
                    if (disabled) return;
                    try {
                      void Promise.resolve(run()).catch((error: unknown) =>
                        reportWorkbenchProblem(t("common.contextMenu.failed", { action: label }), error));
                    } catch (error) {
                      reportWorkbenchProblem(t("common.contextMenu.failed", { action: label }), error);
                    }
                  }}
                >
                  <Icon aria-hidden />{label}
                </DropdownMenuItem>
              );
              return disabled && title ? (
                <Tooltip key={label} label={title} side="right" anchorClassName="block">
                  {item}
                </Tooltip>
              ) : item;
            })}
          </Fragment>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
