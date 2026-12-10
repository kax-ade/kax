/**
 * Who is in this workspace, what their role lets them do, and which machines they can reach.
 *
 * Relocated from `WorkspaceSettingsModal`'s Members section, which is why the roster, the role
 * picker, Remove and the add-someone picker read as they did: that behaviour is unchanged and
 * its reasoning is restated below. What is new is the two lines under each name.
 *
 * # Where it lives
 *
 * "Who can do what here" is the question a person opens this app with when access is the problem,
 * and inside the old settings dialog it was two clicks deep. It was a page of its own for a while;
 * it is the Members section of the workspace settings page now, behind the rail's last row, reached
 * through the sidebar's one Settings row. The name stayed `MembersPage` because it is still the
 * whole of what that section shows.
 *
 * # Why adding by name is not the invite path
 *
 * `POST /workspaces/{id}/members` needs a `userId`, and the directory it can be picked from
 * (`GET /users`) only lists people already reachable to you on this relay. So this list can promote,
 * demote and remove people who already have an account here, and can reach nobody new. That is why
 * Invite exists on the settings page beside it, and why an empty picker says so rather than looking
 * broken.
 *
 * Reads are ungated: the relay hands the roster to any member, a `viewer` included, and a member who
 * cannot see who else is here has no way to know whom to ask for access.
 *
 * # The two new lines, and the honesty problem in the second
 *
 * **`can:`** comes from `workspaceRoleCapabilities`, which derives from the one predicate that gates
 * the controls (`roleCanManage`). Nothing here restates the lattice.
 *
 * **`machines:`** comes from the relay, per machine, and is never derived here -
 * `relay/permissions.ts` is emphatic that a second implementation of `effective` in the browser
 * would disagree with enforcement the moment either moved.
 *
 * That read is **owner-only**. A machine the viewer does not own answers the relay's uniform 401,
 * surfaced as `NotOwnerError`. Rendering those machines as simply absent would read as "this person
 * has no access there", which is a different claim and usually a false one - so refusals are
 * counted and stated, and a viewer who owns no machines gets that sentence instead of a machines
 * column rather than a blank that reads as "nobody can reach anything". A machine whose read failed
 * for some other reason is counted separately, because "couldn't read it" and "you don't own it"
 * are two different explanations and merging them would make one of them a guess.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type { MachinePermission, WorkspaceMemberInfo, WorkspaceRole } from "@cadre/protocol";
import { useController, useSessionState } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { selectActiveServer } from "../../store/context.js";
import { readMachinePermissions } from "../../relay/permissions.js";
import { listUsers, NotOwnerError, type RelayUserInfo } from "../../relay/shares.js";
import { canManageWorkspace, useActiveWorkspace } from "../use-active-workspace.js";
import { Button } from "../ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.js";
import { Tooltip } from "../ui/tooltip.js";
import { UserCard } from "../UserCard.js";
import { RELAY_OFFLINE_TOOLTIP, useRelayOffline } from "../relayOffline.js";
import { describeWorkspaceWriteError } from "../workspace/errors.js";
import { workspaceRoleCapabilities } from "../workspace/roleCapabilities.js";

/**
 * The roles a member row may be *set* to.
 *
 * `owner` is absent for the same reason it is absent from an invite: the relay refuses an
 * owner-targeted member write with a 409 and refuses granting `owner` with a 400, so offering it
 * would mean drawing a control that cannot work. An owner row therefore shows its role as text.
 */
const ASSIGNABLE: WorkspaceRole[] = ["admin", "member", "viewer"];

/** One machine a person can reach, and how. */
interface MachineReach {
  readonly machineName: string;
  /** Never `none`: a machine somebody cannot reach is not a place they reach. */
  readonly effective: Exclude<MachinePermission, "none">;
}

interface AccessReport {
  /** Only people with at least one non-`none` permission appear. */
  readonly byUser: ReadonlyMap<string, readonly MachineReach[]>;
  /** Machines whose permissions we could actually read. Zero means: draw no machines column. */
  readonly readable: number;
  /** Machines the viewer does not own, so the relay would not say. */
  readonly notOwned: number;
  /** Machines whose read failed for any other reason. Not a permission claim. */
  readonly unreadable: number;
}

export function MembersPage({ fetchImpl }: { fetchImpl?: typeof fetch }) {
  const t = useT();
  const controller = useController();
  const workspace = useActiveWorkspace();
  const canManage = canManageWorkspace(workspace);
  const server = useSessionState(selectActiveServer);
  const machines = useSessionState((s) => s.machines);
  const workspaceId = workspace.workspaceId;
  const serverId = server?.serverId;
  const [members, setMembers] = useState<WorkspaceMemberInfo[]>();
  const [directory, setDirectory] = useState<RelayUserInfo[]>([]);
  const [directoryState, setDirectoryState] = useState<"idle" | "loading" | "ready" | "failed">("idle");
  const [access, setAccess] = useState<AccessReport>();
  const [addUserId, setAddUserId] = useState("");
  const [addRole, setAddRole] = useState<WorkspaceRole>("member");
  const [busy, setBusy] = useState(false);
  /**
   * Every write on this page is a relay HTTP call, so an outage locks the lot — folded into one
   * value rather than added per control, so a control added later cannot be the one that was
   * forgotten. `busy` is the other half and stays: a write in flight and an unreachable relay both
   * mean "not now", and the title below distinguishes them.
   */
  const relayOffline = useRelayOffline();
  const locked = busy || relayOffline;
  const lockTitle = relayOffline ? t(RELAY_OFFLINE_TOOLTIP) : undefined;
  const [error, setError] = useState<string>();

  /*
   * Every read below is keyed to a server, and none of their answers mean anything once the window
   * has been scoped elsewhere. The failure they share is not an error state: it is a page that looks
   * entirely normal while describing a relay the user has left. So the three of them are cleared
   * rather than left to be overwritten whenever the answer they came from stops applying.
   *
   * Split by what each one is keyed to. The machine report and the directory belong to the *server*,
   * so clearing them on a workspace change within one server would blank a column the effect that
   * fills it would not rerun to refill. The roster belongs to the workspace, so it goes on either.
   */
  useEffect(() => {
    setAccess(undefined);
    setDirectory([]);
    setDirectoryState("idle");
  }, [serverId]);

  useEffect(() => {
    setMembers(undefined);
  }, [serverId, workspaceId]);

  /*
   * The roster read is the one that can land *after* the switch rather than merely survive it, so
   * clearing is not enough on its own - a request already in flight would repaint the old workspace's
   * people a moment later. The generation counter is the guard: only the most recent call may write.
   *
   * It also covers two reloads racing within one workspace, which `run` makes easy - a role change
   * and a removal in quick succession, where the slower answer is the older one.
   */
  const generation = useRef(0);
  const reload = useCallback(async () => {
    if (!workspaceId) return;
    const mine = ++generation.current;
    setError(undefined);
    try {
      const roster = await controller.listWorkspaceMembers(workspaceId);
      if (mine === generation.current) setMembers(roster);
    } catch (err) {
      if (mine === generation.current) setError(describeWorkspaceWriteError(err));
    }
  }, [controller, workspaceId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  // Only fetched for a manager, because only a manager can act on it - and a read whose every outcome
  // is a list nobody may use is a round trip spent to render nothing.
  const directoryGeneration = useRef(0);
  const reloadDirectory = useCallback(async () => {
    if (!canManage || !server) return;
    const mine = ++directoryGeneration.current;
    setDirectoryState("loading");
    try {
      const users = await listUsers(
        server.relayUrl,
        { userId: server.userId, publicKey: server.publicKey, secretKey: server.secretKey },
        fetchImpl,
      );
      if (mine === directoryGeneration.current) {
        setDirectory(users);
        setDirectoryState("ready");
      }
    } catch {
      if (mine === directoryGeneration.current) {
        setDirectory([]);
        setDirectoryState("failed");
      }
    }
  }, [canManage, server, fetchImpl]);

  useEffect(() => {
    void reloadDirectory();
    return () => {
      directoryGeneration.current += 1;
    };
  }, [reloadDirectory]);

  /*
   * One read per machine, pivoted by person.
   *
   * `allSettled` rather than `all`: the expected outcome for a fleet with more than one owner in it
   * is that *some* of these are refused, and `all` would throw the whole report away over the first
   * machine belonging to a colleague. The `live` flag is the same guard the directory effect uses -
   * a workspace switched mid-flight must not have the previous one's answer land on it.
   */
  useEffect(() => {
    if (!server) return;
    let live = true;
    const ids = [...machines.keys()];
    const identity = {
      userId: server.userId,
      publicKey: server.publicKey,
      secretKey: server.secretKey,
    };
    void Promise.allSettled(
      ids.map((id) => readMachinePermissions(server.relayUrl, identity, id, fetchImpl)),
    ).then((results) => {
      if (!live) return;
      const byUser = new Map<string, MachineReach[]>();
      let readable = 0;
      let notOwned = 0;
      let unreadable = 0;
      results.forEach((result, index) => {
        if (result.status === "rejected") {
          if (result.reason instanceof NotOwnerError) notOwned += 1;
          else unreadable += 1;
          return;
        }
        readable += 1;
        const id = ids[index]!;
        const machineName = machines.get(id)?.name ?? id;
        for (const user of result.value.users) {
          // `none` is dropped rather than rendered: a row saying "Studio (none)" is a list of
          // places somebody cannot go, which is every machine they were never granted.
          if (user.effective === "none") continue;
          const list = byUser.get(user.userId) ?? [];
          list.push({ machineName, effective: user.effective });
          byUser.set(user.userId, list);
        }
      });
      setAccess({ byUser, readable, notOwned, unreadable });
    });
    return () => {
      live = false;
    };
  }, [machines, server, fetchImpl]);

  async function run(work: () => Promise<void>): Promise<void> {
    setBusy(true);
    setError(undefined);
    try {
      await work();
      await reload();
    } catch (err) {
      setError(describeWorkspaceWriteError(err));
    } finally {
      setBusy(false);
    }
  }

  if (!workspaceId) {
    return <p className="text-sm text-muted-foreground">{t("workspace.members.localNone")}</p>;
  }

  const known = new Set(members?.map((member) => member.userId) ?? []);
  const addable = directory.filter((user) => !known.has(user.userId));

  return (
    // No scroller and no title of its own: it is the Members section of `WorkspaceSettingsPage`,
    // which draws both - the section label over it, the workspace's name on the rail beside it.
    <div className="grid gap-4">
      {/* `empty:hidden`: with no notes to make, an empty row would still take a gap above the list. */}
      <div className="grid gap-1 empty:hidden">
        {canManage ? null : (
          <p className="text-xs text-muted-foreground">{t("workspace.members.readOnlyNote")}</p>
        )}
        {access && access.notOwned > 0 ? (
          <p aria-label={t("workspace.members.machinesNotShownAria")} className="text-xs text-muted-foreground">
            {t("workspace.members.machinesUnknown", { count: access.notOwned })}
          </p>
        ) : null}
        {access && access.unreadable > 0 ? (
          <p className="text-xs text-muted-foreground">
            {t("workspace.members.machinesUnreadable", { count: access.unreadable })}
          </p>
        ) : null}
      </div>

      {error ? (
        <div role="alert" className="flex flex-wrap items-center gap-2">
          <p aria-label={t("workspace.members.errorAria")} className="text-xs text-destructive">
            {error}
          </p>
          {members === undefined ? (
            <Button type="button" size="xs" variant="outline" disabled={relayOffline} onClick={() => void reload()}>
              {t("workspace.members.retry")}
            </Button>
          ) : null}
        </div>
      ) : null}

      {members === undefined ? (
        error ? null : <p className="text-sm text-muted-foreground">{t("workspace.members.loading")}</p>
      ) : members.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("workspace.members.empty")}</p>
      ) : (
        <ul aria-label={t("workspace.members.listAria")} className="grid gap-1">
          {members.map((member) => (
            <li
              key={member.userId}
              className="flex items-start gap-2 rounded-md bg-background px-2 py-1.5"
            >
              <span className="min-w-0 flex-1">
                {/* The name opens the person's profile, the same card every other place that
                    names somebody opens - see `UserCard`. */}
                <UserCard
                  userId={member.userId}
                  label={t("workspace.members.aboutAria", { name: member.displayName })}
                  className="block min-w-0 max-w-full"
                >
                  <span className="block truncate text-sm">
                    {member.displayName}
                    {member.userId === server?.userId ? (
                      <span className="ml-1 text-2xs text-muted-foreground">
                        {t("workspace.members.you")}
                      </span>
                    ) : null}
                  </span>
                </UserCard>
                {/* The exact instant in the tooltip, the day in the line: a roster is scanned, and
                    a column of timestamps to the second is unscannable. */}
                <Tooltip label={member.createdAt} anchorClassName="block min-w-0">
                  <span className="block truncate text-2xs text-muted-foreground">
                    {t("workspace.members.joined", { date: member.createdAt.slice(0, 10) })}
                  </span>
                </Tooltip>
                <Capabilities role={member.role} />
                {/* Absent, not empty, when nothing could be read - see the header. */}
                {access && access.readable > 0 ? (
                  <Reach reach={access.byUser.get(member.userId)} />
                ) : null}
              </span>
              {member.role === "owner" ? (
                // Not a disabled select: the owner's role is not assignable by anything on this
                // page, and a control that can never change is more misleading than the word.
                <span className="shrink-0 text-xs text-muted-foreground">
                  {t("workspace.members.role.owner")}
                </span>
              ) : (
                <Select
                  value={member.role}
                  disabled={locked || !canManage}
                  onValueChange={(next) =>
                    void run(() =>
                      controller.setWorkspaceMemberRole(
                        workspaceId,
                        member.userId,
                        next as WorkspaceRole,
                      ),
                    )
                  }
                >
                  {/*
                    The role refusal outranks the outage: it is the one that will still be true
                    when the relay comes back, so it is the more useful thing to have read.
                  */}
                  <Tooltip
                    label={!canManage ? t("workspace.members.roleRefused") : lockTitle}
                    anchorClassName="shrink-0"
                  >
                    <SelectTrigger
                      size="xs"
                      className="shrink-0 disabled:opacity-60"
                      aria-label={t("workspace.members.roleAria", { name: member.displayName })}
                    >
                      <SelectValue />
                    </SelectTrigger>
                  </Tooltip>
                  <SelectContent>
                    {ASSIGNABLE.map((role) => (
                      <SelectItem key={role} value={role}>
                        {t(`workspace.members.role.${role}`)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
              {member.role === "owner" ? null : (
                // The role refusal outranks the outage - see the role picker above.
                <Tooltip
                  label={!canManage ? t("workspace.members.removeRefused") : lockTitle}
                  anchorClassName="shrink-0"
                >
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    aria-label={t("workspace.members.removeAria", { name: member.displayName })}
                    className="shrink-0 text-muted-foreground hover:text-destructive disabled:pointer-events-auto disabled:cursor-not-allowed"
                    disabled={locked || !canManage}
                    onClick={() =>
                      void run(() => controller.removeWorkspaceMember(workspaceId, member.userId))
                    }
                  >
                    {t("workspace.members.remove")}
                  </Button>
                </Tooltip>
              )}
            </li>
          ))}
        </ul>
      )}

      {canManage ? (
        <form
          className="grid gap-2 rounded-md bg-background p-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (!addUserId) return;
            void run(async () => {
              await controller.addWorkspaceMember(workspaceId, addUserId, addRole);
              setAddUserId("");
            });
          }}
        >
          <span className="text-xs font-medium">{t("workspace.members.addHeading")}</span>
          {directoryState === "loading" ? (
            <p role="status" className="text-xs text-muted-foreground">{t("workspace.members.directoryLoading")}</p>
          ) : directoryState === "failed" ? (
            <div role="alert" className="flex flex-wrap items-center gap-2">
              <p className="text-xs text-destructive">{t("workspace.members.directoryFailed")}</p>
              <Button type="button" size="xs" variant="outline" disabled={relayOffline} onClick={() => void reloadDirectory()}>
                {t("workspace.members.retry")}
              </Button>
            </div>
          ) : addable.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t("workspace.members.addNobody")}</p>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              {/*
                "Choose someone…" is the trigger's *placeholder* rather than a row in the list.
                It was an `<option value="">` because a native `select` has to show something
                before anything is picked; Radix has a slot for exactly that, and keeping it as a
                row would have meant an entry whose value Radix forbids — and an entry that
                un-picks the person you just picked, which Add already does on submit.
              */}
              <Select value={addUserId} onValueChange={setAddUserId}>
                {/* The default height, not the inline `sm` one: these two sit beside a
                    default-size Add button, and three controls in a row at two heights read as a
                    mistake rather than as a hierarchy. */}
                <SelectTrigger className="w-auto" aria-label={t("workspace.members.addWhoAria")}>
                  <SelectValue placeholder={t("workspace.members.addWhoPlaceholder")} />
                </SelectTrigger>
                <SelectContent>
                  {addable.map((user) => (
                    <SelectItem key={user.userId} value={user.userId}>
                      {user.displayName}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select value={addRole} onValueChange={(next) => setAddRole(next as WorkspaceRole)}>
                <SelectTrigger className="w-auto" aria-label={t("workspace.members.addRoleAria")}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {ASSIGNABLE.map((role) => (
                    <SelectItem key={role} value={role}>
                      {t(`workspace.members.role.${role}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Tooltip label={lockTitle}>
                <Button
                  type="submit"
                  variant="outline"
                  aria-label={t("workspace.members.addAria")}
                  disabled={locked || !addUserId}
                >
                  {t("workspace.members.add")}
                </Button>
              </Tooltip>
            </div>
          )}
        </form>
      ) : null}
    </div>
  );
}

/** What this role may do, as clauses the catalog supplies and a separator joins. */
function Capabilities({ role }: { role: WorkspaceRole }) {
  const t = useT();
  const capabilities = workspaceRoleCapabilities(role);
  if (capabilities.length === 0) return null;
  return (
    <span className="block break-words text-xs text-muted-foreground">
      {t("workspace.members.can")}:{" "}
      {capabilities.map((slug) => t(`workspace.roles.${slug}`)).join(" · ")}
    </span>
  );
}

/** The machines this person reaches, or the sentence that says they reach none of the readable ones. */
function Reach({ reach }: { reach?: readonly MachineReach[] }) {
  const t = useT();
  return (
    <span className="block break-words text-xs text-muted-foreground">
      {t("workspace.members.machines")}:{" "}
      {reach === undefined || reach.length === 0
        ? t("workspace.members.machinesNone")
        : reach
            .map(
              (entry) =>
                `${entry.machineName} (${t(`workspace.members.permission.${entry.effective}`)})`,
            )
            .join(" · ")}
    </span>
  );
}
