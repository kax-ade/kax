import type { useT } from "../../i18n/index.js";
import type { ShellRow } from "./board.js";

/**
 * The status word a background shell ends in, shared by the Summary card and the shell's own pane
 * so the two agree. Moved here from the agent board it was born on when the card replaced it.
 */
export function shellStatusLabel(t: ReturnType<typeof useT>, row: ShellRow): string {
  if (row.status === "running") return t("session.shells.statusRunning");
  const word = row.status === "failed" ? t("session.shells.statusFailed") : t("session.shells.statusDone");
  return row.exitCode === undefined ? word : `${word} · ${t("session.shells.exitCode", { code: row.exitCode })}`;
}
