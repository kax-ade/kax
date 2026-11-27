import { useEffect, useState, type RefObject } from "react";
import { Folder } from "lucide-react";
import { useLocale } from "../../i18n/index.js";
import { MAC_TITLE_BAR_HEIGHT } from "../../platform/windowChrome.js";
import { useSessionState } from "../../react/context.js";
import { draftLabel } from "../sessionLabels.js";
import { sessionTitle } from "../session-list.js";
import { ChatListToggle } from "./ChatListToggle.js";
import { DragSpacer } from "./DragSpacer.js";
import { LeftControlsHost } from "./LeftControlsHost.js";

/** The title tracks the editor edge as the sidebar and workspace rail change width. */
export function MacTitleBar({ editorColumn, pageOpen }: { editorColumn: RefObject<HTMLElement | null>; pageOpen: boolean }) {
  const [editorLeft, setEditorLeft] = useState(0);
  // Draft labels are translated; recalculate them when the interface language changes.
  useLocale();
  const title = useSessionState((state) => {
    if (pageOpen || state.sessionEditorActive === false) return undefined;
    if (state.activeDraftMachineId !== undefined) return draftLabel(state, state.activeDraftMachineId);
    const session = state.activeSessionId === undefined ? undefined : state.sessions.get(state.activeSessionId);
    return session === undefined ? undefined : sessionTitle(session, state.transcripts);
  });

  useEffect(() => {
    const editor = editorColumn.current;
    if (!editor) return;
    const measure = () => setEditorLeft(editor.getBoundingClientRect().left);
    measure();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    observer?.observe(editor);
    if (editor.parentElement) observer?.observe(editor.parentElement);
    window.addEventListener("resize", measure);
    return () => { observer?.disconnect(); window.removeEventListener("resize", measure); };
  }, [editorColumn]);

  return (
    <div data-window-title-bar className="relative flex shrink-0 items-stretch border-b border-divider bg-background" style={{ height: MAC_TITLE_BAR_HEIGHT }}>
      <LeftControlsHost inset={16} />
      <ChatListToggle placement="titlebar" className="ml-2 self-center" />
      <DragSpacer />
      {title ? <div data-window-chat-title className="pointer-events-none absolute inset-y-2 right-4 flex min-w-0 select-none items-center gap-3 overflow-hidden border-l border-divider pl-4 text-sm font-semibold" style={{ left: Math.max(editorLeft, 138) }}>
        <Folder className="size-4 shrink-0" aria-hidden />
        <span className="truncate">{title}</span>
      </div> : null}
    </div>
  );
}
