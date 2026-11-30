import { useEffect, useState } from "react";
import type { OrgProjectNode, RedeemableRole, WorkspaceMemberInfo } from "@cadre/protocol";
import { useController, useSessionState } from "../../react/context.js";
import { selectActiveServer } from "../../store/context.js";
import { useT } from "../../i18n/index.js";
import { roleCanManage } from "../use-active-workspace.js";
import { useRelayOffline } from "../relayOffline.js";
import { Button } from "../ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.js";
import { SECTION_LABEL } from "../ui/typography.js";

const ROLES: RedeemableRole[] = ["admin", "member", "viewer"];
type Roster = { members: WorkspaceMemberInfo[]; directory: WorkspaceMemberInfo[] };

export function useProjectPeople(project: OrgProjectNode | undefined) {
  const controller = useController();
  const t = useT();
  const serverId = useSessionState((s) => selectActiveServer(s)?.serverId);
  const userId = useSessionState((s) => selectActiveServer(s)?.userId);
  const role = useSessionState((s) => s.org?.workspaces.find((w) => w.workspaceId === project?.workspaceId)?.role);
  const offline = useRelayOffline();
  const projectId = project?.projectId;
  const workspaceId = project?.workspaceId;
  const [version, setVersion] = useState(0);
  const [data, setData] = useState<{ scope: string; version: number; roster?: Roster; error?: string }>();
  const scope = JSON.stringify([serverId, workspaceId, projectId]);
  const res = data?.scope === scope && data.version === version ? data : undefined;
  useEffect(() => {
    if (projectId === undefined || workspaceId === undefined || serverId === undefined || offline) return;
    let live = true;
    void (async () => {
      try {
        const [members, directory] = await Promise.all([
          controller.listProjectMembers(projectId), controller.listWorkspaceMembers(workspaceId),
        ]);
        if (live) setData({ scope, version, roster: { members, directory } });
      } catch (err) {
        if (live) setData({ scope, version, error: err instanceof Error ? err.message : String(err) });
      }
    })();
    return () => { live = false; };
  }, [controller, projectId, workspaceId, serverId, scope, version, offline]);

  const members = res?.roster?.members ?? [];
  const directory = res?.roster?.directory ?? [];
  const explicitOwners = members.filter((member) => member.role === "owner");
  const owners = explicitOwners.length > 0 ? explicitOwners : directory.filter((member) => member.role === "owner");
  const ownRole = members.find((member) => member.userId === userId)?.role;
  const canManage = roleCanManage(role) || roleCanManage(ownRole);
  const canTransfer = res?.roster !== undefined && owners.some((owner) => owner.userId === userId);
  return {
    members, directory, owners, canManage, canTransfer, effectiveRole: ownRole ?? role,
    ready: res?.roster !== undefined && !offline,
    loading: project !== undefined && serverId !== undefined && !offline && res === undefined,
    error: offline ? t("connection.relayOffline.controlTooltip") : res?.error,
    reload: () => setVersion((v) => v + 1),
    setRole: async (target: string, next: RedeemableRole | undefined) => {
      if (projectId === undefined || !canManage || offline || !res?.roster) return;
      await controller.setProjectMemberRole(projectId, target, next);
      setVersion((v) => v + 1);
    },
    transfer: async (target: string) => {
      if (projectId === undefined || !canTransfer || offline) return;
      await controller.transferProjectOwnership(projectId, target);
      setVersion((v) => v + 1);
    },
  };
}

type ProjectPeople = ReturnType<typeof useProjectPeople>;

export function ProjectOwnerSection({ people }: { people: ProjectPeople }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const candidates = people.directory.filter((member) => !people.owners.some((owner) => owner.userId === member.userId));
  const recipient = candidates.find((member) => member.userId === target);

  async function transfer() {
    if (!recipient || busy || !people.canTransfer || !people.ready) return;
    setBusy(true);
    setError(undefined);
    try {
      await people.transfer(recipient.userId);
      setOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section aria-labelledby="project-owner-heading" className="grid gap-2 border-t pt-4">
      <h4 id="project-owner-heading" className={SECTION_LABEL}>{t("project.settings.ownerHeading")}</h4>
      {people.loading ? <p role="status" className="text-xs text-muted-foreground">{t("project.settings.permissionsLoading")}</p>
        : people.error ? <p role="alert" className="text-xs text-destructive">{people.error}</p>
        : <p className="text-sm">{people.owners.map((owner) => owner.displayName).join(", ") || t("project.settings.ownerUnknown")}</p>}
      {people.canTransfer ? (
        <div>
          <Button variant="outline" size="sm" disabled={!people.ready || candidates.length === 0}
            onClick={() => { setTarget(""); setError(undefined); setOpen(true); }}>
            {t("project.settings.transferLead")}
          </Button>
        </div>
      ) : null}
      {open ? (
        <Dialog open onOpenChange={(next) => { if (!next && !busy) setOpen(false); }}>
          <DialogContent showCloseButton={false} className="max-w-md">
            <DialogTitle>{t("project.settings.transferLead")}</DialogTitle>
            <DialogDescription>{t("project.settings.transferConfirm")}</DialogDescription>
            <Select value={target} onValueChange={setTarget} disabled={busy || !people.ready}>
              <SelectTrigger aria-label={t("project.settings.transferRecipient")}><SelectValue placeholder={t("project.settings.transferRecipient")} /></SelectTrigger>
              <SelectContent>{candidates.map((member) => <SelectItem key={member.userId} value={member.userId}>{member.displayName}</SelectItem>)}</SelectContent>
            </Select>
            {error ? <p role="alert" className="break-words text-xs text-destructive">{error}</p> : null}
            <div className="flex justify-end gap-2">
              <Button variant="outline" disabled={busy} onClick={() => setOpen(false)}>{t("project.delete.cancel")}</Button>
              <Button variant="destructive" disabled={!recipient || busy || !people.canTransfer || !people.ready} onClick={() => void transfer()}>
                {t("project.settings.transferLead")}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      ) : null}
    </section>
  );
}

export function ProjectPermissionsSection({ shared, people }: { shared: boolean; people: ProjectPeople }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const overrides = new Map(people.members.map((member) => [member.userId, member]));
  const directory = new Map(people.directory.map((member) => [member.userId, member]));
  const users = [...new Set([...directory.keys(), ...overrides.keys()])];
  async function change(userId: string, next: string) {
    if (!people.canManage || !people.ready || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await people.setRole(userId, next === "inherit" ? undefined : next as RedeemableRole);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }
  if (!shared) return <p className="text-xs text-muted-foreground">{t("project.settings.localPermissions")}</p>;
  return (
    <div className="grid gap-2 text-sm">
      {people.loading ? <p role="status" className="text-xs text-muted-foreground">{t("project.settings.permissionsLoading")}</p> : null}
      {people.error || error ? (
        <div className="flex items-center gap-2">
          <p role="alert" className="min-w-0 break-words text-xs text-destructive">{people.error ?? error}</p>
          {people.error ? <Button variant="outline" size="sm" onClick={people.reload}>{t("machine.permissions.retry")}</Button> : null}
        </div>
      ) : null}
      {people.ready ? (
        <ul aria-label={t("project.settings.permissionUsersAria")} className="divide-y divide-divider">
          {users.map((userId) => {
            const inherited = directory.get(userId);
            const explicit = overrides.get(userId);
            const name = (explicit ?? inherited)!.displayName;
            const role = explicit?.role ?? inherited!.role;
            const readOnly = !people.canManage || role === "owner";
            return (
              <li key={userId} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <span className="min-w-0 break-words">{name}</span>
                {readOnly ? <span className="text-xs text-muted-foreground">{t(`workspace.members.role.${role}`)}</span> : (
                  <Select value={explicit?.role ?? "inherit"} disabled={busy} onValueChange={(next) => void change(userId, next)}>
                    <SelectTrigger size="xs" aria-label={t("project.settings.roleAria", { name })}><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="inherit">{inherited === undefined ? t("project.settings.removeOverride")
                        : t("project.settings.inheritRole", { role: t(`workspace.members.role.${inherited.role}`) })}</SelectItem>
                      {inherited === undefined ? null : ROLES.map((r) => <SelectItem key={r} value={r}>{t(`workspace.members.role.${r}`)}</SelectItem>)}
                    </SelectContent>
                  </Select>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
