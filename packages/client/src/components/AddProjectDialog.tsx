import { useEffect, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useController, useSessionState } from "../react/context.js";
import { useT } from "../i18n/index.js";
import { Button } from "./ui/button.js";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { Label } from "./ui/label.js";
import { FOCUS_RING } from "./ui/focus.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select.js";
import type { OrgWorkspaceNode, WorkspaceRole } from "@cadre/protocol";

/**
 * What "add a project" means here, which depends entirely on the active context.
 *
 * - `local` - a local context: a project is a directory on a machine, registered with that
 *   machine's daemon (`controller.addProject`).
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
        <DialogHeader><DialogTitle className="text-sm">{t("project.addProjectDialog.newProjectTitle")}</DialogTitle></DialogHeader>
        <div className="flex flex-col gap-2">
          <Label className="text-xs" htmlFor="new-org-project-name">{t("project.addProjectDialog.nameLabel")}</Label>
          <input
            id="new-org-project-name"
            aria-label={t("project.addProjectDialog.nameAria")}
            className={`rounded bg-accent px-2 py-1 text-sm ${FOCUS_RING}`}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
          {error ? <p aria-label={t("project.addProjectDialog.errorAria")} className="text-[10px] text-destructive">{error}</p> : null}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={onClose}>{t("project.addProjectDialog.cancel")}</Button>
            <Button disabled={busy || !name.trim()} onClick={() => void submit()}>{t("project.addProjectDialog.createCta")}</Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * A project on one machine: pick the machine, name the directory.
 *
 * This is the old sidebar `AddProjectRow` moved into a dialog - its entry point is a dropdown item
 * now, which cannot expand into a form in place - with the row's silent machine fallback removed.
 */
export function NewLocalProjectDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const controller = useController();
  const machines = useSessionState(useShallow((s) => [...s.machines.values()]));
  const [path, setPath] = useState("");
  const [error, setError] = useState<string | undefined>();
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
  const blocked = !selected || gone || !path.trim();

  function submit() {
    if (blocked) return;
    setError(undefined);
    try {
      controller.addProject(selected!.id, path.trim());
    } catch (err) {
      // Keep the dialog open: closing on a failed dispatch throws the input away and shows nothing.
      setError(err instanceof Error ? err.message : String(err));
      return;
    }
    onClose();
  }

  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent showCloseButton={false} className="max-w-sm">
        <DialogHeader><DialogTitle className="text-sm">{t("project.addProjectDialog.addProjectTitle")}</DialogTitle></DialogHeader>
        <div className="flex flex-col gap-2">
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
          <input
            id="new-project-path"
            aria-label={t("project.addProjectDialog.pathAria")}
            className={`rounded bg-accent px-2 py-1 text-sm ${FOCUS_RING}`}
            // Not a key: a path shape, not a sentence, and it reads the same in every language.
            placeholder="/absolute/path"
            value={path}
            onChange={(event) => setPath(event.target.value)}
          />
          {gone ? (
            <p aria-label={t("project.addProjectDialog.errorAria")} className="text-[10px] text-destructive">
              {t("project.addProjectDialog.machineGone", { machine: selected!.name })}
            </p>
          ) : null}
          {!selected ? (
            <p aria-label={t("project.addProjectDialog.errorAria")} className="text-[10px] text-destructive">
              {t("project.addProjectDialog.noMachine")}
            </p>
          ) : null}
          {error ? <p aria-label={t("project.addProjectDialog.errorAria")} className="text-[10px] text-destructive">{error}</p> : null}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={onClose}>{t("project.addProjectDialog.cancel")}</Button>
            <Button disabled={blocked} onClick={submit}>{t("project.addProjectDialog.addCta")}</Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
