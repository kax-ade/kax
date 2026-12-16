/**
 * Unified Session + Reference Workspace layout invariants & per-session memory.
 *
 * Kax on Native Shell uses one unified workspace layout:
 * - I1: The Session Column holds at most one active session (or inline New Chat draft)
 *       with a hoisted 40px title bar and no session tab bar.
 * - I2: The Reference Column exists iff at least one non-session reference tab is open
 *       (file in `nsh/base` Editor, git diff in `DiffView`, live shell in `Terminal`,
 *       subagent transcript inspector, or the transient preview placeholder).
 * - I3: When no Reference tab is open, the Session Column takes 100% width; closing
 *       the last Reference tab collapses back to full width.
 * - I4: Reference tabs are remembered per session (order + active tab, capped at 12,
 *       oldest dropped with a notice). Transient placeholders are never remembered.
 * - Responsive stacking: below `STACK_BELOW_PX` (1200px) workspace width,
 *       Reference stacks ABOVE Session; at >= 1200px, Session sits left and Reference right.
 */

export const REFERENCE_CAP = 12;
export const STACK_BELOW_PX = 1200;
export const PLACEHOLDER_TAB_ID = "workspace:placeholder";

export function shouldStackReference(workspaceWidth: number): boolean {
  return workspaceWidth > 0 && workspaceWidth < STACK_BELOW_PX;
}

export interface PlaceholderReferenceTab {
  kind: "placeholder";
  id: typeof PLACEHOLDER_TAB_ID;
  title: string;
}

/** A snapshot of the bytes the viewer already read. Never serialized. */
export interface ImageReferenceTab {
  kind: "image";
  id: string;
  title: string;
  owner: string;
  origin: "local" | "relay";
  path?: string;
  url: string;
}

export interface FileReferenceTab {
  kind: "file";
  id: string;
  title: string;
  path: string;
  machineId: string;
  origin: "local" | "relay";
  language: string;
  savedContent: string;
  content: string;
  bytes: number;
  isBinary: boolean;
  targetLine?: number | null;
  readId?: number;
  scope?: string;
  markdownMode?: "source"|"preview";
  loading?: boolean;
  error?: string | null;
}

export interface DiffReferenceTab {
  commit?:string;
  partial?:boolean;
  binary?:boolean;
  owner?:string;
  readId?:number;
  kind: "diff";
  id: string;
  title: string;
  cwd: string;
  path: string | null;
  origin?: "local" | "relay";
  sessionId?: string | null;
  language: string;
  patch: string;
  layout: "split" | "unified";
  loading?: boolean;
  error?: string | null;
}

export interface ReviewReferenceTab {
  kind: "review";
  id: string;
  title: string;
  transcriptKey: string;
  scope: {kind:"diff";target:string} | {kind:"last"} | {kind: "tool"; callId: string} | {kind: "turn"; key: string} | {kind: "session"}
    | {kind: "command"; details: import("../../packages/client/src/diff/reviewTarget").CommandDetails & {batchFailed: boolean}};
  focus?: string;
}

export interface TerminalReferenceTab {
  kind: "terminal";
  id: string;
  title: string;
  terminalId: string;
  origin: "local" | "relay";
  cwd: string;
  shell: string;
  closed?: boolean;
  exitCode?: number | null;
}

export interface SubagentReferenceTab {
  kind: "subagent";
  owner?: string;
  id: string;
  title: string;
  sessionId: string;
  vendor: string;
  status?: string;
}

export type ReferenceTab =
  | {kind:"studio";id:string;title:string;machineId:string;origin:"local"|"relay";root:string;projectKey:string;version:string}
  | {kind:"sync";id:string;title:string;machineId:string;origin:"local";root:string;projectKey:string;version:string}
  | {kind:"assets";id:string;title:string;machineId:string;origin:"local";root:string;projectKey:string;version:string}
  | ({kind:"files";id:string;title:string;scope:string;machineId:string;origin:"local"|"relay";root:string;windows:boolean}
    & ({sessionId:string;projectKey?:never}|{projectKey:string;sessionId?:never}))
  | {kind:"task";id:string;title:string;taskId:string;sessionId:string;machineId:string;origin:"local"|"relay"}
  | {kind:"mcp";id:"mcp";title:string}
  | PlaceholderReferenceTab
  | FileReferenceTab
  | ImageReferenceTab
  | DiffReferenceTab
  | ReviewReferenceTab
  | TerminalReferenceTab
  | SubagentReferenceTab;

export interface ReferenceColumnState {
  tabs: ReferenceTab[];
  activeTabId: string | null;
}

export interface SessionReferenceMemory {
  tabs: ReferenceTab[];
  activeTabId: string | null;
}

export function createPlaceholderTab(): PlaceholderReferenceTab {
  return {
    kind: "placeholder",
    id: PLACEHOLDER_TAB_ID,
    title: "Preview",
  };
}

export function fileTabId(path: string): string {
  return `file:${path}`;
}

export function isMarkdown(tab: ReferenceTab|null): tab is FileReferenceTab {
  return tab?.kind==="file" && !tab.isBinary && !tab.loading && !tab.error && /\.md$/i.test(tab.path);
}

export function diffTabId(cwd: string, path: string | null): string {
  return `diff:${cwd}::${path ?? "*"}`;
}

export function terminalTabId(terminalId: string): string {
  return `term:${terminalId}`;
}

export function subagentTabId(sessionId: string): string {
  return `subagent:${sessionId}`;
}

export function basenameOf(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const parts = normalized.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

export function isTabDirty(tab: ReferenceTab): boolean {
  return tab.kind === "file" && !tab.isBinary && tab.content !== tab.savedContent;
}

/** I2: Open a reference tab, automatically replacing any transient placeholder. */
export function openReferenceTab(
  state: ReferenceColumnState,
  nextTab: ReferenceTab,
): ReferenceColumnState {
  if (nextTab.kind === "placeholder") {
    const hasReal = state.tabs.some((t) => t.kind !== "placeholder");
    if (hasReal) return state;
    if (state.tabs.some((t) => t.id === PLACEHOLDER_TAB_ID)) {
      return { tabs: state.tabs, activeTabId: PLACEHOLDER_TAB_ID };
    }
    return { tabs: [nextTab], activeTabId: nextTab.id };
  }

  const withoutPlaceholder = state.tabs.filter((t) => t.kind !== "placeholder");
  const idx = withoutPlaceholder.findIndex((t) => t.id === nextTab.id);
  if (idx >= 0) {
    const updated = [...withoutPlaceholder];
    updated[idx] = nextTab;
    return { tabs: updated, activeTabId: nextTab.id };
  }
  return {
    tabs: [...withoutPlaceholder, nextTab],
    activeTabId: nextTab.id,
  };
}

/** I3: Close a reference tab; closing the last one collapses the Reference Column. */
export function closeReferenceTab(
  state: ReferenceColumnState,
  tabId: string,
): ReferenceColumnState {
  const idx = state.tabs.findIndex((t) => t.id === tabId);
  if (idx < 0) return state;
  const remaining = state.tabs.filter((t) => t.id !== tabId);
  if (remaining.length === 0) {
    return { tabs: [], activeTabId: null };
  }
  if (state.activeTabId !== tabId) {
    return { tabs: remaining, activeTabId: state.activeTabId };
  }
  const nextIndex = Math.min(idx, remaining.length - 1);
  return { tabs: remaining, activeTabId: remaining[nextIndex].id };
}

/** Cap remembered references per session, dropping oldest tabs first. */
export function capSessionReferences(
  tabs: readonly ReferenceTab[],
  cap: number = REFERENCE_CAP,
): { kept: ReferenceTab[]; dropped: ReferenceTab[] } {
  const rememberable = tabs.filter((t) => t.kind !== "placeholder");
  if (rememberable.length <= cap) {
    return { kept: [...rememberable], dropped: [] };
  }
  const cut = rememberable.length - cap;
  return {
    kept: rememberable.slice(cut),
    dropped: rememberable.slice(0, cut),
  };
}

/**
 * I4: Switch from `outgoingSessionId` to `incomingSessionId`, saving outgoing
 * non-placeholder tabs (capped at 12) and restoring incoming tabs.
 */
export function switchSessionWorkspace(
  memory: Record<string, SessionReferenceMemory>,
  current: ReferenceColumnState,
  outgoingSessionId: string | null,
  incomingSessionId: string | null,
  cap: number = REFERENCE_CAP,
): {
  nextMemory: Record<string, SessionReferenceMemory>;
  nextState: ReferenceColumnState;
  dropped: ReferenceTab[];
} {
  let nextMemory = memory;
  let dropped: ReferenceTab[] = [];

  if (outgoingSessionId) {
    const capped = capSessionReferences(current.tabs, cap);
    dropped = capped.dropped;
    const activeStillKept =
      current.activeTabId && capped.kept.some((t) => t.id === current.activeTabId)
        ? current.activeTabId
        : capped.kept[capped.kept.length - 1]?.id ?? null;

    nextMemory = {
      ...memory,
      [outgoingSessionId]: {
        tabs: capped.kept,
        activeTabId: activeStillKept,
      },
    };
  }

  const remembered = incomingSessionId ? nextMemory[incomingSessionId] : undefined;
  if (remembered && remembered.tabs.length > 0) {
    // Transfer ownership to the live column. Keeping a second reference here
    // would retain even closed tabs (and their image bytes) until we switch again.
    nextMemory = { ...nextMemory };
    delete nextMemory[incomingSessionId!];
    return {
      nextMemory,
      nextState: {
        tabs: remembered.tabs,
        activeTabId: remembered.activeTabId ?? remembered.tabs[0].id,
      },
      dropped,
    };
  }

  const hadPlaceholder = current.tabs.some((t) => t.kind === "placeholder");
  if (hadPlaceholder) {
    return {
      nextMemory,
      nextState: {
        tabs: [createPlaceholderTab()],
        activeTabId: PLACEHOLDER_TAB_ID,
      },
      dropped,
    };
  }

  return {
    nextMemory,
    nextState: { tabs: [], activeTabId: null },
    dropped,
  };
}
