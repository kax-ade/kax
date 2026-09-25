import type { ReactElement } from "react";
import { Loader2 } from "lucide-react";
import { useT } from "../i18n/index.js";

/**
 * The window while the engine is coming up (design 2026-09-06 §5.1).
 *
 * # Why it is not a variant of `DaemonUnavailable`
 *
 * That component owns copy and layout for a **failure**, and it is emphatic about it: two headings,
 * a reason, a retry, and a `cadre up` for the build that has no other route. A start in flight is
 * not a failure, and reaching it by adding a third variant would have put "starting" inside a panel
 * whose whole vocabulary is about something having gone wrong -- and would have made every one of
 * that component's branches answer one more question.
 *
 * So this is its own, deliberately small, and it takes no action: there is nothing to press while a
 * process is being spawned, and a Retry offered here would race the start it was retrying.
 *
 * # What the copy is for
 *
 * The heading is what changed for the reader. Before the automatic start they met **"No daemon
 * reachable"** and a shell command; now the app has already done the thing that panel invited, so
 * the honest first sentence is that it is happening. The paragraph under it is the explanation the
 * old panel never gave -- what the engine *is* and why it outlives the window -- which is the half
 * of this the user asked to be improved rather than merely automated.
 *
 * The URL is shown for the reason `DaemonUnavailable` shows it: a mistyped `daemonUrl` has to be
 * able to explain itself, and it explains itself equally well in this state.
 */
export function EngineStarting({ url }: { url: string }): ReactElement {
  const t = useT();
  return (
    <section
      aria-label={t("connection.engineStarting.sectionAria")}
      className="mx-auto flex h-full max-w-xl flex-col overflow-y-auto px-6 py-10 [&>*:first-child]:mt-auto [&>*:last-child]:mb-auto"
    >
      <div className="surface-pop rounded-md bg-card p-6 shadow-lg">
        <h1 className="flex items-center gap-2 font-display text-xl font-semibold tracking-tight">
          <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" aria-hidden />
          {t("connection.engineStarting.title")}
        </h1>
        <p role="status" className="mt-2 text-sm text-muted-foreground">{t("connection.engineStarting.body")}</p>
        <p className="mt-2 select-all rounded-md bg-background px-3 py-2 font-mono text-sm [overflow-wrap:anywhere]">{url}</p>
      </div>
    </section>
  );
}
