import type { BoardObservation, ObservedVersion } from "@cadre/game-build-plugin/board";
import type { PluginMachineBridgeIdentity } from "../workbench/pluginBridge.js";
import type { SessionState } from "../store/store.js";
import { pluginDataSourceOf, pluginSessions, pluginSubagents, pluginSessionRounds, pluginSessionPlan } from "./pluginData.js";
type State = Pick<SessionState, "active" | "sessions" | "projects" | "worktrees" | "worktreeStatuses" | "worktreeFiles" | "machines" | "presence" | "turns" | "transcripts" | "history" | "historyReading">;
/** Existing read-only selectors and the controller's repository reader; no build state is inferred. */
export async function observeBuildProject(deps: { getState(): State; readVcsSummary(sessionId: string): Promise<unknown> }, identity: PluginMachineBridgeIdentity, project: string, selected?: string): Promise<BoardObservation> {
  const state = deps.getState();
  if (identity.contextId !== state.active.contextId) throw new Error("The project connection changed.");
  const source = pluginDataSourceOf(state), anchors = { ...identity, workspacePath: project, sessionId: undefined };
  const all = [...pluginSessions(source, anchors)].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  const session = selected ? all.find(each => each.sessionId === selected) : undefined;
  if (selected && !session) throw new Error("This chat is no longer available in the saved project.");
  const workers = session ? pluginSubagents(source, anchors, session.sessionId) : [], rounds = session ? pluginSessionRounds(source, anchors, session.sessionId) : [];
  let versions: ObservedVersion[] = [], versionsComplete = false, versionsError: string | undefined;
  if (session) {
    try {
      const answer = await deps.readVcsSummary(session.sessionId) as { repo?: { commits?: unknown[]; commitsTruncated?: boolean }; notRepo?: boolean; error?: string };
      if (answer.error) throw new Error(answer.error);
      if (answer.notRepo) versionsError = "The selected chat is not in a Git repository.";
      else if (!answer.repo || !Array.isArray(answer.repo.commits)) versionsError = "Repository history is unavailable.";
      else {
        const valid = answer.repo.commits.filter((raw): raw is ObservedVersion => !!raw && typeof raw === "object" && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(String((raw as ObservedVersion).sha)) && ["shortSha", "subject", "author"].every(key => typeof (raw as unknown as Record<string, unknown>)[key] === "string"));
        versions = valid.slice(0, 32).map(each => ({ sha: each.sha, shortSha: each.shortSha.slice(0, 16), subject: each.subject.slice(0, 1000), author: each.author.slice(0, 200), ...(typeof each.at === "string" && Number.isFinite(Date.parse(each.at)) ? { at: each.at } : {}) }));
        versionsComplete = answer.repo.commitsTruncated === false && answer.repo.commits.length <= 32 && valid.length === answer.repo.commits.length;
      }
    } catch (error) { versionsError = `Could not read repository history: ${error instanceof Error ? error.message.slice(0, 1000) : "request failed"}`; }
  }
  const shownSessions = all.slice(0, 32);
  if (session && !shownSessions.includes(session)) shownSessions[31] = session;
  return { observedAt: new Date().toISOString(), sessions: shownSessions.map(each => ({ sessionId: each.sessionId, name: each.name.slice(0, 200), vendor: each.vendor, ...(each.model ? { model: each.model } : {}), state: each.state, status: each.status, startedAt: each.startedAt, ...(each.modifiedAt ? { modifiedAt: each.modifiedAt } : {}) })),
    ...(session ? { selectedSessionId: session.sessionId } : {}), workers: workers.slice(0, 64).map(each => ({ sessionId: each.sessionId, name: each.name.slice(0, 200), state: each.state, status: each.status, ...(each.activity ? { activity: each.activity.slice(0, 1000) } : {}), ...(each.error ? { error: each.error.slice(0, 1000) } : {}), ...(each.durationMs === undefined ? {} : { durationMs: each.durationMs }) })),
    rounds: rounds.slice(-48).map(each => ({ key: each.key, prompt: each.prompt, toolCalls: each.toolCalls, startedAt: each.startedAt, ...(each.endedAt ? { endedAt: each.endedAt } : {}), closed: each.closed })), versions, versionsComplete, ...(versionsError ? { versionsError } : {}),
    omittedSessions: Math.max(0, all.length - 32), omittedWorkers: Math.max(0, workers.length - 64), omittedRounds: Math.max(0, rounds.length - 48), history: session ? pluginSessionPlan(source, anchors, session.sessionId)?.history ?? "unread" : "unread", judge: "unavailable", nativeEvidence: "unavailable", currentHead: null };
}
