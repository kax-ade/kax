import { useEffect, useState } from "react";
import { useT } from "../../i18n/index.js";
import { useController, useSessionState } from "../../react/context.js";
import { selectActiveServer } from "../../store/context.js";
import { openMachineSettings } from "../workspacePages/route.js";
import { Button } from "../ui/button.js";
import { Tooltip } from "../ui/tooltip.js";
import { useEnrolThisMachine } from "../../daemon/useEnrolThisMachine.js";
import { MachineAccessMark } from "../MachineSharingToggle.js";
import { MachineStatusDot, NoAccessBadge } from "../MachineRowMarks.js";
import { ThisMachineBadge, useThisMachineId } from "../ThisMachineBadge.js";

/**
 * The machine roster for the **active** server, and per-machine sharing.
 *
 * Lifted out of the retired `RelayControls` popover, minus two things. The popover itself is gone,
 * because a page in a settings modal is already a place to stand. And `RelayOnlySwitch` is gone,
 * because it is a client-wide privacy setting that already lives in app Settings > Connection.
 *
 * It takes no `fetchImpl` any more. It used to thread one into the machine-settings *modal* it
 * rendered inline; that modal is a workspace page now, mounted by `WorkspacePageHost`, which is
 * where the seam is threaded instead. A roster row asks for a page and stops there.
 *
 * "No active server" splits in two, and the two need different advice: on a server but looking at a
 * workspace it does not cover, or on no server at all. Telling someone already on a server to join one
 * is the same species of lie as the `/enroll/user` form this component used to carry.
 *
 * ## Adding this machine
 *
 * The empty state used to read "no machines paired", which is a true sentence with nothing to do next
 * — and it was the *first* thing a new user saw, because signing in registers a credential and never a
 * machine (#51). It is now the offer. One click enrols this box and the running daemon brings the
 * uplink up on its own, so the button's whole story ends with the roster refresh — there is no restart
 * to schedule and no banner to carry it.
 */
export function MachinesSection() {
  const t = useT();
  const server = useSessionState(selectActiveServer);
  const machines = useSessionState((s) => s.machines);
  const hasAnyServer = useSessionState((s) => s.servers.length > 0);
  const controller = useController();
  // Not translated: this is the name the machine is registered under on the relay, which every
  // member reads whatever their locale - data, not chrome.
  const enrolment = useEnrolThisMachine({ label: "This machine" });
  const activeConsentScope = useSessionState((s) => `${s.active.contextId}:${s.active.workspaceId ?? ""}`);
  const [trustedConsent, setTrustedConsent] = useState(false);
  useEffect(() => {
    setTrustedConsent(false);
  }, [activeConsentScope]);
  const thisMachineId = useThisMachineId();

  if (!server) {
    return (
      <div className="flex flex-col gap-1 text-sm">
        <p className="font-medium">
          {hasAnyServer ? t("workspace.machines.noServerHere") : t("workspace.machines.noServer")}
        </p>
        <p className="text-xs text-muted-foreground">
          {hasAnyServer
            ? t("workspace.machines.noServerHereLead")
            : t("workspace.machines.noServerLead")}
        </p>
      </div>
    );
  }

  return (
    <div className="grid gap-3">
      <div className="flex items-center justify-between gap-2">
        {/* The page's own section heading already says "Machines"; kept for the outline, not drawn twice. */}
        <h3 className="sr-only">{t("workspace.section.machines")}</h3>
        <div className="flex items-center gap-2">
          {/* Only when there is something to add: a box already bound to this relay must not be
              offered a second enrolment, which would give one machine two rows. The hook decides -
              see `bindingState`, which answers "unknown" rather than guessing. */}
          {enrolment.pending ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={enrolment.busy || (enrolment.needsTrustedConsent && !trustedConsent)}
              onClick={() => void enrolment.enrol({ trustRelay: enrolment.needsTrustedConsent })}
            >
              {enrolment.busy ? t("workspace.machines.adding") : t("workspace.machines.addThis")}
            </Button>
          ) : null}
          <Button type="button" variant="outline" size="sm" onClick={() => void controller.connectRelayFanout()}>
            {t("workspace.machines.connect")}
          </Button>
        </div>
      </div>
      {enrolment.pending && enrolment.needsTrustedConsent ? (
        <label className="flex items-start gap-2 rounded-md border border-border bg-muted/30 p-2 text-xs text-muted-foreground">
          <input
            type="checkbox"
            className="mt-0.5 shrink-0"
            checked={trustedConsent}
            onChange={(event) => setTrustedConsent(event.target.checked)}
          />
          <span>{t("project.workspaceDialog.trustedConsentLabel")}</span>
        </label>
      ) : null}
      {enrolment.error !== null ? (
        <p role="alert" className="text-xs text-destructive">
          {/* The CLI's own sentence: it names the owner-or-admin gate, which is what tells a member to
              ask for an auth key rather than retry the button. */}
          {enrolment.error}
        </p>
      ) : null}
      <ul>
        {[...machines.values()].map((machine) => (
          <li key={machine.machineId}>
            <div className="flex items-center">
              <div className="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1 text-left text-sm">
                {/* The same three-state mark the chat list draws, `h-2` here because this row is
                    larger. One component, so the roster and the sidebar cannot disagree about what
                    red means. */}
                <MachineStatusDot machineId={machine.machineId} online={machine.online} className="h-2 w-2" />
                <Tooltip label={machine.name} anchorClassName="min-w-0">
                  <span className="min-w-0 truncate">{machine.name}</span>
                </Tooltip>
                <NoAccessBadge machineId={machine.machineId} />
                {machine.machineId === thisMachineId ? <ThisMachineBadge /> : null}
              </div>
              {/* Opens machine settings on its Permissions page rather than expanding a panel
                  here. There is one place a machine's permissions are set, and a second copy of
                  the controls in this list would be a second thing to keep in step with the rule
                  they encode.

                  It used to pass `returnTo: "machines"`, so the header's `<` went back up to this
                  section. The header is an `x` on the right that reveals the conversation now, like
                  every other page's, so there is nowhere to send it and the field is gone. */}
              <Tooltip label={t("workspace.machines.permissionsTitle", { machine: machine.name })} anchorClassName="shrink-0">
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  className="shrink-0 text-muted-foreground"
                  onClick={() =>
                    openMachineSettings({
                      machineId: machine.machineId,
                      machineName: machine.name,
                      section: "permissions",
                    })
                  }
                >
                  {t("workspace.machines.permissions")}
                </Button>
              </Tooltip>
            </div>
            {/* Under the name, above the capability chips: what the reader may do here qualifies the
                machine itself, whereas the chips describe what it can run. Same indent as the chips
                so the two lines share a left edge. Both halves of `MachineAccessMark` render nothing
                until the access fetch lands, and this row has no padding of its own, so no gap is
                left behind.

                On this user's own machines the mark is the sharing toggle rather than the permission
                glyph — the shortcut to the switch the Permissions page below also sets. */}
            <div className="px-6">
              <MachineAccessMark machineId={machine.machineId} />
            </div>
            {machine.capabilities.length > 0 ? (
              <div className="flex flex-wrap gap-1 px-6 pb-1">
                {machine.capabilities.map((capability) => (
                  <span key={capability} className="rounded bg-accent px-1 text-2xs text-muted-foreground">
                    {capability}
                  </span>
                ))}
              </div>
            ) : null}
          </li>
        ))}
        {machines.size === 0 ? (
          <li className="px-2 py-1 text-xs text-muted-foreground">
            {enrolment.pending ? t("workspace.machines.emptyAddable") : t("workspace.machines.empty")}
          </li>
        ) : null}
      </ul>
    </div>
  );
}
