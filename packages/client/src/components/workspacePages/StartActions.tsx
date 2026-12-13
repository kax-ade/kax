import { useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type { SessionEventMsg } from "@kax/protocol";
import { useT } from "../../i18n/index.js";
import { useController, useSessionState, useStoreApi } from "../../react/context.js";
import { useAddProjectTarget } from "../project/addProjectTarget.js";
import { openNewProject } from "./route.js";
import { importLocalFolders, type ImportLocalResult } from "../localFolders.js";
import { buildChatListModel, type DiscoveredFolder } from "../session-list.js";
import { useAutomatedFilter } from "../use-automated-filter.js";
import { Button } from "../ui/button.js";
import { cn } from "../../lib/utils.js";
import { useFolderVerdicts, type Verdict } from "../folderVetting.js";

/**
 * The two project actions a start page offers when nothing is open (#944): **Create project**, in
 * either kind of workspace, and **Import all local sessions**, in the local one.
 *
 * Both are the existing flows rather than new ones. Create opens the new-project panel with the target
 * the `+` beside the sidebar's Projects heading uses, so a start page cannot create a project that
 * button would not. Import is `addFolder` once per discovered folder (`importLocalFolders`).
 */

const NO_TRANSCRIPTS = new Map<string, SessionEventMsg[]>();

/**
 * Every folder a local session ran in that no project holds: what an import would add.
 *
 * The chat-list model's own `discovered`, so the count on the button is the list the import walks,
 * grouped by #933's rules (a worktree under its repository). Built without transcripts, because
 * titles are the only thing they feed and the folder list does not read them: the page re-derives
 * this when a session or project changes, not on every transcript line.
 */
export function useDiscoveredLocalFolders(): DiscoveredFolder[] {
  const machines = useSessionState(useShallow((s) => [...s.machines.values()]));
  const sessions = useSessionState(useShallow((s) => [...s.sessions.values()]));
  const projects = useSessionState(useShallow((s) => [...s.projects.values()]));
  const worktrees = useSessionState((s) => s.worktrees);
  const local = useSessionState((s) => s.contexts.get(s.active.contextId)?.kind === "local");
  // The list's own filter, so the import never counts — or imports a folder for — sessions the list
  // is hiding (#977). A folder that only agents ever ran in is not offered at all.
  const automated = useAutomatedFilter();
  const folders = useSessionState((s) => s.localImportableFolders);
  return useMemo(
    () => (local
      ? folders ?? buildChatListModel({ machines, sessions, projects, worktrees, transcripts: NO_TRANSCRIPTS, contextKind: "local", automated }).discovered
      : []),
    [local, folders, machines, sessions, projects, worktrees, automated],
  );
}

/** Create a project in whatever the active workspace is, through the panel the PROJECTS `+` opens. */
export function CreateProjectAction({ variant = "default", ariaLabel }: { variant?: "default" | "outline"; ariaLabel: string }) {
  const t = useT();
  const target = useAddProjectTarget();
  const label = t(target.kind === "local" ? "workspace.home.createProject" : "workspace.start.createProject");

  if (target.kind === "none") {
    return <p className="text-xs text-muted-foreground">{t("workspace.start.createNone")}</p>;
  }
  return (
    <div className="flex flex-col items-start gap-1">
      <Button
        variant={variant}
        size="sm"
        aria-label={ariaLabel}
        data-testid="start-create-project"
        disabled={target.kind === "pending"}
        onClick={() => { if (target.kind === "local" || target.kind === "org") openNewProject(target); }}
      >
        {label}
      </Button>
      {target.kind === "pending" ? (
        <p role="status" className="text-xs text-muted-foreground">{t("workspace.start.createPending")}</p>
      ) : null}
    </div>
  );
}

/** One import's state: what it would add, whether it is running, and what the last run did. */
export interface LocalImport {
  folders: DiscoveredFolder[];
  busy: boolean;
  result: ImportLocalResult | undefined;
  /** The machine's verdict on each folder (#1382): what the page leaves out, and what it leaves unticked. */
  verdict(folder: DiscoveredFolder): Verdict;
  run(selected?: readonly DiscoveredFolder[]): Promise<void>;
}

/**
 * The import, as state the **page** owns rather than the button.
 *
 * The local home page draws the button in its setup face and again in its hub, and a successful
 * import is exactly what moves the page from one to the other: the folder step is done once a
 * project exists. State held by the button would unmount with the face it was drawn in, taking the
 * "added" line and every failure with it at the moment they were worth reading.
 */
export function useLocalImport(): LocalImport {
  const t = useT();
  const controller = useController();
  const store = useStoreApi();
  const folders = useDiscoveredLocalFolders();
  const verdict = useFolderVerdicts(folders);
  const projects = useSessionState(useShallow((s) => [...s.projects.values()]));
  const org = useSessionState((s) => s.org);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ImportLocalResult | undefined>();
  const running = useRef(false);

  async function run(selected: readonly DiscoveredFolder[] = folders): Promise<void> {
    // A second press while the first is still walking the list would send every folder twice.
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setResult(undefined);
    // The workspace this import is for: a switch away from it, mid-import, ends it (`importLocalFolders`).
    const startedIn = store.getState().active.contextId;
    const stillLocal = (): boolean => {
      const s = store.getState();
      return s.active.contextId === startedIn && s.contexts.get(startedIn)?.kind === "local";
    };
    try {
      setResult(await importLocalFolders(selected, { projects, org }, controller, {
        stillLocal,
        stoppedMessage: t("workspace.home.importStopped"),
      }));
    } finally {
      running.current = false;
      setBusy(false);
    }
  }
  return { folders, busy, result, verdict, run };
}

/**
 * The import's announcement: "Importing…" while the disabled button cannot say it, then the result.
 *
 * Always mounted, and mounted **where it survives the import**: a live region that arrives already
 * holding its words is usually not read. The quick setup and the Import projects page each render this
 * once, beside the import, rather than inside a section the import's own result may redraw.
 */
export function ImportStatus({ importer, className }: { importer: LocalImport; className?: string }) {
  const t = useT();
  const { busy, result } = importer;
  const done = result !== undefined && result.added.length > 0 ? t("workspace.home.importDone", { count: result.added.length }) : "";
  return <p role="status" className={cn("sr-only", className)}>{busy ? t("workspace.home.importing") : done}</p>;
}
