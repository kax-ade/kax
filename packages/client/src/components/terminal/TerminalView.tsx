import { useCallback, useEffect, useRef, useState } from "react";
import { DEFAULT_PTY_COLS, DEFAULT_PTY_ROWS } from "@cadre/protocol";
import { useShallow } from "zustand/react/shallow";
import { terminalAvailability } from "../SpawnModeChoice.js";
import { useT } from "../../i18n/index.js";
import { useController, useSessionState } from "../../react/context.js";
import { SendFailureNotice } from "../SendFailureNotice.js";
import { TerminalFocusHint, useTerminalFocusEscape } from "./focusEscape.js";
import { cellSizeOf, encodeKeystrokeChunks, fitToBox, letterboxScale, ptyAction, type PtyFrame } from "./ptyStream.js";
import { selectViewerUserId } from "../../store/context.js";
import type { TerminalSink, TerminalSinkFactory } from "./sink.js";
import { FOCUS_RING } from "../ui/focus.js";

/**
 * The real renderer, reached on demand.
 *
 * Dynamic for two independent reasons, both load-bearing. It keeps xterm and its stylesheet in their
 * own chunk, so a user who never opens a terminal downloads neither; and it keeps a `.css` import off
 * every static path into this file, which matters because the Playwright specs import
 * `scenarios/registry.tsx` in **Node** and a static chain to a stylesheet aborts the whole run with
 * `Unknown file extension ".css"`.
 */
const createDefaultSink: TerminalSinkFactory = async (host, options) => {
  const { createXtermSink } = await import("./xtermSink.js");
  return createXtermSink(host, options);
};

/**
 * Watch **both** boxes the geometry below is computed from, because they are not the same box.
 *
 * Every measurement in this file pairs `frame.clientWidth/Height` - the pane's own padding box, less
 * any scrollbar - with `sink.naturalSize()`, which is the *renderer's* box: xterm reports
 * `term.element`'s
 * `offsetWidth/offsetHeight`, and `term.element` is a descendant of `host`, which is a descendant of
 * `frame`. A `ResizeObserver` on `frame` alone therefore hears about one of the two, and the other
 * can move underneath it with nothing firing - a box does not resize because something inside it
 * did, and a re-measured cell mutates no DOM. That is #498's shape exactly (see
 * `Transcript.tsx`'s size observer and `e2e/transcript-follows-reflow.spec.ts`), and it bites here
 * as a grid that no longer matches the screen: `cellSizeOf` keeps dividing by a stale pixel box, so
 * the fit stops fitting and the letterbox stops letterboxing.
 *
 * **`host`'s direct children, not `host` and not the subtree.** The read is `term.element`'s box,
 * and `term.element` is what `term.open(host)` appends - so one observation lands on precisely the
 * element that is measured. `host` itself is auto-sized and would usually track it, but only
 * "usually": a renderer that positioned its root absolutely would leave `host` still and the
 * measurement moving. Going the other way and observing the subtree would buy nothing and cost a
 * lot - a terminal's DOM is one node per row - because a box deeper in still grows the child it sits
 * under.
 *
 * **No feedback loop, and this is the part worth checking rather than asserting** - the fitting
 * caller *resizes the very box it now observes*, so the second pass has to be shown to stop.
 *
 * Write the renderer's pixel width as `G * c + P`: `G` cells of the true cell width `c`, plus
 * whatever fixed padding and border the element carries. The next grid is then
 * `f(G) = floor(W * G / (G * c + P))` for a pane of width `W`. Two facts finish it:
 *
 * - With `P = 0` - which is what xterm actually renders, measured: 177 columns at 1274px is exactly
 *   7.1977px each - `f` is the constant `floor(W / c)`, so the second pass computes the grid it just
 *   set, hits the `next === grid` guard and sends nothing.
 * - With `P > 0` (a stylesheet with padding on it, which is how the regression test poses this) `f`
 *   is **monotone non-decreasing** in `G`, because `d/dG` of `W * G / (G * c + P)` is
 *   `W * P / (G * c + P)^2 >= 0` and flooring preserves order. An iterated monotone map cannot
 *   oscillate: if the first pass shrinks the grid then every later pass shrinks it or leaves it, so
 *   the sequence is monotone, bounded by `fitToBox`'s own 1 and `MAX_TERMINAL_*` clamps, and
 *   terminates. Measured at six padding magnitudes from 1px to 97px, it terminates in at most three
 *   further resizes and every sequence is strictly monotone: 177x42 -> 154x33 -> 151x31 -> 150x30 at
 *   the worst of them, then silence.
 *
 * **What that proof does not cover, said out loud: `W` is only fixed while no scrollbar appears.**
 * `frame` is `overflow-auto`, and a scrollbar taking 15px off `clientWidth` between one pass and the
 * next replaces `f` with a different function, which is where a two-cycle could hide. Two things
 * keep that out of scope rather than solved here: the flooring means a fitted grid does not overflow
 * its pane, so the scrollbar the cycle needs is not reached from a settled state (measured: at every
 * padding above, `clientWidth === offsetWidth === scrollWidth === 1280` throughout); and the cycle
 * is reachable from an observer on `frame` alone, since a scrollbar changes `frame`'s own box - so
 * it predates this change rather than arriving with it. `e2e/terminal-follows-reflow.spec.ts` fences
 * the settling by asserting that the `pty.resize` traffic stops.
 *
 * The letterboxing caller needs none of that: its response is a CSS `transform`, which changes no
 * layout box at all and so is not reported by a `ResizeObserver` in the first place.
 */
function observePaneAndRenderer(frame: HTMLElement, host: HTMLElement | null, onResize: () => void): () => void {
  const sizes = new ResizeObserver(onResize);
  // `frame` keeps the **default** content-box observation while the children below take the border
  // box, and the asymmetry is the two different numbers being read rather than an oversight:
  // `clientWidth` is the padding box less the scrollbar, which for a `frame` carrying neither
  // padding nor border is its content box exactly, while `offsetWidth` is the border box. Observing
  // `frame` on the border box instead would report a change for a border this element does not have
  // and, worse, treat a scrollbar's arrival as no change at all.
  sizes.observe(frame);
  const watched = new Set<Element>();
  const retarget = (): void => {
    if (!host) return;
    for (const child of Array.from(host.children)) {
      if (watched.has(child)) continue;
      watched.add(child);
      // **`border-box`, because `offsetWidth` is the border box** and a `ResizeObserver` defaults to
      // the *content* box. The two differ by whatever padding and border the element carries, so an
      // observation left on the default is deaf to exactly the changes that move the number this is
      // watching on behalf of - measured: a padding change grows `offsetWidth` by 34px and delivers
      // no content-box entry at all.
      sizes.observe(child, { box: "border-box" });
    }
    // Pruned by **parentage**, not by `isConnected`: a node moved elsewhere in the document is still
    // connected, and one of those left observed would go on driving this pane's geometry from
    // outside it. The same correction Codex made to #498, and the cheaper test of the two anyway.
    for (const child of Array.from(watched)) {
      if (child.parentNode === host) continue;
      sizes.unobserve(child);
      watched.delete(child);
    }
  };
  retarget();
  // `childList` only, and not `subtree`: this exists to keep the observation set in step with the
  // children, which is the one thing a `ResizeObserver` cannot notice for itself. A renderer that
  // rebuilds its root - or one that has not appended it yet on the tick this subscribes - is the
  // case it covers.
  const children = host && typeof MutationObserver !== "undefined" ? new MutationObserver(retarget) : undefined;
  if (host) children?.observe(host, { childList: true });
  return () => {
    children?.disconnect();
    sizes.disconnect();
  };
}

/**
 * One session's terminal: the PTY byte stream, rendered (design §7.2, §7.3, §7.4).
 *
 * Three properties of this view are the design, not implementation detail:
 *
 * - **It fits the terminal to the pane while this viewer is the one who may write, and letterboxes
 *   otherwise.** The size used to be a property of the binding, fixed when PTY mode was entered,
 *   with every viewer letterboxing against it and a T1 restart to change it - which meant a TUI laid
 *   out for 80 columns sat in the middle of a 200-column pane and the only cure killed the agent.
 *   `pty.resize` replaces that, and the arbitration is {@link canDriveSize}: the turn-lease holder
 *   drives, and a viewer who is not the holder scales a picture of the result. That is the same rule
 *   that decides who may type, deliberately - a person working in a terminal shapes the screen they
 *   are working in, and a watcher must not reflow a TUI under them.
 * - **It never echoes.** §7.2 R2: keystrokes become bytes for the PTY master, the PTY echoes them
 *   back, and only then are they on screen. A local echo would draw input the daemon may have
 *   refused - and every write *is* refusable, because the turn lease is enforced in `cadred`.
 * - **A gap means re-attach.** `pty.snapshot.seq` is the last chunk folded into the snapshot, so
 *   `seq + 1` is the next frame expected. A byte channel has no `fromSeq`, so the only way back from
 *   a gap is a fresh attach and the snapshot it answers with.
 *
 * **Mount this with `key={sessionId}`.** A terminal holds a screen, a sequence cursor and a queue of
 * bytes that have not been written yet, none of which mean anything for a different session - and an
 * editor pane retargets by changing props rather than remounting (`workbench/panes.tsx`), so without
 * the key a tab switched to another session would keep showing the previous one's screen until its
 * next snapshot arrived.
 *
 * `createSink` is injected for the tests and defaults to the real xterm-backed one; see
 * `sink.ts` for why the renderer is behind an interface at all.
 */
export function TerminalView({
  sessionId,
  createSink = createDefaultSink,
  onOpenChat,
}: {
  sessionId: string;
  createSink?: TerminalSinkFactory;
  /** Offered when there is no terminal to show, so the pane is never a dead end. */
  onOpenChat?: () => void;
}) {
  const t = useT();
  const controller = useController();
  const known = useSessionState((s) => s.sessions.has(sessionId));
  const mode = useSessionState((s) => s.sessions.get(sessionId)?.mode);
  /**
   * What is executing the conversation, which is what decides whether an absent `mode` means
   * anything. `mode` is meaningful only while `state === "alive"`; outside that there is no binding
   * and therefore no mode, which is what the deleted `mirror` member was standing in for.
   */
  const state = useSessionState((s) => s.sessions.get(sessionId)?.state);
  const occupant = useSessionState((s) => s.sessions.get(sessionId)?.occupant);
  const status = useSessionState((s) => s.sessions.get(sessionId)?.status);
  /**
   * Whether a terminal can exist for this session at all - not a state of the session, and the one
   * reason on this pane that no action of the reader's can change.
   *
   * It has to be checked *before* the state, because the sentence the state produces is a promise:
   * a `dead` conversation was told "Opening a terminal resumes it here, in place", which for Codex
   * is simply false - there is no PTY adapter to resume it into, so the daemon refuses and this pane
   * waits for a terminal that is never coming. The liveness design §7 requires the gap to be
   * reported rather than hidden, and this is the surface a reader is looking at when it bites.
   *
   * The same derivation `SessionPanel` and the spawn surface use, so the pane that offers the
   * terminal and the pane that waits for one cannot disagree - and so a daemon that *does* advertise
   * a PTY adapter for a vendor this client's constant does not know about is believed.
   */
  const vendor = useSessionState((s) => s.sessions.get(sessionId)?.vendor);
  const machineId = useSessionState((s) => s.sessions.get(sessionId)?.machineId);
  /*
    The whole roster row rather than its `adapters`: a machine that advertised no PTY adapter and one
    that cannot launch the vendor's CLI at all look identical in that one field, and the sentence
    below has to tell them apart - it used to blame `node-pty` for both.
  */
  const machine = useSessionState(
    useShallow((s) => (machineId === undefined ? undefined : s.machines.get(machineId))),
  );
  const terminal = vendor === undefined
    ? { supported: true as const }
    : terminalAvailability(machine, vendor);
  const themeId = useSessionState((s) => s.themeId);
  const themeMode = useSessionState((s) => s.themeMode);
  const userId = useSessionState(selectViewerUserId);
  const holderUserId = useSessionState((s) => s.turns.get(sessionId)?.holder?.userId);
  /**
   * Read for the same reason the lease is: an observer may not write, and reflowing a TUI **is**
   * writing to it. Without this the daemon refuses the resize (`manager.ts` checks the role first)
   * while this view has already reflowed its own renderer - so an observer would render the child's
   * bytes into a grid the child never had, for as long as the session lasted.
   */
  const isObserver = useSessionState(
    (s) => (s.presence.get(sessionId) ?? []).find((v) => v.userId === selectViewerUserId(s))?.role === "observer",
  );
  /**
   * **Whose pane decides the shape of a screen several people are watching.**
   *
   * The turn-lease holder drives, and when the lease is free whoever is looking may. This is not a
   * new concept invented for geometry - it is exactly the rule `cadred` applies to a keystroke, and
   * reusing it is what makes the answer defensible:
   *
   * - Typing claims the lease, so **the person typing is the person whose pane sets the size**. A
   *   viewer cannot reflow a TUI under somebody mid-sentence, which is the failure that matters:
   *   a reflow moves the line they are reading and re-wraps what they have written.
   * - Two viewers measuring the same terminal would otherwise resize it on every layout change in
   *   either, and the agent would redraw at whichever size lost the race last.
   * - A **free** lease still lets a reader fit it, because the alternative is worse than the race it
   *   avoids: a solo reader who has not typed yet would sit at the size the child was born at -
   *   80x24 - which is the very complaint that retired the size picker. The race it admits needs two
   *   people watching one idle terminal in differently shaped panes, converges after one round (the
   *   fit runs on this pane's own `ResizeObserver`, which a remote resize does not fire), and ends
   *   the moment either of them types.
   *
   * **The role is part of it, not only the lease.** An observer is refused a resize by the daemon
   * exactly as they are refused a keystroke, so a view that asked anyway would reflow *its own*
   * renderer and then render the child's bytes into a grid the child never adopted - a permanent
   * local corruption produced by the one participant who is not allowed to change anything. (The
   * daemon answers a refusal with the current screen, so a view that gets this wrong is corrected;
   * this is what stops it being wrong in the first place.)
   *
   * The daemon enforces the same rule, so this is not the security boundary - it is what stops the
   * ordinary case being a message the daemon throws away.
   */
  const canDriveSize = !isObserver && (holderUserId === undefined || holderUserId === userId);

  const frameRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const sinkRef = useRef<TerminalSink | undefined>(undefined);
  /** The `pty.output.seq` the stream should deliver next; `undefined` until a snapshot arrives. */
  const expectedRef = useRef<number | undefined>(undefined);
  /**
   * Bytes that arrived before the terminal existed.
   *
   * Unavoidable rather than defensive: the terminal cannot be constructed until the first snapshot
   * says how wide the binding is, and constructing it is asynchronous (the module is loaded on
   * demand). Whatever the daemon sends in between is real output, and dropping it would leave the
   * screen wrong for the rest of the session.
   */
  const pendingRef = useRef<Uint8Array[]>([]);
  /** Whether the queued bytes start a new screen. Set by a snapshot; see `TerminalSink.reset`. */
  const pendingResetRef = useRef(false);
  /**
   * The grid the terminal is on, readable synchronously from the frame handler.
   *
   * One ref, where there used to be two. The second (`sinkSizeRef`) existed because a snapshot at a
   * new size *rebuilt* the terminal, so between the snapshot and the rebuild `sinkRef` pointed at a
   * terminal that was about to be disposed and draining into it consumed the snapshot the
   * replacement needed. Nothing rebuilds on a size change any more - the renderer is resized in
   * place - so that window does not exist and neither does the ref that guarded it.
   */
  const sizeRef = useRef<{ cols: number; rows: number } | undefined>(undefined);

  const [size, setSize] = useState<{ cols: number; rows: number } | undefined>(undefined);
  const [truncated, setTruncated] = useState(false);
  const [scale, setScale] = useState(1);
  const [nativeZoom, setNativeZoom] = useState(false);
  useEffect(() => {
    setNativeZoom(false);
  }, [sessionId]);
  const [sinkError, setSinkError] = useState<string | undefined>(undefined);
  /** A terminal exists and is open. Drives the effects that can only run against a live one. */
  const [ready, setReady] = useState(false);
  /**
   * The way back out of the terminal - see `focusEscape.tsx`.
   *
   * This view is where the trap is worst, because the effect below **takes** focus the moment the
   * terminal is ready: a keyboard user who pressed Enter on the Terminal entry was put somewhere
   * they could not leave without a mouse. The taking is still right (a terminal you have to click
   * before typing is not a terminal); what was missing is the door.
   */
  const { tabMovesFocus, hintId, sinkOptions: escapeOptions } = useTerminalFocusEscape();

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
   * Subscribe to the byte stream, once the binding says there is one.
   *
   * **Gated on `mode`, and that is not an optimisation.** `pty.attach` on a session with no terminal is
   * refused ("session <id> has no terminal"), and entering PTY mode is a *restart* - so attaching the
   * moment the tab opens means asking before the process exists and being told no, which then surfaces
   * as an alarming notice about a rebind that is in fact working. Waiting for the summary to report
   * `pty` also handles the two other cases that would otherwise attach for nothing: a restored terminal
   * tab whose session has since gone back to `sdk`, and one whose session has ended.
   *
   * An absent `mode` means a daemon that predates the conversation/binding split and has no PTY mode at
   * all, so there is nothing to wait for and nothing to ask.
   *
   * Deliberately independent of `size`: re-subscribing when the terminal is rebuilt would detach and
   * re-attach for a change that happened entirely on this side, costing a round trip and a second
   * snapshot.
   */
  useEffect(() => {
    if (mode !== "pty") return;
    const onFrame = (frame: PtyFrame): void => {
      const action = ptyAction(expectedRef.current, frame);
      switch (action.kind) {
        case "reset": {
          expectedRef.current = action.nextSeq;
          setTruncated(action.truncated);
          pendingRef.current = [action.bytes];
          pendingResetRef.current = true;
          // A snapshot at a different size is a **resize**, not a new binding, so the renderer is
          // resized in place and the snapshot replays into it. It used to mean a rebuild, because
          // the only thing that could change an agent PTY's geometry was a new binding; now the
          // daemon re-broadcasts a snapshot after every `pty.resize`, and rebuilding on each one
          // would throw away the screen the snapshot is about to restore - and re-take focus.
          sizeRef.current = { cols: action.cols, rows: action.rows };
          setSize(sizeRef.current);
          sinkRef.current?.resize?.(action.cols, action.rows);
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
          // Nothing on screen can be trusted from here. `expectedRef` goes back to "no snapshot yet",
          // which makes the frames already in flight `ignore` rather than a second gap - without it
          // the resync races the frames it asked for and re-triggers itself.
          expectedRef.current = undefined;
          pendingRef.current = [];
          pendingResetRef.current = false;
          controller.ptyResync(sessionId);
          return;
        }
        default:
          return;
      }
    };
    return controller.ptyAttach(sessionId, onFrame);
  }, [controller, sessionId, drain, mode]);

  /**
   * Build the terminal, once - it is resized, never rebuilt (see the `reset` branch above).
   *
   * **Gated on `started`, not on `size`, and that is the load-bearing part of the dependency list.**
   * A dependency on the size object would re-run this on every resize: dispose the renderer, build a
   * new one, and lose both the screen and the focus of whoever was typing - which is precisely what
   * a terminal that follows the pane would do on every drag of a splitter.
   *
   * It still waits for the first snapshot rather than building eagerly. Not for the geometry any
   * more, but because `size === undefined` is what renders the sentence explaining a session that
   * has no terminal at all; building an empty black rectangle for one would say nothing true.
   */
  const started = size !== undefined;
  useEffect(() => {
    if (!started) return;
    const host = hostRef.current;
    if (!host) return;
    let cancelled = false;
    let sink: TerminalSink | undefined;
    const built = sizeRef.current ?? { cols: DEFAULT_PTY_COLS, rows: DEFAULT_PTY_ROWS };
    void createSink(host, { ...built, ...escapeOptions })
      .then((created) => {
        if (cancelled) {
          created.dispose();
          return;
        }
        sink = created;
        sinkRef.current = created;
        // A snapshot that arrived while the renderer was loading may have moved the grid on - the
        // module is fetched on demand, so this is an ordinary interleaving rather than a rare one.
        // Only when it *did* move: a redundant `resize` to the size it was just built at costs an
        // xterm reflow and a repaint for nothing.
        const wanted = sizeRef.current;
        if (wanted && (wanted.cols !== built.cols || wanted.rows !== built.rows)) {
          created.resize?.(wanted.cols, wanted.rows);
        }
        setSinkError(undefined);
        setReady(true);
        drain();
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        // Said out loud rather than left as an empty rectangle: a terminal that could not be built
        // looks exactly like one with nothing on it yet.
        setSinkError(error instanceof Error ? error.message : String(error));
      });
    return () => {
      cancelled = true;
      setReady(false);
      if (sinkRef.current === sink) sinkRef.current = undefined;
      sink?.dispose();
      // The queue is kept: whatever has not been written yet is still owed to the next renderer.
    };
  }, [createSink, started, drain, escapeOptions]);

  /**
   * Keystrokes out. §7.2 R3: whether they are allowed is the daemon's decision, never this one.
   *
   * Chunked, because `onData` is not one keystroke: a **paste** arrives as a single event carrying the
   * whole clipboard, and `pty.input.dataB64` is capped at 64 KiB by a zod `.max()` - so an oversized
   * frame is rejected outright rather than truncated, and a pasted log would reach no process at all.
   */
  useEffect(() => {
    if (!ready) return;
    return sinkRef.current?.onData((data) => {
      for (const chunk of encodeKeystrokeChunks(data)) controller.sendPtyInput(sessionId, chunk);
    });
  }, [ready, controller, sessionId]);

  /**
   * Take the keyboard once there is a terminal to take it, which the editor pane cannot do for us.
   *
   * The pane focuses its opted-in element when a tab is activated (`workbench/panes.tsx`), and for a
   * terminal tab that happens **before the first snapshot has arrived** - so there is nothing to focus
   * yet, and opening a terminal and typing would send the keystrokes nowhere until the user clicked the
   * screen. The pane has no way to notice the terminal appearing later; this is that notification.
   *
   * Two guards, because focus is not ours to take unconditionally. `offsetParent` is null for a hidden
   * tab (VS Code hides an inactive pane with `display: none`), so a terminal coming up in the
   * background does not yank the keyboard out of the pane the user is actually in. And a live text
   * field is never interrupted - a composer or the rename box being focused means somebody is typing
   * into it, which outranks a terminal that has just finished loading. A *button* (the view switch that
   * opened this tab) is fair game, and is the ordinary case.
   */
  useEffect(() => {
    if (!ready) return;
    const host = hostRef.current;
    if (!host || host.offsetParent === null) return;
    const active = document.activeElement as HTMLElement | null;
    const tag = active?.tagName;
    if (tag === "TEXTAREA" || tag === "INPUT" || active?.isContentEditable === true) return;
    sinkRef.current?.focus();
  }, [ready]);

  /** Follow a theme switch under a live terminal, rather than leaving it in the old palette. */
  useEffect(() => {
    if (!ready) return;
    sinkRef.current?.applyTheme();
  }, [ready, themeId, themeMode]);

  /**
   * Fit the grid to the pane, and tell the daemon - **only while this view may drive the size**.
   *
   * Guarded against a redundant resize: a
   * `ResizeObserver` fires for changes that do not cross a cell boundary, and a message per pixel
   * would put a `SIGWINCH` on the wire for every frame of a splitter drag.
   *
   * See {@link canDriveSize} for why this one and not another; the daemon enforces the same rule, so
   * a viewer who slips through here is refused there rather than reflowing the screen.
   */
  useEffect(() => {
    if (!ready || !canDriveSize) return;
    const frame = frameRef.current;
    if (!frame) return;
    const fit = (): void => {
      const sink = sinkRef.current;
      const grid = sizeRef.current;
      if (!sink || !grid) return;
      /**
       * **A pane with no area knows nothing, and must not say anything.**
       *
       * `fitToBox` floors a zero box to 1x1 - correct for it, because `xterm.resize(0, 0)` throws
       * and the protocol rejects a zero axis - but 1x1 is a *measurement* here, and sending it
       * would reshape a screen several people are watching down to one cell. A hidden tab measures
       * zero (VS Code hides an inactive pane with `display: none`), and so does a pane between
       * mount and first layout, so this is the ordinary case rather than a corner of it. The
       * observer fires again when the pane has a size.
       */
      if (frame.clientWidth <= 0 || frame.clientHeight <= 0) return;
      const cell = cellSizeOf(sink.naturalSize(), grid);
      /**
       * ...and the same for the **renderer**, which is a second thing that measures zero.
       *
       * `naturalSize()` is the terminal's own pixel box, and it is zero for a terminal that has not
       * been laid out - which a freshly created one has not, on the tick this effect first runs. A
       * zero cell makes `fitToBox` floor to 1x1 exactly as a zero pane does, so guarding only the
       * pane leaves the same 1x1 reachable by the other route: a frame with area and a renderer
       * without one.
       */
      if (!(cell.width > 0) || !(cell.height > 0)) return;
      const next = fitToBox({ width: frame.clientWidth, height: frame.clientHeight }, cell);
      if (next.cols === grid.cols && next.rows === grid.rows) return;
      sizeRef.current = next;
      setSize(next);
      sink.resize?.(next.cols, next.rows);
      controller.resizePty(sessionId, next.cols, next.rows);
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    // The pane *and* the renderer, because `fit` reads both - see {@link observePaneAndRenderer}. A
    // cell is `naturalSize() / grid`, so a renderer that re-measures itself under a pane that never
    // moved leaves this dividing by a stale pixel box, and the grid it computes stops fitting the
    // screen it is computed for.
    return observePaneAndRenderer(frame, hostRef.current, fit);
  }, [ready, canDriveSize, controller, sessionId]);

  /**
   * Letterbox: measure, scale, never resize (§7.4) - **for the viewers who are not driving**.
   *
   * Still the answer for everyone else, because the screen is one screen: a pane of the wrong shape
   * pads, a pane too small gets a scaled-down picture rather than a clipped one, and clipping is not
   * an option because a clipped terminal hides the line the agent is asking its question on.
   *
   * A driving pane is pinned to 1 rather than measured. It just fitted the grid to this box, so the
   * measurement would come back a fraction over 1 - the flooring in `fitToBox` leaves up to a cell
   * spare on each axis - and magnify a terminal that is already exactly the right size, blurring
   * every glyph in it to reclaim half a column.
   */
  useEffect(() => {
    if (!ready) return;
    const frame = frameRef.current;
    if (!frame) return;
    const measure = (): void => {
      const natural = sinkRef.current?.naturalSize() ?? { width: 0, height: 0 };
      const fitted = letterboxScale({ width: frame.clientWidth, height: frame.clientHeight }, natural);
      /**
       * A driving pane is pinned to 1 **only while its own grid fits**, and the qualification is
       * load-bearing rather than defensive.
       *
       * Pinning unconditionally was wrong in the one case that matters: with the lease free, every
       * viewer may drive, and the last resize to reach the daemon wins - so a pane that lost that
       * race is showing somebody *else's* larger grid while believing it fitted this box itself. At
       * a flat scale of 1 that screen is clipped, and a clipped terminal hides the line the agent is
       * asking its question on. `fitted < 1` is precisely "it does not fit", so honouring it there
       * costs nothing and closes the case.
       *
       * Above 1 the pin stands: a pane that really did fit its own grid has at most a cell's slack
       * on each axis, and magnifying by that fraction blurs every glyph to reclaim it.
       */
      setScale(canDriveSize && fitted > 1 ? 1 : fitted);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    // Both boxes again, and for this caller the renderer's is the *whole* numerator: a letterbox is
    // `pane / natural`, so a screen that grew under a pane that did not is exactly the case where
    // the scale has to change and nothing on `frame` fires. Left unwatched, the picture spills out
    // of the pane and the line the agent is asking its question on is the one that is clipped.
    return observePaneAndRenderer(frame, hostRef.current, measure);
  }, [ready, size, canDriveSize]);

  /**
   * The binding says it is not a PTY. Not the same as "no snapshot yet": one is a session that has
   * no terminal and will not grow one on its own, the other is a wait.
   *
   * `known` is what keeps those apart. A session the store has not heard of yet is a wait - at boot the
   * roster arrives over the socket, and a restored terminal tab renders first. Only a session the daemon
   * *has* described, in a mode that is not `pty`, is a definite no.
   */
  const noTerminal = known && mode !== "pty";
  /**
   * Whether the transcript will really offer a switch to a terminal: `SessionPanel`'s `canEnterPty`
   * (its `canRebind`, plus a vendor this machine runs in a terminal), restated over what this view
   * reads. Anything looser would send the reader to a transcript with no such offer on it - an
   * ended session, an observer, an alive binding that reports no mode.
   */
  const switchable =
    !isObserver && status === "running" && (state === "alive" ? mode !== undefined : state === "dead") && terminal.supported;

  const effectiveScale = nativeZoom ? 1 : scale;
  const letterboxed = scale < 1;

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {truncated ? (
        <p
          role="status"
          aria-label="terminal truncated"
          className="px-3 py-1 text-xs text-muted-foreground"
        >
          Earlier output was dropped - this screen starts from what the daemon still held.
        </p>
      ) : null}
      {/*
        The refusal channel. Every PTY write is lease-gated in `cadred` and refused by name, and a
        terminal renders no transcript, so without this a keystroke that reached no process would be
        perfectly silent - which is indistinguishable from one the agent simply ignored.
      */}
      <SendFailureNotice
        sessionId={sessionId}
        className="bg-destructive/10 px-3 py-1.5 text-xs"
      />
      {ready && size !== undefined && (letterboxed || nativeZoom) ? (
        <div className="flex items-center justify-end gap-2 border-b border-divider bg-muted/30 px-3 py-1 text-xs text-muted-foreground">
          <span>
            {nativeZoom
              ? t("session.terminal.nativeZoomActive")
              : t("session.terminal.letterboxedHint", { percent: Math.round(scale * 100) })}
          </span>
          <button
            type="button"
            aria-pressed={nativeZoom}
            data-testid="terminal-zoom-toggle"
            onClick={() => setNativeZoom((v) => !v)}
            className={`rounded-sm border border-border bg-background px-2 py-0.5 text-xs font-medium text-foreground hover:bg-accent ${FOCUS_RING}`}
          >
            {nativeZoom ? t("session.terminal.fitPane") : t("session.terminal.nativeZoom")}
          </button>
        </div>
      ) : null}
      <div
        ref={frameRef}
        aria-label="terminal"
        data-terminal-scale={effectiveScale}
        data-terminal-cols={size?.cols}
        data-terminal-rows={size?.rows}
        className={`relative flex min-h-0 min-w-0 flex-1 overflow-auto bg-background ${
          nativeZoom ? "items-start justify-start" : "items-center justify-center"
        }`}
      >
        {/*
          The transform is the letterbox: it fits the binding's screen to the pane, capped so that a
          very large pane does not magnify it past readability, and the flex centring above puts it in
          the middle of whatever space it did not fill. When 1:1 native zoom is toggled on (#998 §1),
          the container switches to top-left flow so the whole grid can be panned and read at 1:1.
        */}
        <div
          ref={hostRef}
          className="shrink-0"
          style={{
            transform: `scale(${effectiveScale})`,
            transformOrigin: nativeZoom ? "top left" : "center center",
          }}
        />
        {/*
          Worded to be true *during* a rebind as well as outside one.

          Entering PTY mode restarts the agent, and the view switch opens this tab straight away - so for
          the second or two the restart takes, the summary still says `sdk` and this is what a user who
          has just asked for a terminal reads. "There is no terminal" would flatly contradict what they
          just did; "not running in one yet, and this view fills in when it is" is true either way. A
          rebind that is *refused* is not left to this text: it arrives as a named refusal notice above.
        */}
        {(!ready || size === undefined) && sinkError === undefined ? (
          <p role="status" aria-label="terminal pending" className="absolute inset-0 m-auto h-fit max-h-full max-w-md overflow-y-auto p-6 text-center text-xs text-muted-foreground">
            {!noTerminal
              ? "Waiting for the terminal…"
              /*
                An ended session first, because "has ended" is the whole answer and outranks how it
                would have run. Then the vendor, above every `state` arm: those describe what it
                *would take* to get a terminal here ("take it over", "opening a terminal resumes it
                in place"), and for a vendor with no PTY adapter each of them is a route that does
                not exist. Modal rather than present tense - "can only be run as" - so the sentence
                stays true of a conversation that is not running at all.
              */
              : status !== undefined && status !== "running"
                ? "This session has ended, so there is no terminal to attach to."
                : !terminal.supported
                  // Three reasons, and each sends the reader somewhere else - the same split
                  // `SessionPanel` and `SpawnModeChoice` draw, said once more here because this pane
                  // is where a reader ends up when they did not read either. The `cli-missing` arm
                  // carries the daemon's own resolution failure when it sent one, because that
                  // sentence names the executable and the fix.
                  ? terminal.reason === "cli-missing"
                    ? `This machine cannot run ${vendor} at all, so nothing will attach a terminal here - or a chat. ${terminal.detail ?? `CADRE found no usable ${vendor} CLI on it - install it there, or point CADRE at the executable.`}`
                    : terminal.reason === "no-pty-adapter"
                      ? `This machine can run ${vendor}, but its daemon advertises no ${vendor} terminal adapter - usually because node-pty failed to load there - so it will not attach a terminal. Another machine may still offer one.`
                      /*
                        D9's Preview gate, shared with the pane's standing note and the spawn dialog
                        rather than spelled a third time here. This arm used to say "CADRE has no
                        terminal adapter for {vendor}", which was written when it meant Codex alone and
                        reads as a permanent boundary of the product; the adapter exists, and the
                        reader of *this* pane is the one who asked for a terminal, so the sentence they
                        get has to say that nothing is broken and nowhere else is better.
                      */
                      // Translated, not the English constant -- see SessionPanel.
                      : t("spawn.spawnModeChoice.terminalGated")
                  : state !== undefined && state !== "alive"
                    // No binding, therefore no mode - the case that used to print "the agent is in
                    // mirror mode", which named a mode that was really the absence of one.
                    ? state === "occupied"
                      // An occupant CADRE cannot identify must not be described as one it can - but
                      // both branches say something *was found*, because with `unknown` collapsed
                      // into `dead`, `occupied` never means "not sure".
                      ? occupant?.kind === "unnamed"
                        ? "CADRE found a process holding this conversation but cannot tell which one, so it has not attached a terminal."
                        : "Something outside CADRE is running this session, so this terminal is not CADRE's to attach to. Take it over to run it here."
                      : "Nothing is running this conversation. Opening a terminal resumes it here, in place."
                    : mode === undefined
                      ? "This daemon does not report how a session is being run, so it has no terminal."
                      : `Not running in a terminal yet - the agent is in ${mode} mode. This view fills in once it is.`}
          </p>
        ) : null}
        {sinkError !== undefined ? (
          <p role="alert" aria-label="terminal failed" className="absolute inset-0 m-auto h-fit max-h-full max-w-md overflow-y-auto p-6 text-center text-xs text-destructive">
            The terminal could not be started: {sinkError}
          </p>
        ) : null}
      </div>
      {/*
        Only once there is a terminal to be trapped in. Said above a session that has no terminal it
        would be advice about a screen that is not there.
      */}
      {ready ? <TerminalFocusHint id={hintId} tabMovesFocus={tabMovesFocus} /> : null}
      {noTerminal && onOpenChat ? (
        <p className="px-3 py-1.5 text-xs text-muted-foreground">
          {switchable
            ? "Switching it to a terminal restarts the agent, and is offered on the transcript, or "
            : "The conversation is still there to read - "}
          <button type="button" className={`rounded-sm underline hover:text-foreground ${FOCUS_RING}`} onClick={onOpenChat}>
            open the transcript
          </button>
          .
        </p>
      ) : null}
    </div>
  );
}
