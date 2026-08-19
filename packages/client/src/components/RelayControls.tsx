import { useState } from "react";
import { useController, useSessionState } from "../react/context.js";
import { useT } from "../i18n/index.js";
import { selectActiveServer } from "../store/context.js";
import { RelayOnlySwitch } from "./RelayOnlySwitch.js";
import { SharePanel } from "./SharePanel.js";
import { Button } from "./ui/button.js";
import { Popover, PopoverContent, PopoverTrigger } from "./ui/popover.js";

/**
 * Relay-only switch, machine roster and per-machine sharing for the **active** server.
 * `fetchImpl` is a test seam, threaded to `SharePanel`.
 *
 * Not a sign-in surface. It used to fall back to a relay-URL / invite-code / display-name join
 * form that POSTed to `/enroll/user` - a route the relay does not serve, because user invite
 * codes were retired (`POST /invites` answers 410 for `kind: "user"`). Submitting it could only
 * ever render `enroll failed (404)`. The form is removed rather than rebuilt on the device flow:
 * the local-mode UX design already ruled it "superseded by the rail sign-in affordance" (D6 -
 * exactly one relay entry point), and `LoginPanel` is that entry point, including the recovery-code
 * provisioning a second implementation would have to duplicate or silently skip.
 */
export function RelayControls({ fetchImpl }: { fetchImpl?: typeof fetch }) {
  const t = useT();
  const server = useSessionState(selectActiveServer);
  const machines = useSessionState((s) => s.machines);
  // `ConnectionBar` mounts this whenever *any* server is joined, while everything below acts on the
  // *active* one, so "no active server" splits in two: on a server but looking at a workspace it
  // does not cover, or on no server at all. They need different advice - telling someone already on
  // a server to join one is the same species of lie as the form that 404ed.
  //
  // Three states reach the first message, which is why it says "pick or add" rather than naming a
  // workspace that may not exist: the active context is local; it is a relay whose server was left
  // from under it (`removeServer` drops the membership and its pins but leaves the context, and
  // `AppShell`'s login gate covers only the editor pane, so this popover stays reachable); or a
  // server is joined with no workspace pinned yet, where the rail offers `+` and nothing to pick.
  const hasAnyServer = useSessionState((s) => s.servers.length > 0);
  const controller = useController();
  const [sharingMachineId, setSharingMachineId] = useState<string>();

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button type="button" variant="outline" size="sm">{t("connection.relayControls.trigger")}</Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72">
        {server ? (
          <>
            <RelayOnlySwitch id="relay-controls-relay-only" />
            <Button
              type="button"
              size="sm"
              className="mt-2 w-full"
              onClick={() => void controller.connectRelayFanout()}
            >
              {t("connection.relayControls.connect")}
            </Button>
            <ul className="mt-2">
              {[...machines.values()].map((machine) => (
                <li key={machine.machineId}>
                  <div className="flex items-center">
                    <div className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-sm">
                      <span
                        aria-label={machine.online
                          ? t("connection.relayControls.onlineAria")
                          : t("connection.relayControls.offlineAria")}
                        className={`h-2 w-2 rounded-full ${machine.online ? "bg-ok" : "bg-muted-foreground"}`}
                      />
                      <span>{machine.name}</span>
                    </div>
                    <button
                      type="button"
                      title={t("connection.relayControls.shareTitle", { name: machine.name })}
                      className="rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-accent"
                      onClick={() => setSharingMachineId((prev) => (prev === machine.machineId ? undefined : machine.machineId))}
                    >
                      {t("connection.relayControls.share")}
                    </button>
                  </div>
                  {machine.capabilities.length > 0 ? (
                    <div className="flex flex-wrap gap-1 px-6 pb-1">
                      {machine.capabilities.map((capability) => (
                        <span key={capability} className="rounded bg-accent px-1 text-[10px] text-muted-foreground">
                          {capability}
                        </span>
                      ))}
                    </div>
                  ) : null}
                  {sharingMachineId === machine.machineId ? (
                    <SharePanel machineId={machine.machineId} fetchImpl={fetchImpl} />
                  ) : null}
                </li>
              ))}
              {machines.size === 0 ? (
                <li className="px-2 py-1 text-xs text-muted-foreground">{t("connection.relayControls.noMachines")}</li>
              ) : null}
            </ul>
          </>
        ) : (
          <div className="flex flex-col gap-1 text-xs">
            <p className="font-medium">
              {hasAnyServer
                ? t("connection.relayControls.noServerForWorkspaceTitle")
                : t("connection.relayControls.notOnServerTitle")}
            </p>
            <p className="text-muted-foreground">
              {hasAnyServer
                ? t("connection.relayControls.noServerForWorkspaceBody")
                : t("connection.relayControls.notOnServerBody")}
            </p>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}
