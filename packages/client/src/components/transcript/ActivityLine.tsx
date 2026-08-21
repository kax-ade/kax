import { useEffect, useMemo, useState } from "react";
import { Loader2 } from "lucide-react";
import type { SessionEventMsg } from "@cadre/protocol";
import type { TFunction } from "i18next";
import { useT, type MessageKey } from "../../i18n/index.js";
import { useController } from "../../react/context.js";
import { sessionActivity, type ActivityVerb, type SessionActivity } from "./activity.js";

/**
 * The one line pinned above the composer that says what the agent is doing.
 *
 * Between "you pressed send" and "the answer appeared" a CADRE pane looked *identical* to an idle
 * one — the transcript is append-only, so nothing moved until a whole block landed, and there was
 * no way at all to stop a turn that had gone wrong. This is the strip Claude Code and Codex both
 * put there: verb, target, elapsed, and a way out.
 *
 * Three decisions worth stating, because each had a tempting alternative:
 *
 * - **A CSS spinner, not braille frames.** The chosen mock spun `⠋⠙⠹…`, which needs an 80 ms timer
 *   and a re-render per frame for the whole time an agent is working. `Loader2` + `animate-spin` is
 *   the precedent already in `AddThisMachine` and `DaemonControls`, costs nothing, and gets
 *   `motion-reduce:animate-none` for free. Flagging the substitution rather than making it quietly.
 * - **The seconds are outside the live region.** They tick once a second, and a live region that
 *   contains them makes a screen reader announce a number every second — which is not a status
 *   update, it is a denial of service on the reader. The region carries the verb and the target.
 * - **A visible `Stop` button, not just the Esc binding.** A keyboard-only interrupt is an
 *   affordance no pointer user can discover and no screen reader announces. Esc is the accelerator;
 *   the button is the control.
 *
 * Renders `null` when the session is idle, so a pane with nothing happening is byte-identical to
 * what it was before this existed.
 */
export function ActivityLine({
  sessionId,
  events,
  canStop,
}: {
  sessionId: string;
  events: readonly SessionEventMsg[];
  /** False for an observer, and for a session the daemon would refuse to interrupt anyway. */
  canStop: boolean;
}) {
  const t = useT();
  const controller = useController();
  // Memoized on the array identity `insertBySeq` already guarantees: an ingest that changed nothing
  // hands back the same array, so this recomputes only when the transcript actually moved.
  const activity = useMemo(() => sessionActivity(events), [events]);
  const elapsed = useElapsed(activity.kind === "idle" ? undefined : activity.since);

  if (activity.kind === "idle") return null;
  const phrase = activity.kind === "requires_action" ? t("session.agent.waiting") : describe(t, activity);

  return (
    <div
      data-testid="agent-activity"
      className="mx-2 mb-1 flex items-center gap-2 rounded-md bg-accent px-3 py-1.5 text-xs text-muted-foreground"
    >
      {activity.kind === "running" ? (
        <Loader2 aria-hidden className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" />
      ) : null}
      {/*
        The live region is this span and nothing else. `aria-live="polite"` rather than `assertive`:
        a verb changing from Reading to Editing is worth knowing and never worth cutting off the
        sentence a reader is in the middle of.
      */}
      <span role="status" aria-live="polite" aria-label={t("session.agent.activityAria")} className="truncate">
        {phrase}
      </span>
      <span aria-hidden className="ml-auto shrink-0 tabular-nums">
        {elapsed}
      </span>
      {canStop ? (
        <>
          <button
            type="button"
            aria-label={t("session.agent.stopAria")}
            className="h-control shrink-0 rounded bg-muted px-2 font-medium text-foreground hover:opacity-90"
            onClick={() => controller.interrupt(sessionId)}
          >
            {t("session.agent.stop")}
          </button>
          {/* The keyboard route, said once. `aria-hidden` because the button beside it is the
              accessible control and announcing both would name one action twice. */}
          <span aria-hidden className="hidden shrink-0 opacity-70 sm:inline">
            {t("session.agent.stopHint")}
          </span>
        </>
      ) : null}
    </div>
  );
}

/** The i18n key for each verb, in its with-target and bare forms. See the catalog for why both. */
// `as const satisfies` rather than a plain annotation: the values have to stay literal for `t` to
// accept them, and `satisfies` still catches a key that names nothing. See `i18n/index.ts`.
const VERB_KEYS = {
  reading: { with: "session.agent.reading", bare: "session.agent.readingBare" },
  editing: { with: "session.agent.editing", bare: "session.agent.editingBare" },
  writing: { with: "session.agent.writing", bare: "session.agent.writingBare" },
  running: { with: "session.agent.running", bare: "session.agent.runningBare" },
  searching: { with: "session.agent.searching", bare: "session.agent.searchingBare" },
  fetching: { with: "session.agent.fetching", bare: "session.agent.fetchingBare" },
  delegating: { with: "session.agent.delegating", bare: "session.agent.delegatingBare" },
  planning: { with: "session.agent.planning", bare: "session.agent.planning" },
  thinking: { with: "session.agent.thinking", bare: "session.agent.thinking" },
  working: { with: "session.agent.working", bare: "session.agent.working" },
} as const satisfies Record<ActivityVerb, { with: MessageKey; bare: MessageKey }>;

function describe(t: TFunction, activity: SessionActivity): string {
  if (activity.kind !== "running") return "";
  const keys = VERB_KEYS[activity.verb];
  return activity.target === undefined ? t(keys.bare) : t(keys.with, { target: activity.target });
}

/**
 * How long the turn has been going, re-read once a second.
 *
 * One interval, mounted only while there is something to count, and cleared the moment there is
 * not — the failure this guards against is a pane left counting a session nobody is looking at.
 * `mm:ss` past a minute, because "312s" is a number a reader has to divide.
 */
function useElapsed(since: string | undefined): string {
  const start = since === undefined ? undefined : Date.parse(since);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (start === undefined || Number.isNaN(start)) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [start]);
  if (start === undefined || Number.isNaN(start)) return "";
  // Clamped at zero: a daemon whose clock is a second ahead of the viewer's would otherwise count
  // backwards from "-1s", which reads as a bug in the strip rather than as clock skew.
  const seconds = Math.max(0, Math.floor((now - start) / 1000));
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
