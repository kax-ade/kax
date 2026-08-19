import { useCallback, useEffect, useRef, useState } from "react";
import { useController, useSessionState } from "../../react/context.js";
import { TerminalFocusHint, useTerminalFocusEscape } from "../terminal/focusEscape.js";
import { cellSizeOf, encodeKeystrokeChunks, fitToBox } from "../terminal/ptyStream.js";
import type { TerminalSink, TerminalSinkFactory } from "../terminal/sink.js";
import { shellAction, type ShellFrame } from "./shellStream.js";
import { useT } from "../../i18n/index.js";

/** Same dynamic reach as `TerminalView`'s, and for the same two reasons — see the comment there. */
const createDefaultSink: TerminalSinkFactory = async (host, options) => {
  const { createXtermSink } = await import("../terminal/xtermSink.js");
  return createXtermSink(host, options);
};

/**
 * One plain shell terminal, rendered.
 *
 * Two things are deliberately the opposite of `TerminalView`'s, and each is the feature. (There
 * used to be three: "it resizes, unlike an agent PTY whose size is a property of its binding". Both
 * resize now - `pty.resize` retired §7.3's fixed size - and the arbitration rhymes: this one follows
 * the view that holds the terminal's keyboard, that one follows the turn-lease holder.)
 *
 * - **It is not bound to a session.** Nothing here consults `sessions`, `mode` or the turn lease.
 * - **The keyboard is claimed explicitly** (§6). A view that is not controlling renders read-only
 *   and offers to take it, rather than typing into a terminal somebody else is driving.
 *
 * What is deliberately the same: no local echo (the shell echoes; drawing a keystroke the daemon
 * refused would be a lie), and a gap in `seq` means re-attach rather than a hole nothing can fill.
 */
export function ShellTerminalView({
  terminalId,
  createSink = createDefaultSink,
}: {
  terminalId: string;
  createSink?: TerminalSinkFactory;
}) {
  const t = useT();
  const controller = useController();
  const shell = useSessionState((s) => s.shells.get(terminalId));
  const themeId = useSessionState((s) => s.themeId);
  const themeMode = useSessionState((s) => s.themeMode);

  const frameRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const sinkRef = useRef<TerminalSink | undefined>(undefined);
  const expectedRef = useRef<number | undefined>(undefined);
  /** Bytes that arrived before the terminal existed — the renderer is loaded on demand. */
  const pendingRef = useRef<Uint8Array[]>([]);
  const pendingResetRef = useRef(false);
  /** The grid the live renderer is on, so a resize is not sent for a size it already has. */
  const gridRef = useRef<{ cols: number; rows: number }>({ cols: 80, rows: 24 });

  const [ready, setReady] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const [sinkError, setSinkError] = useState<string | undefined>(undefined);
  /**
   * The same escape as the agent terminal's, from the same place - see `terminal/focusEscape.tsx`.
   *
   * Shared rather than re-derived because the trap is shared: both views hand their keys to one
   * `xtermSink`, and it was measured trapping all twelve escape attempts here too.
   */
  const { tabMovesFocus, hintId, sinkOptions: escapeOptions } = useTerminalFocusEscape();

  const controlling = shell?.controlling ?? false;

  const drain = useCallback(() => {
    const sink = sinkRef.current;
    if (!sink) return;
    if (pendingResetRef.current) {
      pendingResetRef.current = false;
      sink.reset();
    }
    const queued = pendingRef.current;
    pendingRef.current = [];
    for (const bytes of queued) sink.write(bytes);
  }, []);

  /**
   * Subscribe to the bytes.
   *
   * Unconditional, unlike `TerminalView`'s — which waits for the binding to report `pty` mode. A
   * shell exists exactly when the daemon says it does, and this view is only rendered for a terminal
   * that is in the store, so there is nothing to wait for.
   */
  useEffect(() => {
    const onFrame = (frame: ShellFrame): void => {
      const action = shellAction(expectedRef.current, frame);
      switch (action.kind) {
        case "reset": {
          expectedRef.current = action.nextSeq;
          setTruncated(action.truncated);
          pendingRef.current = [action.bytes];
          pendingResetRef.current = true;
          // A snapshot at a different size is a *resize*, not a new terminal, so the renderer is
          // resized in place rather than rebuilt: rebuilding would throw away the screen the
          // snapshot is about to replay into.
          sinkRef.current?.resize?.(action.cols, action.rows);
          gridRef.current = { cols: action.cols, rows: action.rows };
          drain();
          return;
        }
        case "write": {
          expectedRef.current = action.nextSeq;
          pendingRef.current.push(action.bytes);
          drain();
          return;
        }
        case "reattach": {
          // Back to "no snapshot yet", so the frames already in flight are ignored rather than
          // counted as a second gap — without it the resync races the frames it asked for.
          expectedRef.current = undefined;
          pendingRef.current = [];
          pendingResetRef.current = false;
          controller.shellResync(terminalId);
          return;
        }
        default:
          return;
      }
    };
    return controller.shellAttach(terminalId, onFrame);
  }, [controller, terminalId, drain]);

  /** Build the renderer once. It is resized, never rebuilt — see the `reset` branch above. */
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let cancelled = false;
    let sink: TerminalSink | undefined;
    void createSink(host, { ...gridRef.current, ...escapeOptions })
      .then((created) => {
        if (cancelled) {
          created.dispose();
          return;
        }
        sink = created;
        sinkRef.current = created;
        setSinkError(undefined);
        setReady(true);
        drain();
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        // Said out loud: a terminal that could not be built looks exactly like an empty one.
        setSinkError(error instanceof Error ? error.message : String(error));
      });
    return () => {
      cancelled = true;
      setReady(false);
      if (sinkRef.current === sink) sinkRef.current = undefined;
      sink?.dispose();
    };
  }, [createSink, drain, escapeOptions]);

  /**
   * Fit the grid to the pane, and tell the daemon.
   *
   * **Only while this view holds the keyboard** (§6). Resize follows the writer for a concrete
   * reason: two panes of one terminal measuring themselves would resize it on every layout change in
   * either, and the shell would redraw at whichever size lost the race last. A read-only view
   * therefore renders at the size the controlling one chose, which is also what makes it a *view* of
   * the same screen rather than a second opinion about it.
   */
  useEffect(() => {
    if (!ready || !controlling) return;
    const frame = frameRef.current;
    if (!frame) return;
    const fit = (): void => {
      const sink = sinkRef.current;
      if (!sink) return;
      // A pane with no area knows nothing and must not say anything: `fitToBox` floors a zero box
      // to 1x1 so that `xterm.resize` cannot be handed a zero, but sending that 1x1 on would shrink
      // a live shell to one cell because a tab was hidden. The observer fires again once it has a
      // size. Same guard, same reason, as `TerminalView`'s.
      if (frame.clientWidth <= 0 || frame.clientHeight <= 0) return;
      const cell = cellSizeOf(sink.naturalSize(), gridRef.current);
      // ...and the same for the renderer, which measures zero until it has been laid out - a freshly
      // created one has not, on the tick this effect first runs. A zero cell floors to 1x1 exactly
      // as a zero pane does, so guarding only the pane leaves the same 1x1 reachable by the other
      // route.
      if (!(cell.width > 0) || !(cell.height > 0)) return;
      const next = fitToBox({ width: frame.clientWidth, height: frame.clientHeight }, cell);
      if (next.cols === gridRef.current.cols && next.rows === gridRef.current.rows) return;
      gridRef.current = next;
      sink.resize?.(next.cols, next.rows);
      controller.resizeShell(terminalId, next.cols, next.rows);
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(fit);
    observer.observe(frame);
    return () => observer.disconnect();
  }, [ready, controlling, controller, terminalId]);

  /** Keystrokes out. Whether they are allowed is the daemon's decision, never this one. */
  useEffect(() => {
    if (!ready) return;
    return sinkRef.current?.onData((data) => {
      // Not sent at all when this view is read-only. Not a security control — the daemon refuses
      // them anyway — but a refusal per keypress would fill the notice bar with the same sentence.
      if (!controlling) return;
      for (const chunk of encodeKeystrokeChunks(data)) controller.sendShellInput(terminalId, chunk);
    });
  }, [ready, controlling, controller, terminalId]);

  useEffect(() => {
    if (!ready) return;
    sinkRef.current?.applyTheme();
  }, [ready, themeId, themeMode]);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {truncated ? (
        <p role="status" aria-label={t("shell.terminalView.truncatedAria")} className="px-3 py-1 text-xs text-muted-foreground">
          {t("shell.terminalView.truncated")}
        </p>
      ) : null}
      {!controlling ? (
        <p className="flex items-center gap-2 px-3 py-1 text-xs text-muted-foreground">
          <span aria-label={t("shell.terminalView.readOnlyAria")}>{t("shell.terminalView.readOnly")}</span>
          <button
            type="button"
            className="underline hover:text-foreground"
            onClick={() => controller.claimShell(terminalId)}
          >
            {t("shell.terminalView.takeKeyboard")}
          </button>
        </p>
      ) : null}
      <div
        ref={frameRef}
        aria-label={t("shell.terminalView.frameAria")}
        data-terminal-id={terminalId}
        data-shell-cols={shell?.cols}
        data-shell-rows={shell?.rows}
        className="relative min-h-0 min-w-0 flex-1 overflow-hidden bg-background p-1"
      >
        <div ref={hostRef} className="h-full w-full" />
        {sinkError !== undefined ? (
          <p aria-label={t("shell.terminalView.failedAria")} className="absolute inset-x-0 top-1/2 text-center text-xs text-destructive">
            {t("shell.terminalView.failed", { reason: sinkError })}
          </p>
        ) : null}
      </div>
      {ready ? <TerminalFocusHint id={hintId} tabMovesFocus={tabMovesFocus} /> : null}
    </div>
  );
}
