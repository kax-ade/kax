import type { TFunction } from "i18next";

import type { MessageKey } from "../../i18n/index.js";
import { runGroups, type RunSummary } from "./tool-kind.js";

/**
 * A run's group header, in words (#1094): "Ran 3 commands", "Edited 2 files", "Created 1 agent" for a
 * uniform run; "Ran 3 commands, edited 2 files" for a mixed one, largest first; and ", and 1 more" once it mixes more
 * kinds than fit on the line.
 *
 * # The rule, stated because it is the thing a reviewer will ask about
 *
 * - **Uniform** — one verb — is that verb's own phrase, the same verb each row under it shows. So a run of commands still reads "Ran 3
 *   commands", as it did before #1094; only a uniform run of *something else* reads differently
 *   ("Edited 2 files" where it used to say "Used 2 tools").
 * - **Mixed** names the two largest groups, largest first, joined by the locale's separator; any
 *   further groups are counted in a tail rather than dropped. Two, because the header is a single line
 *   whose job is to say what the burst *was*, and a list of five is a table.
 * - **Order** is by count, ties broken by a fixed verb order (`VERB_ORDER`) — never by the order the
 *   calls arrived in. That is what keeps the header from flickering while a turn streams: its words are
 *   a function of the counts, so they can only change when a count does.
 *
 * Every word comes from the catalog, the joiners included. English lower-cases every clause after the
 * first ("Ran 3 commands, edited 2 files"); zh-CN has no case, so its clause block repeats its phrase
 * block and its separator is 、 rather than a comma.
 *
 * Pure in `t`, so a test can hand it either locale without mounting anything.
 */
export function formatRunSummary(t: TFunction, summary: RunSummary): string {
  const { groups, more } = runGroups(summary);
  // A run is never empty in practice — `planAgentRun` only makes one around a tool call — but a header
  // that rendered "" would be an invisible button, so this says what the count says.
  if (groups.length === 0) {
    return t(summary.inFlight ? "session.tool.usingTools" : "session.tool.usedTools", { count: summary.count });
  }
  const lead = summary.inFlight ? "summaryRunning" : "summary";
  const clause = summary.inFlight ? "summaryRunningClause" : "summaryClause";
  const phrases = groups.map(({ verb, count }, index) =>
    t(`session.tool.${index === 0 ? lead : clause}.${verb}` as MessageKey, { count }),
  );
  const joined = phrases.join(t("session.tool.summarySeparator"));
  return more === 0 ? joined : `${joined}${t("session.tool.summaryMore", { count: more })}`;
}
