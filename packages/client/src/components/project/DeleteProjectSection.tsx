import { useState } from "react";
import { useController, useStoreApi } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { canManageWorkspace, useActiveWorkspace } from "../use-active-workspace.js";
import { useMachineWritable } from "../MachinePermissionIcon.js";
import { Button } from "../ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../ui/dialog.js";
import { SECTION_LABEL } from "../ui/typography.js";
import type { ProjectEntry } from "../session-list.js";
import { deleteProject, deleteRequestFor } from "./deleteProject.js";
import { RelayOrgError } from "../../relay/org.js";

/**
 * **Delete this project** -- the panel's last section, for both kinds of project (`deleteProject`).
 *
 * Drawn only for an entry that *is* a project: an inferred folder has no record to delete, and a
 * section that could only say so would be noise under a folder list that already explains it.
 *
 * Gated as the rename above it is, and for the same reasons: a workspace project's delete is the
 * relay's `canManageProject`, of which the org tree carries only the workspace-role half, so the
 * control is **disabled with that reason on it** for anyone else; a local project has no roles, and
 * what it needs is write access to the machine whose registry is being changed.
 *
 * Confirmed in a dialog rather than on the click, because it is the one control on the page that
 * cannot be undone from the page: a workspace project's members and folder list are gone for everyone,
 * and a local project's name is gone with it. Once it lands the panel says the project has gone --
 * `ProjectSettingsPage` resolves the route to nothing -- which is the confirmation.
 */
export function DeleteProjectSection({ entry }: { entry: ProjectEntry }) {
  const t = useT();
  const controller = useController();
  const store = useStoreApi();
  const workspace = useActiveWorkspace();
  const request = deleteRequestFor(entry);
  const machineWritable = useMachineWritable(request?.kind === "local" ? request.root.machineId : "");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  if (request === undefined) return null;
  const permitted = request.kind === "org" ? canManageWorkspace(workspace) : machineWritable;
  const workspaceName = workspace.name ?? "";

  /*
    A refusal is about permission and never about existence: `requireProjectManager` answers the same
    401 for "not a manager" and "no such project", deliberately (`project/errors.ts` says why), so the
    sentence is the permission one this section already shows beside a disabled control.
  */
  const describe = (err: unknown): string =>
    err instanceof RelayOrgError && (err.status === 401 || err.status === 403)
      ? t("project.delete.cannotDelete")
      : err instanceof Error ? err.message : String(err);

  async function run(): Promise<void> {
    if (request === undefined || !permitted || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await deleteProject(request, {
        deleteOrgProject: (projectId) => controller.deleteOrgProject(projectId),
        removeDaemonProject: (projectId) => controller.removeDaemonProject(projectId),
        forgetLocalProjectName: (key) => store.getState().forgetLocalProjectName(key),
      });
      setConfirming(false);
    } catch (err) {
      setConfirming(false);
      setError(t("project.delete.failed", { name: entry.name, message: describe(err) }));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="project-delete-heading" className="flex flex-col gap-2 border-t pt-4 text-sm">
      <h4 id="project-delete-heading" className={SECTION_LABEL}>{t("project.delete.heading")}</h4>
      <p className="text-xs text-muted-foreground">
        {request.kind === "org"
          ? t("project.delete.leadOrg", { name: entry.name, workspace: workspaceName })
          : t("project.delete.leadLocal", { name: entry.name })}
      </p>
      <div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="text-destructive"
          aria-label={t("project.delete.ctaAria")}
          disabled={!permitted || busy}
          aria-describedby={permitted ? undefined : "project-delete-why"}
          onClick={() => { setError(undefined); setConfirming(true); }}
        >
          {t("project.delete.cta")}
        </Button>
      </div>
      {/* Said, not only hovered: a disabled Button takes neither pointer nor focus. */}
      {permitted ? null : <p id="project-delete-why" className="text-xs text-muted-foreground">{t("project.delete.cannotDelete")}</p>}
      {error ? (
        <p role="alert" aria-label={t("project.delete.errorAria")} className="break-all text-xs text-destructive">{error}</p>
      ) : null}

      {confirming ? (
        <Dialog open onOpenChange={(open) => { if (!open && !busy) setConfirming(false); }}>
          <DialogContent showCloseButton={false} className="max-w-md">
            <DialogHeader>
              <DialogTitle>{t("project.delete.confirmTitle", { name: entry.name })}</DialogTitle>
            </DialogHeader>
            <DialogDescription className="text-sm text-muted-foreground">
              {request.kind === "org"
                ? t("project.delete.confirmOrg", { workspace: workspaceName })
                : t("project.delete.confirmLocal", { count: request.filed.length + 1 })}
            </DialogDescription>
            <div className="flex justify-end gap-2">
              <Button variant="outline" disabled={busy} onClick={() => setConfirming(false)}>
                {t("project.delete.cancel")}
              </Button>
              <Button variant="destructive" disabled={busy} onClick={() => void run()}>
                {t("project.delete.confirm")}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      ) : null}
    </section>
  );
}
