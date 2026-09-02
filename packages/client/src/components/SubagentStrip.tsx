import { useShallow } from "zustand/react/shallow";
import { Bot, Plus } from "lucide-react";
import type { SessionSummary, Vendor } from "@cadre/protocol";
import { useT } from "../i18n/index.js";
import { useController, useSessionState } from "../react/context.js";
import { isSubagent, subagentsOf } from "../store/subagents.js";
import { openSubagentEditor } from "../workbench/subagentPane.js";
import { sessionTitle } from "./session-list.js";
import { vendorAvailability } from "./SpawnModeChoice.js";

/** Product names, untranslated - see `SessionPanel`'s copy of the same table. */
const VENDOR_LABELS: Record<string, string> = { claude: "Claude", codex: "Codex", gemini: "Gemini" };

/** The two a chat can delegate to. Gemini is left out for `DRAFT_VENDORS`' reason. */
const SUBAGENT_VENDORS: readonly Vendor[] = ["claude", "codex"];

/**
 * The chat's subagents, directly under the agent board: the ones still running, and the two buttons
 * that start another (`docs/superpowers/specs/2026-09-02-subagents-design.md` §2.3).
 *
 * Its own strip rather than rows inside {@link AgentBoard}, because the two answer different
 * questions from different sources. The board is derived from the transcript - what the *model*
 * decided to delegate through its `Task` tool, non-interactive and gone when the turn ends. This is
 * read from the roster - sessions a *person* started from here, each with a transcript of its own and
 * a composer to type into. Folding them together would make a `Task` row look clickable.
 *
 * Shown while the parent is alive, because it carries the start buttons; and for a dead parent only
 * while something it started is still running, so nothing that is executing goes unlisted. Never
 * shown inside a subagent's own pane - a subagent of a subagent is not offered.
 *
 * Status is the summary's: the strip does not attach to a child's transcript, so it says "running"
 * and does not pretend to know whether the child is mid-turn. Clicking a row opens the child beside
 * this chat; `onOpen` is injectable so the tests need no workbench.
 */
export function SubagentStrip({
  sessionId,
  onOpen = openSubagentEditor,
}: {
  sessionId: string;
  onOpen?: (sessionId: string) => void | Promise<void>;
}) {
  const t = useT();
  const controller = useController();
  const session = useSessionState((s) => s.sessions.get(sessionId));
  const children = useSessionState(useShallow((s) => subagentsOf(s.sessions.values(), sessionId)));
  const transcripts = useSessionState((s) => s.transcripts);
  const machine = useSessionState(useShallow((s) => (session ? s.machines.get(session.machineId) : undefined)));
  const spawning = useSessionState((s) => s.subagentSpawning.has(sessionId));

  if (session === undefined || isSubagent(session)) return null;
  const running = children.filter((child) => child.status === "running");
  const alive = session.state === "alive";
  if (!alive && running.length === 0) return null;

  return (
    <div
      data-testid="subagent-strip"
      aria-label={t("session.subagents.aria")}
      className="mx-2 mb-1 rounded-md border border-border text-xs"
    >
      <div className="flex items-center gap-1.5 px-2 py-1 text-muted-foreground">
        <Bot aria-hidden className="size-3.5 shrink-0" />
        <span className="truncate">
          {running.length === 0
            ? t("session.subagents.none")
            : t("session.subagents.running", { count: running.length })}
        </span>
        {alive ? (
          <span className="ml-auto flex shrink-0 items-center gap-1">
            {SUBAGENT_VENDORS.map((vendor) => {
              const availability = vendorAvailability(machine, vendor);
              const label = VENDOR_LABELS[vendor] ?? vendor;
              // The daemon's own sentence when it sent one; a plain "cannot run" otherwise.
              const title = availability.available
                ? t("session.subagents.start", { vendor: label })
                : availability.detail ?? t("session.subagents.unavailable", { vendor: label });
              return (
                <button
                  key={vendor}
                  type="button"
                  data-testid={`subagent-start-${vendor}`}
                  disabled={spawning || !availability.available}
                  title={title}
                  aria-label={title}
                  onClick={() => controller.spawnSubagent(sessionId, vendor)}
                  className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                >
                  <Plus aria-hidden className="size-3" />
                  {spawning ? t("session.subagents.starting") : label}
                </button>
              );
            })}
          </span>
        ) : null}
      </div>
      {running.length > 0 ? (
        <ul role="list" className="border-t border-border px-2 py-1">
          {running.map((child) => (
            <SubagentRow key={child.sessionId} child={child} title={sessionTitle(child, transcripts)} onOpen={onOpen} />
          ))}
        </ul>
      ) : null}
    </div>
  );
}

function SubagentRow({
  child,
  title,
  onOpen,
}: {
  child: SessionSummary;
  title: string;
  onOpen: (sessionId: string) => void | Promise<void>;
}) {
  const t = useT();
  return (
    <li>
      <button
        type="button"
        data-testid="subagent-row"
        data-session-id={child.sessionId}
        onClick={() => void onOpen(child.sessionId)}
        className="flex w-full items-center gap-2 py-0.5 text-left hover:text-foreground"
        title={t("session.subagents.open", { title })}
      >
        <span className="shrink-0 text-muted-foreground">{VENDOR_LABELS[child.vendor] ?? child.vendor}</span>
        <span className="truncate">{title}</span>
        <span className="ml-auto shrink-0 text-muted-foreground">{t("session.subagents.statusRunning")}</span>
      </button>
    </li>
  );
}
