import { useCallback, useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useController, useSessionState } from "../react/context.js";
import { useT } from "../i18n/index.js";
import { Button } from "./ui/button.js";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { Label } from "./ui/label.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.js";
import { addFolder } from "./addFolder.js";
import { claimProjectName, type FolderClaim } from "./folderClaims.js";
import { folderName, normalizePath } from "./machine-overview.js";
import { MoveFolderConfirm } from "./MoveFolderConfirm.js";
import { PathPicker } from "./PathPicker.js";
import type { OrgWorkspaceNode, WorkspaceRole } from "@cadre/protocol";
import { Input } from "./ui/input.js";
import { Loader2 } from "lucide-react";

/**
 * What "add a project" means here, which depends entirely on the active context.
 *
 * - `local` - a local context: a project *is* a directory on a machine, registered with that
 *   machine's daemon through `addFolder` (design 2026-08-21 D13).
 * - `org` - a relay context whose tree names a workspace this user may write to: a project is a
 *   record in that workspace (`controller.createOrgProject`), and checkouts follow.
 * - `pending` - a relay context whose tree has not arrived (or failed to). The right operation is
 *   knowable only from the tree, so the action is offered but inert rather than guessed at.
 * - `none` - a relay context whose tree names no workspace this user may write to. There is
 *   nothing to add a project to, so the affordance is absent rather than disabled-and-lying.
 */
export type AddProjectTarget =
  | { kind: "local" }
  | { kind: "org"; workspace: OrgWorkspaceNode }
  | { kind: "pending" }
  | { kind: "none" };

function canWrite(role: WorkspaceRole): boolean {
  return role === "owner" || role === "admin" || role === "member";
}

/**
 * Which of the two flows this context wants.
 *
 * Keyed on the active context's `kind`, never on "is there an org tree". The tree is fetched
 * asynchronously and is cleared on a failed fetch, so presence-of-tree reads a relay context as
 * local for as long as the fetch is outstanding - and a local verdict there dispatches
 * `project.add` at a relay machine. `pending` is the honest answer while the tree is unknown.
 *
 * The workspace fallback is deliberately tighter than the tree's: `workspaces[0]` stands in only
 * when *nothing* is selected. A `workspaceId` that is set but absent from the tree means the
 * selected workspace was removed or is not this user's, and quietly creating the project in an
 * unrelated workspace is worse than not offering the action. The looser rule - fall back to the
 * first workspace - is fine for anything that only decides what to *display*, which is why
 * `session-list.ts` keeps it for the switcher's entry list.
 *
 * This verdict answers "may I add a project or a checkout **to a workspace**". It deliberately does
 * not answer "may I create a workspace": a user whose every workspace is read-only, or who has
 * none, is exactly the user who needs to create one, so `ProjectSwitcher` gates that on the
 * presence of an org tree instead.
 */
export function useAddProjectTarget(): AddProjectTarget {
  const contextKind = useSessionState((s) => s.contexts.get(s.active.contextId)?.kind);
  const org = useSessionState((s) => s.org);
  const workspaceId = useSessionState((s) => s.active.workspaceId);

  if (contextKind === "local") return { kind: "local" };
  // A relay context, or a context the store does not have: in neither case is a local
  // `project.add` the safe guess.
  if (!org) return { kind: "pending" };
  const workspace = workspaceId === undefined
    ? org.workspaces[0]
    : org.workspaces.find((w) => w.workspaceId === workspaceId);
  if (!workspace || !canWrite(workspace.role)) return { kind: "none" };
  return { kind: "org", workspace };
}

/** The dialog `target` calls for. `pending`/`none` render nothing; callers must not offer those. */
export function AddProjectDialog({ target, onClose }: { target: AddProjectTarget; onClose: () => void }) {
  if (target.kind === "org") return <NewOrgProjectDialog workspace={target.workspace} onClose={onClose} />;
  if (target.kind === "local") return <NewLocalProjectDialog onClose={onClose} />;
  return null;
}

/** True until this component unmounts. An in-flight submit must not touch state after that. */
function useAliveRef() {
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  return alive;
}

/**
 * A project in a relay workspace: a name, and nothing else. Checkouts - which machine, which path -
 * are attached afterwards, because one org project spans several machines.
 */
export function NewOrgProjectDialog({ workspace, onClose }: { workspace: OrgWorkspaceNode; onClose: () => void }) {
  const t = useT();
  const controller = useController();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const alive = useAliveRef();

  async function submit() {
    if (!name.trim()) return;
    setBusy(true);
    setError(undefined);
    try {
      await controller.createOrgProject(workspace.workspaceId, name.trim());
      // Cancelled and possibly reopened while the create was in flight: settling now would close
      // whatever dialog is on screen instead of this one.
      if (!alive.current) return;
      onClose();
    } catch (err) {
      if (!alive.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent showCloseButton={false} className="max-w-sm">
        <DialogHeader><DialogTitle>{t("project.addProjectDialog.newProjectTitle")}</DialogTitle></DialogHeader>
        <form className="flex flex-col gap-2" onSubmit={(event) => { event.preventDefault(); if (!busy) void submit(); }}>
          <Label className="text-xs" htmlFor="new-org-project-name">{t("project.addProjectDialog.nameLabel")}</Label>
          <Input
            id="new-org-project-name"
            aria-label={t("project.addProjectDialog.nameAria")}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
          {error ? <p role="alert" aria-label={t("project.addProjectDialog.errorAria")} className="text-xs text-destructive">{error}</p> : null}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={onClose}>{t("project.addProjectDialog.cancel")}</Button>
            <Button type="submit" disabled={busy || !name.trim()} aria-busy={busy}>{busy ? <Loader2 className="animate-spin" aria-hidden /> : null}{t("project.addProjectDialog.createCta")}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * A project on one machine: pick the machine, pick the directory.
 *
 * This is the old sidebar `AddProjectRow` moved into a dialog - its entry point is a dropdown item
 * now, which cannot expand into a form in place - with the row's silent machine fallback removed.
 *
 * **It registers the folder rather than merely creating a project** (design 2026-08-21 §2 D13), and
 * it does that through {@link addFolder} like every other add, so the one-folder-one-project rule
 * (D1) is applied here too. A dialog that dispatched `project.add` itself would be a second route to
 * registration, and a second route is what makes a rule advisory.
 *
 * Two consequences of routing through `addFolder` worth stating, because both look like omissions:
 *
 * - **The confirm is wired and, today, unreachable from here.** `addFolder` only asks when an *org*
 *   project holds the folder, and this dialog is rendered only in a local context, where there is no
 *   org tree to hold one (see `useAddProjectTarget`). It is wired anyway because the alternative is
 *   this call site deciding it is special, which is the same mistake as dispatching directly.
 * - **`already` closes the dialog.** The folder being registered here is the end state the user asked
 *   for, and refusing to close because it was reached by someone else would be an error report for a
 *   success.
 *
 * The path input keeps its `Browse` button beside it (D8: `PathPicker`, never a native dialog), which
 * is what closes the inconsistency of this being the one folder field in the app without a picker.
 */
export function NewLocalProjectDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const controller = useController();
  const machines = useSessionState(useShallow((s) => [...s.machines.values()]));
  // The claim sources `addFolder` reads. `org` is undefined in a local context by construction; it is
  // passed rather than hard-coded so this call site holds no assumption about which context it is in.
  const projects = useSessionState(useShallow((s) => [...s.projects.values()]));
  const org = useSessionState((s) => s.org);
  // Scopes the claim check: a folder held by a *different* workspace is not a conflict (00008).
  const workspaceId = useSessionState((s) => s.active.workspaceId);
  const [path, setPath] = useState("");
  const [browseOpen, setBrowseOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  /** What the pending confirm should say. Its unanswered promise lives in `pendingMove` below. */
  const [move, setMove] = useState<{ path: string; holder: string } | undefined>();
  const [error, setError] = useState<string | undefined>();
  /**
   * A successful add that did not register the folder that was asked for.
   *
   * Not an `error` -- nothing failed -- but not a reason to close either: the daemon registers a
   * folder's *repository root*, so picking a subfolder of a repo that is already registered changes
   * nothing at all, and closing on that reports success for a request that did nothing. Held apart
   * from `error` so it renders as a plain notice rather than in the destructive slot.
   */
  const [notice, setNotice] = useState<string | undefined>();
  // §4.2.2: derived from the store rather than hard-coded "local", so it resolves to the
  // synthesized local machine locally and to a real machine in a relay context.
  //
  // Chosen once, at open, and never recomputed. The old row re-derived it every render as
  // "the selected id if the live map still has it, else machines[0]", so a roster refresh that
  // dropped the machine the user picked silently re-addressed the submit at an unrelated one. The
  // name is carried alongside the id so the machine can still be *named* after it disappears.
  const [selected, setSelected] = useState(() => {
    const first = machines[0];
    return first ? { id: first.machineId, name: first.name } : undefined;
  });
  const gone = selected !== undefined && !machines.some((machine) => machine.machineId === selected.id);
  const blocked = !selected || gone || !path.trim() || busy;
  const alive = useAliveRef();

  /*
    The unanswered decision, so unmounting can decline it.

    `addFolder` awaits `confirmMove` before it sends anything, so a promise nobody answers leaves it
    parked forever - holding the store slices it captured and never reaching the `finally` that
    clears `busy`. Declining is the safe resolution as well as the terminating one: nothing has been
    sent yet, so "no" is the state the folder is already in.

    Written where the promise is *created* rather than in an effect keyed on `move`. An effect runs
    after the commit, so an unmount between the `setMove` and that effect would leave the ref empty
    and the promise unanswerable - which is the one case this exists for. The assignment is safe
    outside render because `confirmMove` is only ever called from a click handler.
  */
  const pendingMove = useRef<((moved: boolean) => void) | undefined>(undefined);
  useEffect(() => () => pendingMove.current?.(false), []);

  /**
   * Hand the decision to the dialog and wait for it.
   *
   * A callback rather than a flag because the answer arrives from a render: `addFolder` has to block
   * in the middle of its sequence, after the claim is known and before anything is sent.
   */
  const confirmMove = useCallback(
    (claim: FolderClaim) =>
      new Promise<boolean>((resolve) => {
        pendingMove.current = resolve;
        setMove({ path: path.trim(), holder: claimProjectName(claim) ?? "" });
      }),
    [path],
  );
  const settleMove = (moved: boolean) => {
    const decide = pendingMove.current;
    pendingMove.current = undefined;
    setMove(undefined);
    decide?.(moved);
  };

  async function submit() {
    if (blocked) return;
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    const requested = path.trim();
    try {
      const outcome = await addFolder(
        { machineId: selected!.id, path: requested },
        { projects, org, workspaceId },
        controller,
        confirmMove,
      );
      if (!alive.current) return;
      // Declined the move: the folder is untouched and the form still holds what the user typed, so
      // staying open is the only answer that lets them pick a different one.
      if (outcome.kind === "cancelled") return;
      /*
        Registered, but not the folder that was named -- the daemon resolved it to a repository root.
        The same report machine settings makes, and for the same reason: closing here would be a
        success report for a request that, when that root was already registered, did nothing at all.
        The strings live under `machine.folders` because they describe folders, not this surface.
      */
      if (outcome.kind === "added" && normalizePath(outcome.path) !== normalizePath(requested)) {
        const held = projects.find((p) => p.projectId === outcome.projectId);
        setNotice(
          held
            ? t("machine.folders.belongsToRegistered", { path: requested, name: held.name, root: held.path })
            : t("machine.folders.registeredRoot", { path: requested, name: folderName(outcome.path), root: outcome.path }),
        );
        return;
      }
      onClose();
    } catch (err) {
      // Keep the dialog open: closing on a failed add throws the input away and shows nothing.
      if (!alive.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (alive.current) setBusy(false);
    }
  }

  return (
    <>
      <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
        <DialogContent showCloseButton={false} className="max-w-sm">
          <DialogHeader><DialogTitle>{t("project.addProjectDialog.addProjectTitle")}</DialogTitle></DialogHeader>
          <form className="flex flex-col gap-2" onSubmit={(event) => { event.preventDefault(); if (!blocked) void submit(); }}>
            <Label className="text-xs" htmlFor="new-project-machine">{t("project.addProjectDialog.machineLabel")}</Label>
            <Select
              value={selected?.id ?? ""}
              onValueChange={(id) => setSelected({ id, name: machines.find((m) => m.machineId === id)?.name ?? id })}
            >
              <SelectTrigger id="new-project-machine" aria-label={t("project.addProjectDialog.machineAria")} className="w-full text-xs">
                <SelectValue placeholder={t("project.addProjectDialog.machinePlaceholder")} />
              </SelectTrigger>
              <SelectContent>
                {machines.map((machine) => (
                  <SelectItem key={machine.machineId} value={machine.machineId}>
                    {machine.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Label className="text-xs" htmlFor="new-project-path">{t("project.addProjectDialog.pathLabel")}</Label>
            <div className="flex items-center gap-2">
              <Input
                id="new-project-path"
                aria-label={t("project.addProjectDialog.pathAria")}
                autoComplete="off"
                className="min-w-0 flex-1 font-mono md:text-xs"
                // Not a key: a path shape, not a sentence, and it reads the same in every language.
                placeholder="/absolute/path"
                value={path}
                onChange={(event) => setPath(event.target.value)}
              />
              {/*
                The input stays, and the picker is beside it rather than instead of it: a path pasted
                from a terminal is the fastest way in for anyone who already knows where the folder is,
                and browsing a remote machine is the only way in for anyone who does not.
              */}
              <Button type="button" variant="outline" disabled={!selected || gone} onClick={() => setBrowseOpen(true)}>
                {t("project.addProjectDialog.browseCta")}
              </Button>
            </div>
            {gone ? (
              <p aria-label={t("project.addProjectDialog.errorAria")} className="text-xs text-destructive">
                {t("project.addProjectDialog.machineGone", { machine: selected!.name })}
              </p>
            ) : null}
            {!selected ? (
              <p aria-label={t("project.addProjectDialog.errorAria")} className="text-xs text-destructive">
                {t("project.addProjectDialog.noMachine")}
              </p>
            ) : null}
            {error ? <p role="alert" aria-label={t("project.addProjectDialog.errorAria")} className="text-xs text-destructive">{error}</p> : null}
            {notice ? (
              <p role="status" aria-label={t("project.addProjectDialog.noticeAria")} className="break-all text-xs text-muted-foreground">
                {notice}
              </p>
            ) : null}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={onClose}>{t("project.addProjectDialog.cancel")}</Button>
              <Button type="submit" disabled={blocked} aria-busy={busy}>{busy ? <Loader2 className="animate-spin" aria-hidden /> : null}{t("project.addProjectDialog.addCta")}</Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
      {/*
        Both siblings of the dialog rather than children of it, the way `SpawnFlow` renders its picker:
        a Radix `DialogContent` inside another traps focus in the outer one, so the inner dialog opens
        and cannot be typed into.

        The picker is unmounted the moment the machine stops being one the roster names, not merely
        opened from a button that was enabled at the time it was clicked. It outlives that click and
        what it returns leads to a write, so a roster update arriving while it is open would otherwise
        leave a live route to registering a folder on a machine nothing can reach.
      */}
      {browseOpen && selected && !gone ? (
        <PathPicker
          machineId={selected.id}
          machineName={selected.name}
          select="directory"
          {...(path.trim() ? { initialPath: path.trim() } : {})}
          onSelect={(chosen) => { setPath(chosen); setBrowseOpen(false); }}
          onCancel={() => setBrowseOpen(false)}
        />
      ) : null}
      {move ? (
        <MoveFolderConfirm
          path={move.path}
          holder={move.holder}
          onCancel={() => settleMove(false)}
          onConfirm={() => settleMove(true)}
        />
      ) : null}
    </>
  );
}
