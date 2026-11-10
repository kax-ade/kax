import type { PetActivity } from "@cadre/desktop-pet-plugin/contract";

/** How long a recent interaction keeps the pet awake and looking at the user. */
export const PET_ACTIVITY_IDLE_MS = 30_000;
/** How long an input event keeps the pet in its typing scene. */
export const PET_ACTIVITY_TYPING_MS = 2_000;

export interface PetActivitySnapshot {
  foreground: boolean;
  typingTarget: boolean;
  typingUntil: number;
  lastInteractionAt: number;
  now: number;
}

/** Maps the page facts to the small vocabulary the Desktop Pet protocol exposes. */
export function petActivityFor(snapshot: PetActivitySnapshot): PetActivity {
  if (!snapshot.foreground) return "idle";
  if (snapshot.typingTarget && snapshot.typingUntil > snapshot.now) return "typing";
  return snapshot.now - snapshot.lastInteractionAt <= PET_ACTIVITY_IDLE_MS ? "viewing" : "idle";
}

function isTypingElement(element: Element | null): boolean {
  if (element === null) return false;
  if (element.matches("textarea[data-cadre-composer], [contenteditable='true']")) return true;
  return element.matches("input[type='text'], input[type='search'], input[type='email'], input[type='url']");
}

export interface PetActivityTracker {
  current(): PetActivity;
  dispose(): void;
}

export function createPetActivityTracker(doc: Document, win: Window, now: () => number): PetActivityTracker {
  let lastInteractionAt = now();
  let typingUntil = 0;
  let focused = doc.hasFocus();

  const foreground = () => doc.visibilityState === "visible" && focused;
  const noteViewing = () => {
    if (!foreground()) return;
    lastInteractionAt = now();
    typingUntil = 0;
  };
  const noteTyping = (event: Event) => {
    if (!foreground() || !isTypingElement(event.target instanceof Element ? event.target : doc.activeElement)) return;
    lastInteractionAt = now();
    typingUntil = lastInteractionAt + PET_ACTIVITY_TYPING_MS;
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Tab" || event.ctrlKey || event.metaKey || event.altKey) return;
    noteTyping(event);
  };
  const onVisibilityChange = () => {
    if (doc.visibilityState === "hidden") typingUntil = 0;
  };
  const onFocus = () => { focused = true; noteViewing(); };
  const onBlur = () => { focused = false; typingUntil = 0; };

  doc.addEventListener("input", noteTyping, true);
  doc.addEventListener("compositionstart", noteTyping, true);
  doc.addEventListener("keydown", onKeyDown, true);
  doc.addEventListener("focusin", noteViewing, true);
  doc.addEventListener("pointerdown", noteViewing, true);
  doc.addEventListener("scroll", noteViewing, true);
  doc.addEventListener("visibilitychange", onVisibilityChange);
  win.addEventListener("focus", onFocus);
  win.addEventListener("blur", onBlur);

  return {
    current: () => petActivityFor({
      foreground: foreground(),
      typingTarget: isTypingElement(doc.activeElement),
      typingUntil,
      lastInteractionAt,
      now: now(),
    }),
    dispose: () => {
      doc.removeEventListener("input", noteTyping, true);
      doc.removeEventListener("compositionstart", noteTyping, true);
      doc.removeEventListener("keydown", onKeyDown, true);
      doc.removeEventListener("focusin", noteViewing, true);
      doc.removeEventListener("pointerdown", noteViewing, true);
      doc.removeEventListener("scroll", noteViewing, true);
      doc.removeEventListener("visibilitychange", onVisibilityChange);
      win.removeEventListener("focus", onFocus);
      win.removeEventListener("blur", onBlur);
    },
  };
}

let pageTracker: PetActivityTracker | undefined;

/** The activity of the host page, installed once for the lifetime of the client window. */
export function pagePetActivity(): PetActivity {
  if (typeof document === "undefined" || typeof window === "undefined") return "idle";
  pageTracker ??= createPetActivityTracker(document, window, () => Date.now());
  return pageTracker.current();
}
