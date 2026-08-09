/**
 * The machinery that keeps a source editor and its preview looking at the same place.
 *
 * `scrollSync.ts` is the arithmetic; this is everything around it - who moves whom, how a
 * programmatic scroll is told apart from a user's, and when the measurements stop being true. It is
 * deliberately free of both React and VS Code: the editor arrives as four functions
 * ({@link EditorSide}) and the preview as two elements, so the whole thing runs in jsdom against
 * fabricated geometry.
 *
 * ## The loop, and why a counter is not enough
 *
 * Moving A makes A emit a scroll event; converting that event back moves B; B's event moves A. VS
 * Code breaks the cycle with a counter and a timer, clearing the old timer before arming a new one.
 * That shape is sound as far as it goes, and it is what is ported here. Two weaknesses are not:
 *
 * - **Generation-scoped release.** The guard carries a token and only the timeout belonging to the
 *   *current* token may clear it. Without that, two programmatic scrolls in quick succession leave
 *   the first one's timeout free to unguard the second's - a 50 ms window in which the loop is live
 *   again, which is exactly when a smooth scroll is still settling.
 * - **A real wheel event wins.** A user who spins the wheel during a programmatic scroll must move
 *   the pane, not be ignored for the rest of the guard window. `wheel`, `touchstart` and `keydown`
 *   on either side cancel the guard immediately.
 *
 * ## The end-of-document clamp
 *
 * Ask a container to scroll past `scrollHeight - clientHeight` and the browser silently clamps it.
 * Reading the clamped value back as though it were the position we asked for converts to an
 * *earlier* line, which drags the other side backwards - a genuine oscillation, and one that only
 * appears at the bottom of a document, which is where nobody tests. So the requested position is
 * compared with the achieved one, and a clamped scroll **holds** its guard rather than letting the
 * timeout release it: the far side stays put until the user does something.
 *
 * The opposite case matters too, and it is why VS Code's `Math.max(1, …)` is dropped rather than
 * copied. Theirs exists because a scroll to 0 that is already at 0 fires no event, and their guard
 * would then never be released. Here that case is detected directly - if the position did not
 * change, no event is coming, so the guard is released on the spot and the exact top of the
 * document stays reachable.
 *
 * ## When the measurements stop being true
 *
 * Waiting once for images is not enough: asynchronous tokenization repaints a fence, KaTeX inserts
 * a formula taller than the text it replaced, a webfont lands, a `<details>` opens, a click loads a
 * remote image, the pane is resized. Each of those moves every anchor below it. The map is
 * therefore invalidated by a `ResizeObserver` on the container, a `MutationObserver` on the
 * document, `document.fonts.ready`, and `toggle` on any `<details>` - and re-establishing the
 * alignment afterwards is itself marked programmatic, or the correction would read as the user
 * scrolling and be echoed back.
 */

import {
  collectCodeLines,
  lineAtOffset,
  previewGeometry,
  scrollOffsetForLine,
  type CodeLineEntry,
} from "./scrollSync.js";

export interface Disposable {
  dispose(): void;
}

/**
 * The source editor, reduced to what sync needs.
 *
 * Lines are **0-based and fractional** on both sides of this interface, matching the preview's
 * `data-line`. The conversion to Monaco's 1-based lines happens inside the implementation of this
 * interface and nowhere else, which is the whole reason it is an interface.
 */
export interface EditorSide {
  /** The (fractional) source line at the very top of the editor viewport. */
  topLine(): number;
  /**
   * Put this (fractional) source line at the top of the viewport, and report what actually
   * happened: `changed` is false when the editor was already there, `clamped` when the editor
   * refused to go as far as it was asked.
   */
  revealLine(line: number): ScrollOutcome;
  onDidScroll(listener: () => void): Disposable;
  /** Where a `wheel`/`keydown` on the editor's own DOM can be observed. */
  domNode(): HTMLElement | undefined;
}

export interface ScrollOutcome {
  changed: boolean;
  clamped: boolean;
}

export interface PreviewSide {
  /** The element that scrolls. */
  container: HTMLElement;
  /** The rendered document inside it, and the root of the line map. */
  content: HTMLElement;
}

export interface SyncSettings {
  /** Move the preview when the editor scrolls. VS Code's `markdown.preview.scrollPreviewWithEditor`. */
  previewFollowsEditor: boolean;
  /** Move the editor when the preview scrolls. VS Code's `markdown.preview.scrollEditorWithPreview`. */
  editorFollowsPreview: boolean;
}

export const DEFAULT_SYNC_SETTINGS: SyncSettings = {
  previewFollowsEditor: true,
  editorFollowsPreview: true,
};

export interface SyncOptions {
  preview: PreviewSide;
  editor: EditorSide;
  /** Read live, so toggling a setting takes effect without rebuilding the pair. */
  settings?: () => SyncSettings;
  /** How long a programmatic scroll suppresses the reverse conversion. VS Code uses 50 ms here. */
  guardMs?: number;
  /** Injectable, so a test can drive the clock. */
  setTimeout?: (fn: () => void, ms: number) => number;
  clearTimeout?: (handle: number) => void;
}

export interface MarkdownScrollSync {
  /** Forget the cached geometry. Cheap; the map is rebuilt on the next conversion. */
  invalidate(): void;
  /** Align the preview to the editor, as a programmatic scroll. */
  syncPreviewToEditor(): void;
  /** Align the editor to the preview, as a programmatic scroll. */
  syncEditorToPreview(): void;
  /** Inspection seam for tests: the current line map. */
  entries(): readonly CodeLineEntry[];
  dispose(): void;
}

/**
 * One side's "I am the one moving right now" flag.
 *
 * Separate instances per direction: a programmatic move of the preview must silence the
 * *preview's* scroll listener and leave the editor's alone, or a user scrolling the editor during
 * the settle would be ignored.
 */
class ScrollGuard {
  #token = 0;
  #armed = false;
  #timer: number | undefined;

  constructor(
    private readonly arm: (fn: () => void, ms: number) => number,
    private readonly disarm: (handle: number) => void,
    private readonly ms: number,
  ) {}

  get armed(): boolean {
    return this.#armed;
  }

  /**
   * Take the guard for one programmatic scroll. Only this generation's timeout may release it.
   *
   * The token and the `clearTimer()` below are **redundant with each other today**, and that is
   * deliberate rather than unnoticed: clearing is what makes a stale timeout impossible in the
   * current shape, and the token is what keeps the property true if any future path ever arms
   * without clearing first. `syncDriver.test.ts` records that removing either alone leaves the
   * behaviour correct, so neither is being credited with work it is not doing.
   */
  begin(): void {
    const token = (this.#token += 1);
    this.#armed = true;
    this.clearTimer();
    this.#timer = this.arm(() => {
      if (token !== this.#token) return;
      this.#armed = false;
      this.#timer = undefined;
    }, this.ms);
  }

  /**
   * Keep the guard until something else takes or cancels it.
   *
   * Used when the scroll was clamped: the position that will arrive in the event is *not* the one
   * we asked for, and letting the timeout expire would hand that clamped value to the converter as
   * though it were the truth.
   */
  hold(): void {
    this.#token += 1;
    this.#armed = true;
    this.clearTimer();
  }

  /** Give it up now - the user did something, or no event is coming. */
  release(): void {
    this.#token += 1;
    this.#armed = false;
    this.clearTimer();
  }

  private clearTimer(): void {
    if (this.#timer !== undefined) this.disarm(this.#timer);
    this.#timer = undefined;
  }
}

/** Events that mean "a human is scrolling this", and therefore that any guard must yield. */
const USER_INTENT: readonly string[] = ["wheel", "touchstart", "keydown", "mousedown"];

export function createMarkdownScrollSync(options: SyncOptions): MarkdownScrollSync {
  const { preview, editor } = options;
  const readSettings = options.settings ?? (() => DEFAULT_SYNC_SETTINGS);
  const arm = options.setTimeout ?? ((fn, ms) => globalThis.setTimeout(fn, ms) as unknown as number);
  const disarm = options.clearTimeout ?? ((handle) => globalThis.clearTimeout(handle));
  const guardMs = options.guardMs ?? 50;

  const previewGuard = new ScrollGuard(arm, disarm, guardMs);
  const editorGuard = new ScrollGuard(arm, disarm, guardMs);

  let map: CodeLineEntry[] | undefined;
  let disposed = false;
  const cleanups: Array<() => void> = [];

  function entries(): CodeLineEntry[] {
    return (map ??= collectCodeLines(preview.content));
  }

  function invalidate(): void {
    map = undefined;
  }

  // -- the two directions ----------------------------------------------------

  function syncPreviewToEditor(): void {
    if (disposed) return;
    const target = scrollOffsetForLine(editor.topLine(), entries(), previewGeometry(preview.container));
    if (target === undefined) return;
    previewGuard.begin();
    const before = preview.container.scrollTop;
    preview.container.scrollTop = target;
    const achieved = preview.container.scrollTop;
    // Rounded: a container's `scrollTop` is fractional in a zoomed or hidpi window, and an exact
    // comparison would report every scroll as clamped and leave the guard held forever.
    if (Math.abs(achieved - target) > 1) previewGuard.hold();
    else if (achieved === before) previewGuard.release();
  }

  function syncEditorToPreview(): void {
    if (disposed) return;
    const line = lineAtOffset(preview.container.scrollTop, entries(), previewGeometry(preview.container));
    if (line === null) return;
    editorGuard.begin();
    const outcome = editor.revealLine(line);
    if (outcome.clamped) editorGuard.hold();
    else if (!outcome.changed) editorGuard.release();
  }

  // -- listeners -------------------------------------------------------------

  const onEditorScroll = editor.onDidScroll(() => {
    if (disposed || editorGuard.armed) return;
    if (!readSettings().previewFollowsEditor) return;
    syncPreviewToEditor();
  });
  cleanups.push(() => onEditorScroll.dispose());

  const onPreviewScroll = () => {
    if (disposed || previewGuard.armed) return;
    if (!readSettings().editorFollowsPreview) return;
    syncEditorToPreview();
  };
  preview.container.addEventListener("scroll", onPreviewScroll, { passive: true });
  cleanups.push(() => preview.container.removeEventListener("scroll", onPreviewScroll));

  /**
   * A human touched this side, so whatever we were doing to it stops being authoritative.
   *
   * Both guards are released, not just this side's: the point is that the user's scroll must
   * propagate, and it propagates by this side's listener running and the *other* side's guard being
   * taken fresh a moment later.
   */
  const onUserIntent = () => {
    previewGuard.release();
    editorGuard.release();
  };
  for (const type of USER_INTENT) {
    preview.container.addEventListener(type, onUserIntent, { passive: true, capture: true });
    cleanups.push(() => preview.container.removeEventListener(type, onUserIntent, { capture: true }));
  }
  const editorDom = editor.domNode();
  if (editorDom) {
    for (const type of USER_INTENT) {
      editorDom.addEventListener(type, onUserIntent, { passive: true, capture: true });
      cleanups.push(() => editorDom.removeEventListener(type, onUserIntent, { capture: true }));
    }
  }

  // -- geometry invalidation -------------------------------------------------

  /**
   * Re-measure and re-align, once per frame at most.
   *
   * Coalesced because a `MutationObserver` on a repainting document fires in bursts - a tokenized
   * fence alone is one record per block - and re-running the whole map per record would turn a
   * repaint into a layout storm.
   */
  let pending = false;
  const reflow = () => {
    if (disposed || pending) return;
    pending = true;
    queueMicrotask(() => {
      pending = false;
      if (disposed) return;
      invalidate();
      // Marked programmatic by going through `syncPreviewToEditor`, which takes the preview's
      // guard: the correction must not be echoed back as though the reader had scrolled.
      if (readSettings().previewFollowsEditor) syncPreviewToEditor();
    });
  };

  const view = preview.container.ownerDocument.defaultView;
  if (view?.ResizeObserver) {
    const resize = new view.ResizeObserver(reflow);
    // **Both**, and the content one is the load-bearing half. The container is sized by the editor
    // grid, so it only changes when the pane is resized; the content grows every time an image
    // finishes decoding, a font swaps or a formula is typeset - none of which is a DOM mutation and
    // none of which the container's own box reflects.
    resize.observe(preview.container);
    resize.observe(preview.content);
    cleanups.push(() => resize.disconnect());
  }
  if (view?.MutationObserver) {
    const mutations = new view.MutationObserver(reflow);
    mutations.observe(preview.content, {
      childList: true,
      subtree: true,
      characterData: true,
      // `class` because a fence gains `code-line` only once it is stamped, `data-line` because a
      // repaint can renumber it, `src` because an image swapped for another is a different height
      // before it loads, `open` because a `<details>` toggling changes what is visible.
      attributeFilter: ["class", "data-line", "data-end-line", "src", "open"],
    });
    cleanups.push(() => mutations.disconnect());
  }
  // `toggle` does not bubble, so it is caught on the way down.
  preview.content.addEventListener("toggle", reflow, { capture: true });
  cleanups.push(() => preview.content.removeEventListener("toggle", reflow, { capture: true }));

  const fonts = (preview.container.ownerDocument as Document & { fonts?: FontFaceSet }).fonts;
  void fonts?.ready?.then(reflow).catch(() => {});

  return {
    invalidate,
    syncPreviewToEditor,
    syncEditorToPreview,
    entries,
    dispose() {
      disposed = true;
      previewGuard.release();
      editorGuard.release();
      for (const cleanup of cleanups.splice(0)) cleanup();
    },
  };
}

/**
 * Resolve once every image in `root` has settled, or once `timeoutMs` has passed.
 *
 * `img.complete` first, as VS Code does - a cached image never fires `load` again, so waiting for
 * one would stall the first alignment for every document that has been opened before.
 *
 * The timeout is the part VS Code does not have and we need: our images come through a filesystem
 * provider that reaches a daemon, and a request that neither resolves nor rejects would otherwise
 * hold the first alignment forever. A late image is handled anyway - the `MutationObserver` and
 * `ResizeObserver` above re-align when it lands.
 */
export function whenImagesSettled(root: HTMLElement, timeoutMs = 2000): Promise<void> {
  const images = [...root.getElementsByTagName("img")];
  const pending = images.filter((image) => !image.complete);
  if (pending.length === 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let remaining = pending.length;
    let done = false;
    /**
     * Both listeners come off together, on every path.
     *
     * `{ once: true }` only removes the one that fired: a loaded image would keep its `error`
     * listener, and after the timeout *every* still-pending image would keep both - closures
     * retaining this promise's scope for as long as those nodes live, on a pane that repaints its
     * whole document on each keystroke.
     */
    const detach = () => {
      for (const image of pending) {
        image.removeEventListener("load", settle);
        image.removeEventListener("error", settle);
      }
    };
    const finish = () => {
      if (done) return;
      done = true;
      globalThis.clearTimeout(timer);
      detach();
      resolve();
    };
    const settle = () => {
      remaining -= 1;
      if (remaining <= 0) finish();
    };
    const timer = globalThis.setTimeout(finish, timeoutMs) as unknown as number;
    for (const image of pending) {
      image.addEventListener("load", settle);
      image.addEventListener("error", settle);
    }
  });
}
