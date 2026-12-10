import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { Check, Folder, Loader2, Plus, X } from "lucide-react";
import { useController, useSessionState, useStoreApi } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { addFolder, type LocalProjectTarget } from "../addFolder.js";
import { claimProjectName, localProjectOf, type FolderClaim } from "../folderClaims.js";
import { LOCAL_MACHINE_SEED_ID, folderName, normalizePath } from "../machine-overview.js";
import { isHere as isHereRule } from "./projectSource.js";
import { MoveFolderConfirm } from "../MoveFolderConfirm.js";
import { COMPOSER_CARD } from "../composer-chrome.js";
import { Button } from "../ui/button.js";
import { Input } from "../ui/input.js";
import { Label } from "../ui/label.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.js";
import { FOCUS_RING } from "../ui/focus.js";
import { HIT_TARGET_24 } from "../ui/hit-target.js";
import { SECTION_LABEL } from "../ui/typography.js";
import { useChatListModel } from "../use-chat-list.js";
import { closeWorkspacePageIf, getWorkspaceRoute, type NewProjectRoute } from "../workspacePages/route.js";
import { ORG_PROJECT_PREFIX } from "../session-list.js";
import { FolderAdder } from "./FolderAdder.js";
import { canWrite } from "./addProjectTarget.js";
import type { OrgProjectNode } from "@cadre/protocol";
import { FilePathTooltip, Tooltip } from "../ui/tooltip.js";

/** One folder the panel will add, and what became of it. */
interface PlannedFolder {
  /** Stable across renders, for the key and for marking a row done mid-submit. */
  id: number;
  machineId: string;
  machineName: string;
  path: string;
  /** `done` once the add landed; `failed` with the reason when it was refused. */
  state: "pending" | "done" | "failed";
  message?: string;
}

/** How many detected folders the panel suggests. The machine page lists the rest. */
const SUGGESTION_LIMIT = 6;

/**
 * **New project, as a panel in the editor area** -- the surface a new chat gets, not a dialog over it.
 *
 * It replaces `AddProjectDialog`, and keeps both of that dialog's flows behind one form:
 *
 * - **local** -- a project *is* a folder on a machine, registered with that machine's daemon through
 *   `addFolder` (design 2026-08-21 D13). The panel takes **several** now: the first folder becomes the
 *   project and every later one is filed under it (`ProjectInfo.parentProjectId`, #914), which is the
 *   multi-folder project the local workspace already had and could only build one "Add folder…" at a
 *   time. They are all on one machine, because the daemon's filing is per machine.
 * - **org** -- a project in a relay workspace is a record with a name (`createOrgProject`), and its
 *   folders are checkouts that may be on different machines. The panel can attach any number of them
 *   on the way, each on the machine it was added from; with none it is the name-only create it was.
 *
 * ## Folders are staged, then added
 *
 * Every folder goes into a list first -- typed (Enter or Add), browsed (the picker's Select), or picked
 * from the folders sessions have already run in -- and nothing is sent until `Create`. A path still in
 * the field when `Create` is pressed counts as one more folder, so the single-folder flow is one field
 * and one button, as it was.
 *
 * The adds run in order and **stop at the first failure**, which stays on screen beside its row; the
 * rows already added are marked done and are not re-sent by the retry, and a local project that was
 * already registered on the way is what the retry files the rest under. That matters because the
 * alternative -- a retry that starts from the top -- would turn the second folder into a project of
 * its own.
 *
 * Every add goes through {@link addFolder}, so the one-folder-one-project rule (D1) applies here as it
 * does everywhere else, including the confirm before a folder is moved out of a project that keeps
 * others.
 */
export function NewProjectPage({ route }: { route: NewProjectRoute }) {
  const t = useT();
  const controller = useController();
  const store = useStoreApi();
  const { target } = route;
  const org = target.kind === "org";
  const machines = useSessionState(useShallow((s) => [...s.machines.values()]));
  const { discovered } = useChatListModel();

  const [name, setName] = useState("");
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [notices, setNotices] = useState<string[]>([]);
  const nextId = useRef(1);

  /*
    The machine the next folder is added from. Chosen once, at open, and never re-derived from the
    roster: a refresh that dropped the machine somebody picked must not silently re-address the next
    add at an unrelated one (the old dialog's rule). The name rides along so it can still be *named*
    after it has gone.
  */
  const [selected, setSelected] = useState(() => {
    // A local project's folders share one machine, so folders handed in with the route decide it.
    const seeded = route.fromDraft?.machineId
      ?? (target.kind === "local" ? route.folders?.find((folder) => folder.machineId !== undefined)?.machineId : undefined);
    const first = machines.find((machine) => machine.machineId === seeded)
      ?? (route.fromDraft === undefined ? machines[0] : undefined);
    return first ? { id: first.machineId, name: first.name } : undefined;
  });
  const [folders, setFolders] = useState<PlannedFolder[]>(() => (route.folders ?? []).flatMap((folder) => {
    const machineId = folder.machineId ?? selected?.id;
    if (machineId === undefined) return [];
    // Not a folder of this project: a local project is on one machine.
    if (target.kind === "local" && machineId !== selected?.id) return [];
    const machineName = machines.find((machine) => machine.machineId === machineId)?.name ?? machineId;
    return [{ id: nextId.current++, machineId, machineName, path: folder.path, state: "pending" as const }];
  }));
  const reachable = (machineId: string) => machines.some((machine) => machine.machineId === machineId);
  const gone = selected !== undefined && !reachable(selected.id);
  /*
    A local project's folders are all on one machine -- the daemon files a folder under a project in
    its own registry -- so once one is staged the machine is fixed. An org project's checkouts are
    free to span machines, which is the reason to have one.
  */
  const pending = folders.filter((folder) => folder.state !== "done");
  const machineLocked = !org && folders.length > 0;

  /*
    What the panel created so far, so a retry after a failure continues the project rather than
    starting another. A ref as well as nothing on screen: it is read inside the submit loop, which a
    state update would not reach until the next render.
  */
  const created = useRef<{ local?: LocalProjectTarget; org?: OrgProjectNode }>({});
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  /*
    The unanswered move decision, declined on unmount: `addFolder` awaits it before it sends anything,
    so a promise nobody answers would park the submit for ever. Assigned where the promise is created,
    not in an effect, so an unmount between the two cannot leave it unanswerable.
  */
  const [move, setMove] = useState<{ path: string; holder: string } | undefined>();
  const pendingMove = useRef<((moved: boolean) => void) | undefined>(undefined);
  useEffect(() => () => pendingMove.current?.(false), []);
  const confirmMove = useCallback(
    (forPath: string) => (claim: FolderClaim) =>
      new Promise<boolean>((resolve) => {
        pendingMove.current = resolve;
        setMove({ path: forPath, holder: claimProjectName(claim) ?? "" });
      }),
    [],
  );
  const settleMove = (moved: boolean) => {
    const decide = pendingMove.current;
    pendingMove.current = undefined;
    setMove(undefined);
    decide?.(moved);
  };

  const staged = (machineId: string, candidate: string) =>
    folders.some((folder) => folder.machineId === machineId && normalizePath(folder.path) === normalizePath(candidate));

  const stage = (candidate: string): boolean => {
    if (!selected || gone) return false;
    const trimmed = candidate.trim();
    if (!trimmed) return false;
    if (staged(selected.id, trimmed)) {
      setError(t("project.panel.alreadyListed", { path: trimmed }));
      return false;
    }
    setError(undefined);
    setFolders((held) => [
      ...held,
      { id: nextId.current++, machineId: selected.id, machineName: selected.name, path: trimmed, state: "pending" },
    ]);
    return true;
  };
  const unstage = (id: number) => setFolders((held) => held.filter((folder) => folder.id !== id));

  /** Folders sessions have run in on the selected machine that no project holds, newest first. */
  const suggestions = useMemo(() => {
    if (!selected) return [];
    // The seed spelling is accepted here regardless of `target.kind`, which is what this site did
    // before `isHere` existed and is kept for this refactor's sake -- every other site makes the
    // seed arm local-only. Not made uniform here: that would be a behaviour change, and this change
    // is not the one to make it in.
    const here = (id: string) => id === selected.id || id === LOCAL_MACHINE_SEED_ID;
    return discovered
      .filter((folder) => here(folder.machineId))
      .sort((a, b) => (a.lastActiveAt < b.lastActiveAt ? 1 : a.lastActiveAt > b.lastActiveAt ? -1 : 0))
      .slice(0, SUGGESTION_LIMIT);
  }, [discovered, selected]);

  const typed = path.trim();
  const plannedCount = pending.length + (typed && !(selected && staged(selected.id, typed)) ? 1 : 0);
  const blocked = busy
    || (org ? !name.trim() && created.current.org === undefined : plannedCount === 0)
    || (typed !== "" && (!selected || gone));

  /** Synchronous, unlike `busy`: a double click lands both presses before the render that disables. */
  const submitting = useRef(false);

  async function submit(): Promise<void> {
    if (blocked || submitting.current) return;
    submitting.current = true;
    // The half-typed path is a folder too: the single-folder flow is "type it, press Create".
    let queue = folders;
    if (typed && selected && !gone && !staged(selected.id, typed)) {
      const row: PlannedFolder = {
        id: nextId.current++, machineId: selected.id, machineName: selected.name, path: typed, state: "pending",
      };
      queue = [...folders, row];
      setFolders(queue);
      setPath("");
    }
    setBusy(true);
    setError(undefined);
    setNotices([]);
    const mark = (id: number, patch: Partial<PlannedFolder>) =>
      setFolders((held) => held.map((folder) => (folder.id === id ? { ...folder, ...patch } : folder)));
    const said: string[] = [];
    try {
      if (org && created.current.org === undefined) {
        created.current.org = await controller.createOrgProject(target.workspace.workspaceId, name.trim());
        if (!alive.current) return;
      }
      for (const folder of queue) {
        if (folder.state === "done") continue;
        // The roster as it is *now*: a machine can leave while an earlier add is in flight, and the
        // render's copy would still call it reachable.
        if (!store.getState().machines.has(folder.machineId)) {
          mark(folder.id, { state: "failed", message: t("project.panel.machineGone", { machine: folder.machineName }) });
          return;
        }
        /*
          And the workspace, likewise as it is now. A role taken away while an earlier folder was in
          flight would have the next add register the folder on its machine and only then be refused
          the checkout -- the two records disagreeing, which is what the gate on the edit panel
          prevents too.
        */
        // Only on a tree that is here to say so: one being refetched (or that failed to) is no verdict,
        // and the relay still has the last word on the checkout.
        const tree = target.kind === "org" ? store.getState().org : undefined;
        if (target.kind === "org" && tree !== undefined) {
          const role = tree.workspaces.find((w) => w.workspaceId === target.workspace.workspaceId)?.role;
          if (!canWrite(role)) {
            mark(folder.id, { state: "failed", message: t("project.panel.noLongerWritable", { workspace: target.workspace.name }) });
            return;
          }
        }
        // Read fresh for every folder: the one before it may have registered the project this one is
        // filed under, and the render that would carry that has not happened yet.
        const state = store.getState();
        const sources = { projects: [...state.projects.values()], org: state.org, workspaceId: state.active.workspaceId };
        let outcome;
        try {
          outcome = await addFolder(
            {
              machineId: folder.machineId,
              path: folder.path,
              ...(created.current.org !== undefined ? { orgProject: created.current.org } : {}),
              ...(created.current.local !== undefined ? { localProject: created.current.local } : {}),
            },
            sources,
            controller,
            confirmMove(folder.path),
          );
        } catch (err) {
          if (!alive.current) return;
          mark(folder.id, { state: "failed", message: err instanceof Error ? err.message : String(err) });
          return;
        }
        if (!alive.current) return;
        // Declined the move: the folder is where it was, the row stays, and nothing after it is sent.
        if (outcome.kind === "cancelled") return;
        if (!org && created.current.local === undefined) {
          /*
            The project the rest are filed under. A fresh registration is its own project; a folder
            this machine already held may be *filed* under another project, and then that project --
            its root -- is the one the first folder is in, so the rest join it there rather than being
            filed under a folder that is itself filed.
          */
          // Daemon ids are per machine: the record is looked up on the folder's own machine.
          // `"local"` is this machine's old spelling, and only means anything in the local workspace.
          const sameMachine = (machineId: string) => isHereRule(target.kind, folder.machineId, machineId);
          const known = [...store.getState().projects.values()].filter((p) => sameMachine(p.machineId));
          const held = known.find((p) => p.projectId === outcome.projectId);
          const root = held === undefined ? undefined : localProjectOf(held, known);
          created.current.local = root !== undefined
            ? { projectId: root.projectId, path: root.path }
            : { projectId: outcome.projectId, path: outcome.kind === "added" ? outcome.path : folder.path };
        }
        /*
          Registered, but not the folder that was named -- the daemon resolved it to its repository
          root. Said rather than swallowed, for the reason the dialog gave: when that root was already
          registered the add did nothing at all, and closing on it would report a success that was not.
        */
        if (outcome.kind === "added" && normalizePath(outcome.path) !== normalizePath(folder.path)) {
          // Looked up in what was registered *before* this add: a root that was already somebody's
          // project is named as theirs, and a fresh one is named after its own folder.
          const held = sources.projects.find((p) => p.projectId === outcome.projectId
            && isHereRule(target.kind, folder.machineId, p.machineId));
          said.push(
            held
              ? t("machine.folders.belongsToRegistered", { path: folder.path, name: held.name, root: held.path })
              : t("machine.folders.registeredRoot", { path: folder.path, name: folderName(outcome.path), root: outcome.path }),
          );
        }
        mark(folder.id, { state: "done", message: undefined });
      }
      // Stays open to say so; `finally` puts the sentences on screen.
      if (said.length > 0) return;
      const projectKey = created.current.org === undefined
        ? created.current.local?.projectId : ORG_PROJECT_PREFIX + created.current.org.projectId;
      if (getWorkspaceRoute()?.nonce !== route.nonce) return;
      closeWorkspacePageIf(route.nonce);
      if (projectKey !== undefined) route.fromDraft?.onCreated(projectKey);
    } catch (err) {
      // The org create itself was refused: nothing was added, and the form keeps what was typed.
      if (!alive.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      submitting.current = false;
      if (alive.current) {
        setBusy(false);
        if (said.length > 0) setNotices(said);
      }
    }
  }

  // Everything listed has landed and there is something to read: Create has nothing left to do,
  // unless another folder has been typed since.
  const finished = folders.length > 0 && pending.length === 0 && notices.length > 0 && typed === "";

  return (
    <div className="h-full overflow-y-auto bg-background" data-cadre-new-project-panel="">
      <div className="flex min-h-full flex-col items-center justify-center gap-5 px-6 py-10">
        <div className="flex w-full max-w-2xl flex-col items-center gap-1 text-center">
          <h2 className="font-display text-2xl font-semibold tracking-tight">{t("project.panel.newTitle")}</h2>
          <p className="max-w-prose text-sm text-muted-foreground">
            {t(org ? "project.panel.newLeadOrg" : "project.panel.newLeadLocal", { workspace: org ? target.workspace.name : "" })}
          </p>
        </div>

        <form
          aria-label={t("project.panel.newFormAria")}
          className={cn("flex w-full max-w-2xl flex-col gap-4 p-4", COMPOSER_CARD)}
          onSubmit={(event) => { event.preventDefault(); void submit(); }}
        >
          {org ? (
            <div className="flex flex-col gap-1.5">
              <Label className="text-xs" htmlFor="new-project-name">{t("project.panel.nameLabel")}</Label>
              <Input
                id="new-project-name"
                aria-label={t("project.panel.nameAria")}
                autoFocus
                value={name}
                // Not while the create is in flight either: a name changed then is not the name sent.
                disabled={busy || created.current.org !== undefined}
                onChange={(event) => setName(event.target.value)}
              />
            </div>
          ) : null}

          <div className="flex flex-col gap-2">
            <div className="flex items-baseline justify-between gap-2">
              <span className={SECTION_LABEL}>{t("project.panel.foldersLabel")}</span>
              <span className="text-xs text-muted-foreground">
                {t(org ? "project.panel.foldersHintOrg" : "project.panel.foldersHintLocal")}
              </span>
            </div>

            {folders.length > 0 ? (
              <ul aria-label={t("project.panel.stagedAria")} className="flex flex-col gap-1">
                {folders.map((folder, index) => (
                  <li key={folder.id} className="flex flex-col gap-0.5 rounded-md bg-accent px-2 py-1.5">
                    <div className="flex items-center gap-2">
                      {folder.state === "done"
                        ? <Check className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-label={t("project.panel.addedAria")} />
                        : <Folder className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />}
                      <FilePathTooltip label={folder.path} anchorClassName="min-w-0 flex-1">
                        <span dir="rtl" className="min-w-0 flex-1 truncate text-left font-mono text-xs">
                          {folder.path}
                        </span>
                      </FilePathTooltip>
                      {/* The machine on every row in a workspace, where rows may span machines. A local
                          project's are all on the one named above the list. */}
                      {org ? <span className="shrink-0 text-xs text-muted-foreground">{folder.machineName}</span> : null}
                      {!org && index === 0 ? (
                        <span className="shrink-0 text-xs text-muted-foreground">{t("project.panel.rootFolder")}</span>
                      ) : null}
                      {folder.state !== "done" ? (
                        <Tooltip label={t("project.panel.unstageAria", { path: folder.path })}><button
                          type="button"
                          aria-label={t("project.panel.unstageAria", { path: folder.path })}
                          disabled={busy}
                          className={cn("flex h-5 w-5 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-background hover:text-foreground disabled:opacity-50", HIT_TARGET_24, FOCUS_RING)}
                          onClick={() => unstage(folder.id)}
                        >
                          <X className="h-3.5 w-3.5" aria-hidden />
                        </button></Tooltip>
                      ) : null}
                    </div>
                    {folder.state === "failed" && folder.message ? (
                      <p role="alert" aria-label={t("project.panel.errorAria")} className="break-all text-xs text-destructive">
                        {t("project.panel.folderFailed", { path: folder.path, message: folder.message })}
                      </p>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}

            <div className="flex flex-col gap-1.5">
              <Label className="text-xs" htmlFor="new-project-machine">{t("project.panel.machineLabel")}</Label>
              <Select
                value={selected?.id ?? ""}
                disabled={machineLocked || busy}
                onValueChange={(id) => setSelected({ id, name: machines.find((m) => m.machineId === id)?.name ?? id })}
              >
                <SelectTrigger
                  id="new-project-machine"
                  aria-label={t("project.panel.machineAria")}
                  // The first control on a local panel, so it is where the caret lands.
                  autoFocus={!org}
                  className="w-full text-xs"
                >
                  <SelectValue placeholder={t("project.panel.machinePlaceholder")} />
                </SelectTrigger>
                <SelectContent>
                  {machines.map((machine) => (
                    <SelectItem key={machine.machineId} value={machine.machineId}>{machine.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {machineLocked ? (
                <p className="text-xs text-muted-foreground">{t("project.panel.machineLocked")}</p>
              ) : null}
            </div>

            <div className="flex flex-col gap-1.5">
              <Label className="text-xs" htmlFor="new-project-path">{t("project.panel.pathLabel")}</Label>
              <FolderAdder
                inputId="new-project-path"
                machineId={selected !== undefined && !gone ? selected.id : undefined}
                machineName={selected?.name}
                path={path}
                onPathChange={(next) => { setPath(next); setError(undefined); }}
                onAdd={(candidate) => { if (stage(candidate)) setPath(""); }}
                disabled={busy}
                addLabel={t("project.panel.stageCta")}
              />
            </div>

            {suggestions.length > 0 ? (
              <div className="flex flex-col gap-1">
                <span className="text-xs text-muted-foreground">{t("project.panel.suggestionsLabel")}</span>
                <div className="flex flex-wrap gap-1.5">
                  {suggestions.map((folder) => {
                    const listed = selected !== undefined && staged(selected.id, folder.path);
                    return (
                      <FilePathTooltip key={`${folder.machineId}:${folder.path}`} label={folder.path} anchorClassName="max-w-full">
                        <button
                          type="button"
                          aria-pressed={listed}
                          aria-label={t("project.panel.suggestionAria", { path: folder.path })}
                          disabled={busy || gone || machineLocked && selected?.id !== folders[0]?.machineId}
                          className={cn(
                            "flex max-w-full items-center gap-1 rounded-full border px-2 py-0.5 text-xs hover:bg-accent disabled:opacity-50",
                            listed ? "border-foreground/40 bg-accent text-foreground" : "text-muted-foreground",
                            FOCUS_RING,
                          )}
                          onClick={() => {
                            if (listed) {
                              const held = folders.find((f) => f.machineId === selected!.id && normalizePath(f.path) === normalizePath(folder.path));
                              if (held && held.state !== "done") unstage(held.id);
                            } else {
                              stage(folder.path);
                            }
                          }}
                        >
                          {listed ? <Check className="h-3 w-3 shrink-0" aria-hidden /> : <Plus className="h-3 w-3 shrink-0" aria-hidden />}
                          <span className="min-w-0 truncate">{folderName(folder.path)}</span>
                        </button>
                      </FilePathTooltip>
                    );
                  })}
                </div>
              </div>
            ) : null}

            {gone ? (
              <p aria-label={t("project.panel.errorAria")} className="text-xs text-destructive">
                {t("project.panel.machineGone", { machine: selected!.name })}
              </p>
            ) : null}
            {!selected ? (
              <p aria-label={t("project.panel.errorAria")} className="text-xs text-destructive">
                {t("project.panel.noMachine")}
              </p>
            ) : null}
          </div>

          {error ? <p role="alert" aria-label={t("project.panel.errorAria")} className="break-all text-xs text-destructive">{error}</p> : null}
          {notices.length > 0 ? (
            <div role="status" aria-label={t("project.panel.noticeAria")} className="flex flex-col gap-0.5 break-all text-xs text-muted-foreground">
              {notices.map((notice) => <p key={notice}>{notice}</p>)}
            </div>
          ) : null}

          <div className="flex items-center justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => closeWorkspacePageIf(route.nonce)}>
              {t(finished ? "project.panel.done" : "project.panel.cancel")}
            </Button>
            <Button type="submit" disabled={blocked || finished} aria-busy={busy}>
              {busy ? <Loader2 className="animate-spin" aria-hidden /> : null}
              {plannedCount > 1
                ? t("project.panel.createWithFolders", { count: plannedCount })
                : t("project.panel.createCta")}
            </Button>
          </div>
        </form>
      </div>
      {move ? (
        <MoveFolderConfirm path={move.path} holder={move.holder} onCancel={() => settleMove(false)} onConfirm={() => settleMove(true)} />
      ) : null}
    </div>
  );
}
