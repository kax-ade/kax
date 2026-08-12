import { useCallback, useEffect, useRef, useState } from "react";
import { useController, useSessionState } from "../../react/context.js";
import { SendFailureNotice } from "../SendFailureNotice.js";
import { encodeKeystrokeChunks, letterboxScale, ptyAction, type PtyFrame } from "./ptyStream.js";
import type { TerminalSink, TerminalSinkFactory } from "./sink.js";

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
 * One session's terminal: the PTY byte stream, rendered (design §7.2, §7.3, §7.4).
 *
 * Three properties of this view are the design, not implementation detail:
 *
 * - **It never resizes the terminal.** The size is a property of the *binding*, fixed when PTY mode
 *   was entered, and every viewer letterboxes against it (§7.3). Changing it is a T1 rebind, so
 *   there is no resize path here to get wrong - a pane of the wrong shape gets padding, and a pane
 *   too small gets a scaled-down picture of the same screen.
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
  const themeId = useSessionState((s) => s.themeId);
  const themeMode = useSessionState((s) => s.themeMode);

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
  /** The size the *stream* is currently on, readable synchronously from the frame handler. */
  const sizeRef = useRef<{ cols: number; rows: number } | undefined>(undefined);
  /**
   * The size the *live terminal* was built at, which is not the same thing for one render.
   *
   * Between a snapshot at a new size and the effect that rebuilds the terminal, `sinkRef` still points
   * at the old one. Without this, a `pty.output` arriving in that window drains the queue into a
   * terminal that is about to be disposed - and the replacement then comes up blank, because the
   * snapshot it needed has already been consumed. Two frames in one macrotask is the ordinary case on a
   * socket, so this is a race that happens, not one that could.
   */
  const sinkSizeRef = useRef<{ cols: number; rows: number } | undefined>(undefined);

  const [size, setSize] = useState<{ cols: number; rows: number } | undefined>(undefined);
  const [truncated, setTruncated] = useState(false);
  const [scale, setScale] = useState(1);
  const [sinkError, setSinkError] = useState<string | undefined>(undefined);
  /** A terminal exists and is open. Drives the effects that can only run against a live one. */
  const [ready, setReady] = useState(false);

  const drain = useCallback(() => {
    const sink = sinkRef.current;
    if (!sink) return;
    // The live terminal is the wrong size for what is queued, so it is on its way out: hold the bytes
    // for the one being built. See {@link sinkSizeRef}.
    const held = sinkSizeRef.current;
    const wanted = sizeRef.current;
    if (held === undefined || wanted === undefined || held.cols !== wanted.cols || held.rows !== wanted.rows) {
      return;
    }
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
          const current = sizeRef.current;
          if (current !== undefined && current.cols === action.cols && current.rows === action.rows) {
            // Same binding size: replay into the terminal that is already open. This is the ordinary
            // case, because every re-attach answers with a snapshot.
            drain();
            return;
          }
          // A different size means a different binding, so the terminal is rebuilt. The queue is
          // deliberately *not* drained here: writing into a terminal that is about to be disposed
          // would consume the snapshot the new one has to come up showing.
          sizeRef.current = { cols: action.cols, rows: action.rows };
          setSize(sizeRef.current);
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

  /** Build (and rebuild) the terminal, once the binding's size is known. */
  useEffect(() => {
    if (!size) return;
    const host = hostRef.current;
    if (!host) return;
    let cancelled = false;
    let sink: TerminalSink | undefined;
    void createSink(host, size)
      .then((created) => {
        if (cancelled) {
          created.dispose();
          return;
        }
        sink = created;
        sinkRef.current = created;
        sinkSizeRef.current = size;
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
      if (sinkRef.current === sink) {
        sinkRef.current = undefined;
        sinkSizeRef.current = undefined;
      }
      sink?.dispose();
      // The queue is kept: the only thing that rebuilds a terminal is a snapshot at a new size, and
      // that snapshot is what is queued.
    };
  }, [createSink, size, drain]);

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

  /** Letterbox: measure, scale, never resize. See {@link letterboxScale} and §7.3. */
  useEffect(() => {
    if (!ready) return;
    const frame = frameRef.current;
    if (!frame) return;
    const measure = (): void => {
      const natural = sinkRef.current?.naturalSize() ?? { width: 0, height: 0 };
      setScale(letterboxScale({ width: frame.clientWidth, height: frame.clientHeight }, natural));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(frame);
    return () => observer.disconnect();
  }, [ready, size]);

  /**
   * The binding says it is not a PTY. Not the same as "no snapshot yet": one is a session that has
   * no terminal and will not grow one on its own, the other is a wait.
   *
   * `known` is what keeps those apart. A session the store has not heard of yet is a wait - at boot the
   * roster arrives over the socket, and a restored terminal tab renders first. Only a session the daemon
   * *has* described, in a mode that is not `pty`, is a definite no.
   */
  const noTerminal = known && mode !== "pty";

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {truncated ? (
        <p
          role="status"
          aria-label="terminal truncated"
          className="border-b border-border px-3 py-1 text-xs text-muted-foreground"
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
        className="border-b border-destructive/50 px-3 py-1.5 text-xs"
      />
      <div
        ref={frameRef}
        aria-label="terminal"
        data-terminal-scale={scale}
        data-terminal-cols={size?.cols}
        data-terminal-rows={size?.rows}
        className="relative flex min-h-0 min-w-0 flex-1 items-center justify-center overflow-auto bg-background"
      >
        {/*
          The transform is the letterbox: it fits the binding's screen to the pane, capped so that a
          very large pane does not magnify it past readability, and the flex centring above puts it in
          the middle of whatever space it did not fill.
        */}
        <div
          ref={hostRef}
          className="shrink-0"
          style={{ transform: `scale(${scale})`, transformOrigin: "center center" }}
        />
        {/*
          Worded to be true *during* a rebind as well as outside one.

          Entering PTY mode restarts the agent, and the view switch opens this tab straight away - so for
          the second or two the restart takes, the summary still says `sdk` and this is what a user who
          has just asked for a terminal reads. "There is no terminal" would flatly contradict what they
          just did; "not running in one yet, and this view fills in when it is" is true either way. A
          rebind that is *refused* is not left to this text: it arrives as a named refusal notice above.
        */}
        {size === undefined && sinkError === undefined ? (
          <p aria-label="terminal pending" className="absolute max-w-md text-center text-xs text-muted-foreground">
            {!noTerminal
              ? "Waiting for the terminal…"
              : status !== undefined && status !== "running"
                ? "This session has ended, so there is no terminal to attach to."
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
          <p aria-label="terminal failed" className="absolute max-w-md text-center text-xs text-destructive">
            The terminal could not be started: {sinkError}
          </p>
        ) : null}
      </div>
      {noTerminal && onOpenChat ? (
        <p className="border-t border-border px-3 py-1.5 text-xs text-muted-foreground">
          Switching it to a terminal restarts the agent, and is offered on the transcript, or{" "}
          <button type="button" className="underline hover:text-foreground" onClick={onOpenChat}>
            open the transcript
          </button>
          .
        </p>
      ) : null}
    </div>
  );
}
