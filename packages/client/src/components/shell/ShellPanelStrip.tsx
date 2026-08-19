import { useEffect, useRef, useState } from "react";
import { useController, useSessionState } from "../../react/context.js";
import { ShellTerminalView } from "./ShellTerminalView.js";
import { shellPanelTitle } from "./shellStream.js";
import type { TerminalSinkFactory } from "../terminal/sink.js";
import { useT } from "../../i18n/index.js";

/**
 * The terminal **panel**: where a user goes when they ask "where is the terminal?".
 *
 * That question is the origin of this whole feature. The only entry to a terminal in this client was
 * "Run in a terminal…" on a session, which opens the *agent's TUI* — you cannot run `git log` in it,
 * entering it restarts the agent, and it renders only for a session that satisfies four conditions
 * at once. A user whose roster was mirrors and ended sessions had no session that could show the
 * button, so nothing on screen named a terminal at all.
 *
 * The vocabulary here is the one a user already has, and it is why this is a strip of tabs rather
 * than an editor pane: a terminal is a panel you **open**, **hide**, **resize** and have **several**
 * of. Hidden rather than closed is the important half — hiding is free and reversible, closing kills
 * a shell, and the daemon keeps the terminal for the principal either way, so it is still there
 * after a reload.
 */
export function ShellPanelStrip({
  createSink,
  /** Where a new terminal starts. The active project's directory when there is one. */
  defaultProjectId,
}: {
  createSink?: TerminalSinkFactory;
  defaultProjectId?: string;
}) {
  const t = useT();
  const controller = useController();
  const shells = useSessionState((s) => s.shells);
  const shellError = useSessionState((s) => s.shellError);
  const connection = useSessionState((s) => s.connection);
  const [open, setOpen] = useState(false);
  const [activeId, setActiveId] = useState<string | undefined>(undefined);
  /**
   * The roster this component last acted on, by **identity**, so an *addition* can be told from a
   * first load — and from a replay.
   *
   * Identity rather than a copied set of ids, because StrictMode runs every effect twice with the
   * same values: a set copied on the first pass makes the second pass see every terminal as newly
   * added, which selected the *last* tab on load instead of the first. The store publishes a new Map
   * only when the roster actually changes, so comparing identity is exactly "is this the same roster
   * I already handled".
   */
  const handledRef = useRef<Map<string, unknown> | undefined>(undefined);

  const terminals = [...shells.values()];
  const active = activeId !== undefined && shells.has(activeId) ? activeId : terminals[0]?.terminalId;

  /**
   * Ask what terminals this principal already has, once the socket is up.
   *
   * Not optional, and not merely a nicety: ownership is by principal rather than by connection, so a
   * reload lands here with terminals already running on the daemon and nothing on screen. Without
   * this the panel would look empty and "New terminal" would spend one of the caps re-opening
   * something that never went away.
   */
  useEffect(() => {
    if (connection !== "connected") return;
    controller.listShells();
  }, [connection, controller]);

  /**
   * Which tab is showing.
   *
   * Two different rules, because they answer two different questions. A terminal that **appears**
   * while the panel is open is one the user just asked for, so it is selected — anything else would
   * make "New terminal" look like it did nothing. The **first** roster, on the other hand, is a
   * reload finding terminals that were already there, and jumping to the last of those would be a
   * guess about which one somebody was using.
   */
  useEffect(() => {
    const handled = handledRef.current;
    if (handled === shells) return; // the same roster again: a StrictMode replay, not a change
    handledRef.current = shells;
    const ids = [...shells.keys()];
    // Going from *no* terminals to some is a first load however it arrives - and it always arrives
    // as an update rather than at mount, because the roster is answered over the socket. Treating
    // that as "two were added" is what made a reload open the last tab instead of the first.
    if (handled === undefined || handled.size === 0) {
      setActiveId((held) => held ?? ids[0]);
      return;
    }
    const added = ids.filter((id) => !handled.has(id));
    if (added.length > 0) setActiveId(added[added.length - 1]);
  }, [shells]);

  const openTerminal = (): void => {
    setOpen(true);
    controller.openShell(defaultProjectId === undefined ? {} : { projectId: defaultProjectId });
  };

  return (
    <div className="flex shrink-0 flex-col bg-card" data-testid="shell-panel">
      <div className="flex items-center gap-1 px-2 py-1 text-xs">
        <button
          type="button"
          aria-label={t("shell.panelStrip.toggleAria")}
          aria-expanded={open}
          className="rounded px-2 py-0.5 font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
          onClick={() => setOpen((was) => !was)}
        >
          {terminals.length > 0
            ? t("shell.panelStrip.labelWithCount", { count: terminals.length })
            : t("shell.panelStrip.label")}
        </button>
        {open ? (
          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
            {terminals.map((terminal) => (
              <button
                key={terminal.terminalId}
                type="button"
                aria-label={t("shell.panelStrip.tabAria", { name: shellPanelTitle(terminal.cwd) })}
                aria-pressed={terminal.terminalId === active}
                data-terminal-tab={terminal.terminalId}
                className={`shrink-0 rounded px-2 py-0.5 ${
                  terminal.terminalId === active ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent/50"
                }`}
                onClick={() => setActiveId(terminal.terminalId)}
              >
                {shellPanelTitle(terminal.cwd)}
              </button>
            ))}
          </div>
        ) : null}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          <button
            type="button"
            aria-label={t("shell.panelStrip.newTerminalAria")}
            className="rounded px-2 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={openTerminal}
          >
            {t("shell.panelStrip.newTerminal")}
          </button>
          {open && active !== undefined ? (
            <button
              type="button"
              aria-label={t("shell.panelStrip.closeTerminalAria")}
              className="rounded px-2 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
              // Closing a *panel* is hiding it; this ends the shell, which is why it says so.
              onClick={() => controller.closeShell(active)}
            >
              {t("shell.panelStrip.killTerminal")}
            </button>
          ) : null}
        </div>
      </div>
      {/*
        The refusal channel. Every terminal operation is authorized daemon-side and refused by name -
        a remote connection, a role that is not owner, an elevated daemon, a cap - and a terminal
        renders no transcript, so without this a refused open is perfectly silent.
      */}
      {shellError !== undefined ? (
        <p role="status" aria-label={t("shell.panelStrip.refusedAria")} className="bg-destructive/10 px-3 py-1 text-xs text-destructive">
          {shellError}
        </p>
      ) : null}
      {open ? (
        <div className="h-64 min-h-0">
          {active === undefined ? (
            <p className="p-3 text-xs text-muted-foreground">
              {t("shell.panelStrip.emptyState")}
            </p>
          ) : (
            /*
              `key` is the terminal id, so switching tabs *remounts*. A terminal holds a screen, a
              sequence cursor and a queue of undrained bytes, none of which mean anything for a
              different terminal - and a retargeted view would show the previous one's screen until
              its next snapshot arrived.
            */
            <ShellTerminalView key={active} terminalId={active} {...(createSink === undefined ? {} : { createSink })} />
          )}
        </div>
      ) : null}
    </div>
  );
}
