import { useCallback, useEffect, useState } from "react";
import type { MachinePermission, MachinePermissionSetting, MachineRoleGrid, WorkspaceRole } from "@cadre/protocol";
import { useSessionState } from "../../react/context.js";
import { selectActiveServer } from "../../store/context.js";
import { NotOwnerError } from "../../relay/shares.js";
import {
  readMachinePermissions,
  writeMachineRoleGrid,
  writeMachineShareManifest,
  writeMachineSharing,
  writeMachineUserPermission,
  type MachinePermissions,
} from "../../relay/permissions.js";
import {
  deriveShareManifestEntries,
  isShareManifestInSync,
  signShareManifest,
} from "../../crypto/share-manifest.js";
import { useT, type MessageKey } from "../../i18n/index.js";
import { UserCard } from "../UserCard.js";
import { Avatar } from "../Avatar.js";
import { RELAY_OFFLINE_TOOLTIP, useRelayOffline } from "../relayOffline.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.js";
import { Switch } from "../ui/switch.js";
import { Button } from "../ui/button.js";
import { Tooltip } from "../ui/tooltip.js";
import { SECTION_LABEL } from "../ui/typography.js";

/**
 * Who may use this machine: a grid of workspace roles, and a list of people.
 *
 * # The two sections union, and the relay is what says so
 *
 * A person's permission is the greater of what their workspace role earns and what they were given
 * by name -- except `none`, which wins outright. Nothing here computes that. The `effective` value
 * beside each row comes from the relay, which resolves it through the same role lattice that
 * decides room admission, because a second implementation in the browser would disagree with the
 * enforcement the moment either moved. This component renders a control and its consequence; it
 * does not know the rule.
 *
 * # Owner-only, and the 401 is the answer rather than a guess
 *
 * There is deliberately no separate ownership probe. `GET /machines/{id}/permissions` is
 * owner-only, so a non-owner's read fails with the relay's uniform 401 and {@link NotOwnerError}
 * *is* the verdict -- asking `/machines/{id}/owner` first would be a second round trip to learn
 * something this one already reports, and would have to be reconciled with it when the two
 * disagreed.
 */
interface PermissionsSectionProps {
  machineId: string;
  machineName: string;
  fetchImpl?: typeof fetch;
}

export function PermissionsSection(props: PermissionsSectionProps) {
  const server = useSessionState(selectActiveServer);
  const scope = JSON.stringify([props.machineId, server?.relayUrl, server?.userId, server?.publicKey]);
  return <MachinePermissionsEditor key={scope} {...props} server={server} />;
}

function MachinePermissionsEditor({
  machineId,
  machineName,
  fetchImpl,
  server,
}: PermissionsSectionProps & { server: ReturnType<typeof selectActiveServer> }) {
  const t = useT();
  const localName = useSessionState((s) => s.name);
  const localUserId = useSessionState((s) => s.userId);
  const [permissions, setPermissions] = useState<MachinePermissions>();
  const [notOwner, setNotOwner] = useState(false);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  /**
   * Every write on this page is a relay HTTP call (`relay/permissions.ts`), so an outage locks the
   * lot — folded into one value rather than added to each control, so a control added later cannot
   * be the one that was forgotten.
   *
   * `busy` is the other half and stays: a write in flight and an unreachable relay both mean "not
   * now", and the tooltip below distinguishes them.
   */
  const relayOffline = useRelayOffline();
  const locked = busy || relayOffline;
  const lockTitle = relayOffline ? t(RELAY_OFFLINE_TOOLTIP) : undefined;

  const reload = useCallback(async (): Promise<MachinePermissions | undefined> => {
    if (!server) return undefined;
    setError(undefined);
    try {
      const fresh = await readMachinePermissions(
        server.relayUrl,
        { userId: server.userId, publicKey: server.publicKey, secretKey: server.secretKey },
        machineId,
        fetchImpl,
      );
      setPermissions(fresh);
      setNotOwner(false);
      return fresh;
    } catch (err) {
      if (err instanceof NotOwnerError) setNotOwner(true);
      else setError(err instanceof Error ? err.message : String(err));
      return undefined;
    }
  }, [server, machineId, fetchImpl]);

  useEffect(() => {
    void reload();
  }, [reload]);

  /**
   * Sign and upload the owner-signed share-list manifest for a `private` workspace machine
   * (issues #941, #981). Requires the owner's account root (`usk`) on this device.
   */
  async function publishShareManifest(latest: MachinePermissions): Promise<void> {
    if (!server) return;
    const usk = server.usk || server.recoverySecretKey;
    const ownerUpk = server.recoveryPublicKey;
    if (!usk || !ownerUpk) {
      throw new Error(
        "This device does not hold your account root key, so it cannot sign the share list for this private workspace.",
      );
    }
    const { entries } = deriveShareManifestEntries(latest);
    const nextVersion = (latest.shareManifest?.manifest.version ?? 0) + 1;
    const signed = signShareManifest(usk, {
      machineId,
      ownerUserId: server.userId,
      ownerUpk,
      version: nextVersion,
      issuedAt: new Date().toISOString(),
      entries,
    });
    await writeMachineShareManifest(
      server.relayUrl,
      { userId: server.userId, publicKey: server.publicKey, secretKey: server.secretKey },
      machineId,
      signed,
      fetchImpl,
    );
  }

  /**
   * Every write re-reads, and the pane renders only what came back.
   *
   * In a `private` workspace (#941, #981), every permission mutation is followed by signing and
   * uploading an updated owner-root-signed share-list manifest so the daemon enforces the change.
   */
  async function run(
    work: () => Promise<void>,
    options: { autoSignManifest?: boolean } = {},
  ): Promise<void> {
    if (!server) return;
    setBusy(true);
    setError(undefined);
    try {
      await work();
      const fresh = await reload();
      if (options.autoSignManifest !== false && fresh?.trustMode === "private" && !isShareManifestInSync(fresh)) {
        await publishShareManifest(fresh);
        await reload();
      }
    } catch (err) {
      if (err instanceof NotOwnerError) setNotOwner(true);
      else setError(t("machine.permissions.saveFailed", { message: err instanceof Error ? err.message : String(err) }));
    } finally {
      setBusy(false);
    }
  }

  if (!server) {
    return <section className="grid gap-3" data-local-machine-permissions>
      <p className="text-sm text-muted-foreground">{t("machine.permissions.localOwnerLead")}</p>
      <h3 className={SECTION_LABEL}>{t("machine.permissions.peopleHeading")}</h3>
      <ul aria-label={t("machine.permissions.peopleHeading")} className="grid gap-1">
        <li className="flex min-w-0 items-center gap-3 rounded-md bg-accent p-3">
          <Avatar userId={localUserId} name={localName} size={32} />
          <span className="min-w-0 flex-1 truncate text-sm">{localName}</span>
          <span className="shrink-0 text-xs font-medium">{t("machine.permissions.roleOwner")}</span>
          <span className="text-xs text-muted-foreground">{t("machine.permissions.fullAccess")}</span>
        </li>
      </ul>
    </section>;
  }
  if (notOwner) {
    return <p className="text-sm text-muted-foreground">{t("machine.permissions.notOwner")}</p>;
  }
  /**
   * The failure is checked *before* the pending state, and the order is the fix.
   *
   * A failed read sets `error` and never sets `permissions`, so a `!permissions` test taken first
   * would match the failure too and say "loading…" forever with the error render unreachable below
   * it. `SharePanel` had exactly this bug; it is written this way to keep it fixed by construction.
   */
  if (error !== undefined && !permissions) {
    return (
      <div className="flex flex-col items-start gap-2 text-sm">
        <p role="alert" className="text-xs text-destructive">{t("machine.permissions.loadFailed", { message: error })}</p>
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={() => {
            setError(undefined);
            void reload();
          }}
        >
          {t("machine.permissions.retry")}
        </Button>
      </div>
    );
  }
  if (!permissions) {
    return <p role="status" className="text-xs text-muted-foreground">{t("machine.permissions.loading")}</p>;
  }

  const inWorkspace = permissions.workspaceId !== null;
  const isPrivateWorkspace = permissions.trustMode === "private";
  const holdsRoot = Boolean((server.usk || server.recoverySecretKey) && server.recoveryPublicKey);
  const manifestDerived = isPrivateWorkspace ? deriveShareManifestEntries(permissions) : undefined;
  const manifestInSync = isPrivateWorkspace ? isShareManifestInSync(permissions) : true;

  return (
    <div className="grid gap-4">
      <p className="text-sm text-muted-foreground">
        {t("machine.permissions.lead", { machine: machineName })}
      </p>

      {isPrivateWorkspace ? (
        <div
          aria-label="owner-signed share list"
          className="grid gap-1.5 rounded-md border border-border bg-muted/30 p-3 text-xs"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium">
              {manifestInSync
                ? permissions.shareManifest
                  ? `Owner-signed share list v${permissions.shareManifest.manifest.version} active`
                  : "Owner-signed share list (no sharees)"
                : "Share list changes pending owner signature"}
            </span>
            {!manifestInSync ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={locked || !holdsRoot}
                onClick={() => void run(() => publishShareManifest(permissions), { autoSignManifest: false })}
              >
                Sign &amp; apply
              </Button>
            ) : null}
          </div>
          <p className="text-muted-foreground">
            Private workspace: this machine only seals keys to sharees authorized by your signed share list.
          </p>
          {!holdsRoot ? (
            <p role="alert" className="text-destructive">
              This device does not hold your account root key, so it cannot sign share changes for this private workspace.
            </p>
          ) : null}
          {manifestDerived && manifestDerived.missingUpkUsers.length > 0 ? (
            <p className="text-muted-foreground">
              Waiting for account root key from:{" "}
              {manifestDerived.missingUpkUsers.map((u) => u.displayName).join(", ")}.
            </p>
          ) : null}
        </div>
      ) : null}

      {error ? (
        <p role="alert" aria-label="permissions error" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}

      {/*
        **Sharing sits above the grid, and the layout says so.**

        First on the page, because it is the precondition for everything under it: while it is off the
        relay resolves `none` for everybody but the owner *before* it reads a single row of the grid,
        so the controls below are inert. That relationship is only legible if the two are on one page
        — which is why this is a block here rather than a fifth entry on the settings rail.

        It is deliberately not a fourth permission value. See
        `services/api/migrations/00011_machine_sharing.sql` for why the switch is a boolean on the
        machine row instead of something `MaxPermission` could raise.
      */}
      <section className="grid gap-2">
        <h3 className={SECTION_LABEL}>{t("machine.sharing.heading")}</h3>
        <p className="text-xs text-muted-foreground">
          {t("machine.sharing.lead", { machine: machineName })}
        </p>
        {/* A `Switch`, as every other immediate on/off setting is (mirroring, relay-only): the
            write happens on the flip, with no Save, which is what a switch says and a bare native
            checkbox in the operating system's colours did not. */}
        <Tooltip label={lockTitle} anchorClassName="block">
          <label className="flex items-center gap-2 rounded-md bg-background px-2 py-1.5">
            <Switch
              checked={permissions.shared}
              disabled={locked}
              aria-label={t("machine.sharing.label")}
              onCheckedChange={(checked) =>
                void run(() =>
                  writeMachineSharing(
                    server.relayUrl,
                    { userId: server.userId, publicKey: server.publicKey, secretKey: server.secretKey },
                    machineId,
                    checked,
                    fetchImpl,
                  ),
                )
              }
            />
            <span className="text-sm" aria-hidden>{t("machine.sharing.label")}</span>
          </label>
        </Tooltip>
        {/* The consequence, spelled out beside the control -- the same reason the people list prints
            `effective` next to each grant. "Not shared" alone does not tell an owner that the roles
            below have stopped applying, and that is the whole of what the switch does. */}
        <p className="text-xs text-muted-foreground">
          {t(permissions.shared ? "machine.sharing.on" : "machine.sharing.off")}
        </p>
      </section>

      <section className="grid gap-2">
        <h3 className={SECTION_LABEL}>{t("machine.permissions.rolesHeading")}</h3>
        <p className="text-xs text-muted-foreground">
          {t(inWorkspace ? "machine.permissions.rolesLead" : "machine.permissions.rolesNoWorkspace")}
        </p>
        <ul aria-label="workspace role permissions" className="grid gap-1">
          {GRID_ROLES.map((role) => (
            <li key={role} className="flex items-center gap-2 rounded-md bg-background px-2 py-1.5">
              <span className="min-w-0 flex-1 truncate text-sm">{t(WORKSPACE_ROLE_LABELS[role])}</span>
              <PermissionSelect
                label={t("machine.permissions.roleAria", { role })}
                value={permissions.roles[role]}
                // Disabled rather than hidden when the machine is in no workspace: the grid is real
                // and is what the machine would use if it were ever moved into one, so showing it
                // greyed says more than an empty space.
                disabled={locked || !inWorkspace}
                tooltip={lockTitle}
                options={PERMISSIONS}
                onChange={(next) =>
                  void run(() =>
                    writeMachineRoleGrid(
                      server.relayUrl,
                      { userId: server.userId, publicKey: server.publicKey, secretKey: server.secretKey },
                      machineId,
                      { ...permissions.roles, [role]: next } as MachineRoleGrid,
                      fetchImpl,
                    ),
                  )
                }
              />
            </li>
          ))}
        </ul>
      </section>

      <section className="grid gap-2">
        <h3 className={SECTION_LABEL}>{t("machine.permissions.peopleHeading")}</h3>
        <p className="text-xs text-muted-foreground">{t("machine.permissions.peopleLead")}</p>
        {permissions.users.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("machine.permissions.peopleEmpty")}</p>
        ) : (
          <ul aria-label="people permissions" className="grid gap-1">
            {permissions.users.map((user) => (
              <li key={user.userId} className="flex items-center gap-2 rounded-md bg-background px-2 py-1.5">
                <span className="min-w-0 flex-1">
                  {/* The case that decided the card's shape. This list is inside
                      `MachineSettingsModal`, so there is no editor area to open a profile into and a
                      second modal over the first is not a shape worth having. A popover is portalled
                      out of the dialog's clipping and nests correctly inside its dismissable layer,
                      so the dialog stays put while the card is open. */}
                  <UserCard
                    userId={user.userId}
                    label={t("session.profile.openCardAria", { name: user.displayName })}
                    className="block min-w-0 max-w-full"
                  >
                    <span className="block truncate text-sm">
                      {user.displayName}
                    </span>
                  </UserCard>
                  <span className="block truncate text-2xs text-muted-foreground">
                    {user.workspaceRole === null
                      ? t("machine.permissions.notAMember")
                      : t(WORKSPACE_ROLE_LABELS[user.workspaceRole])}
                  </span>
                </span>
                <PermissionSelect
                  label={t("machine.permissions.personAria", { name: user.displayName })}
                  value={user.grant ?? "inherit"}
                  disabled={locked}
                  tooltip={lockTitle}
                  options={SETTINGS}
                  onChange={(next) =>
                    void run(() =>
                      writeMachineUserPermission(
                        server.relayUrl,
                        { userId: server.userId, publicKey: server.publicKey, secretKey: server.secretKey },
                        machineId,
                        user.userId,
                        next as MachinePermissionSetting,
                        fetchImpl,
                      ),
                    )
                  }
                />
                {/* The consequence, beside the control that caused it. Without it a per-person
                    `read` on someone whose role already grants `write` looks like it did something,
                    when a union can only raise. */}
                <span className="w-24 shrink-0 text-right text-xs text-muted-foreground">
                  {t("machine.permissions.effective", { permission: t(PERMISSION_LABELS[user.effective]) })}
                </span>
              </li>
            ))}
          </ul>
        )}
        <p className="text-xs text-muted-foreground">{t("machine.permissions.ownerNote")}</p>
      </section>
    </div>
  );
}

/**
 * The grid's key space, in the order it is shown -- most privileged first, matching the way the
 * workspace member list reads.
 */
const GRID_ROLES: WorkspaceRole[] = ["owner", "admin", "member", "viewer"];

const PERMISSIONS: MachinePermission[] = ["none", "read", "write"];
const SETTINGS: MachinePermissionSetting[] = ["inherit", "none", "read", "write"];

/**
 * Labels are looked up, never spelled here.
 *
 * The wire keeps `none`/`read`/`write` and the workspace roles keep theirs; only the text a person
 * reads is translated. That is the split `SessionPanel` already documents, and it is why a Chinese
 * locale cannot change what gets stored.
 */
const PERMISSION_LABELS = {
  inherit: "machine.permissions.inherit",
  none: "machine.permissions.none",
  read: "machine.permissions.read",
  write: "machine.permissions.write",
} as const satisfies Record<MachinePermissionSetting, MessageKey>;

const WORKSPACE_ROLE_LABELS = {
  owner: "machine.permissions.roleOwner",
  admin: "machine.permissions.roleAdmin",
  member: "machine.permissions.roleMember",
  viewer: "machine.permissions.roleViewer",
} as const satisfies Record<WorkspaceRole, MessageKey>;

function PermissionSelect<T extends MachinePermissionSetting>({
  label,
  value,
  options,
  disabled,
  tooltip,
  onChange,
}: {
  label: string;
  value: T;
  options: readonly T[];
  disabled: boolean;
  /** Why it is disabled, when there is a reason worth hovering for. */
  tooltip?: string;
  onChange: (next: T) => void;
}) {
  const t = useT();
  return (
    <Select value={value} disabled={disabled} onValueChange={(next) => onChange(next as T)}>
      {/* `size="xs"`: one row of the grid is a role, a permission and nothing else, so the control
          is the inline kind rather than a form field. The wire values are the enum and never move;
          only `PERMISSION_LABELS` is translated. */}
      <Tooltip label={tooltip} anchorClassName="shrink-0">
        <SelectTrigger size="xs" className="shrink-0 disabled:opacity-60" aria-label={label}>
          <SelectValue />
        </SelectTrigger>
      </Tooltip>
      <SelectContent>
        {options.map((option) => (
          <SelectItem key={option} value={option}>
            {t(PERMISSION_LABELS[option as keyof typeof PERMISSION_LABELS])}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
