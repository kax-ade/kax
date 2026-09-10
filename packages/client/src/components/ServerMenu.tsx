import { ExternalLink, LogOut, Plus } from "lucide-react";
import { useState } from "react";
import { usePlatform } from "../platform/context.js";
import { reportWorkbenchProblem } from "../workbench/problems.js";
import { useController, useSessionState } from "../react/context.js";
import { t as translate, useT } from "../i18n/index.js";
import { selectRailServer, selectScopeForServer, type JoinedServer } from "../store/context.js";
import { SignInDialog } from "./SignInDialog.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.js";

/**
 * The rail's bottom-left corner: which server you are on, and the way onto another.
 *
 * There is no account in this model. The local workspace needs no identity at all, and a
 * **server** is a relay you have joined - so this corner is where you join one and where you
 * switch between the ones you are on, and the workspace list above it belongs to whichever row
 * is checked here.
 *
 * A server can hold two of your identities (you can join the same relay twice, as two people),
 * so a row names a *membership*: the host on top, who you are on it underneath. Where two rows
 * would read identically, `userId` joins the second line - see `ambiguous` below.
 *
 * Switching is a radio group rather than a list of buttons because that is what it is - one of N,
 * with the current one announced as checked instead of merely coloured. `Join a server...` sits
 * below the separator and is **always** offered, including at zero servers: this corner is the
 * only way in, and a user with no server is exactly the user who needs it. The dashboard link and
 * `Sign out` act on the *active* server only; offering them per row made the menu N x 3 items,
 * and the destructive one sat one keystroke from a row you meant to select.
 */
export function ServerMenu() {
  const t = useT();
  const platform = usePlatform();
  const controller = useController();
  const servers = useSessionState((s) => s.servers);
  const pinnedWorkspaces = useSessionState((s) => s.pinnedWorkspaces);
  const active = useSessionState((s) => s.active);
  const contexts = useSessionState((s) => s.contexts);
  const removeServer = useSessionState((s) => s.removeServer);
  const addServer = useSessionState((s) => s.addServer);
  const ensureContextForServer = useSessionState((s) => s.ensureContextForServer);
  const lastServerId = useSessionState((s) => s.lastServerId);
  const [joining, setJoining] = useState(false);
  /*
    The server this corner is *showing*, and the same one the workspace stack above it lists - which
    on Local is the last one you were on rather than none at all. It used to be
    `selectActiveServer`, which answers `undefined` off a relay context by construction, so stepping
    onto Local blanked the initial to `@`, unchecked every row, and (with the rail) hid the account's
    workspaces entirely. See `selectRailServer` for why identity still uses the other selector.

    `signOut` and the dashboard link act on this server too, so all three follow the row that is
    checked. Acting on the *active* one instead would leave a menu offering `Sign out` for a server
    it is not naming.
  */
  const activeServer = selectRailServer({ servers, active, contexts, lastServerId });

  /**
   * Sign out of the active server.
   *
   * Named for what it now does. `removeServer` used to be a purely local forget; since issue #203 SF
   * it also revokes the account's refresh token on the relay and flags the machine's record, while
   * **keeping** the device keypair - archive grants are sealed to it - this machine's binding, and any
   * running sessions. The row and its pins still leave this client's list, which is the part the user
   * sees.
   */
  async function signOut(serverId: string) {
    await controller.disconnectContext(serverId);
    removeServer(serverId);
    /*
      And the offline cache for this membership, which would otherwise outlive it: a snapshot holds
      the roster, every project path and every session name. Unlike the device keypair - kept on
      purpose, since archive grants are sealed to it - this is a copy of data the relay hands over
      again on the next sign-in, so there is nothing to preserve by keeping it.

      After `removeServer`, so a failed clear cannot leave the row on screen.
    */
    await controller.forgetRelayCache?.(serverId);
  }

  function switchTo(serverId: string): void {
    // Radix fires `onValueChange` for the checked row too, and switching costs a full teardown and
    // redial (`controller.switchContext`), so re-selecting where you already are must be free.
    if (serverId === active.contextId) return;
    const scope = selectScopeForServer({ servers, pinnedWorkspaces }, serverId);
    if (scope) void controller.switchContext(scope);
  }

  function joined(server: JoinedServer): void {
    addServer(server);
    ensureContextForServer(server);
    setJoining(false);
    void controller.switchContext({ contextId: server.serverId });
  }

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            // "servers", not "accounts": the corner switches servers, and there is no account in
            // this model to name. Three unit tests, a rail test and an e2e reach it by this name.
            aria-label={t("connection.serverMenu.triggerAria")}
            title={activeServer
              ? `${relayLabel(activeServer.relayUrl)} · ${activeServer.displayName}`
              : t("connection.serverMenu.triggerTitleNone")}
            className="flex h-9 w-9 items-center justify-center rounded-full bg-background font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            {/* The shown server's initial, so the corner names your account without being opened.
                `@` now means only one thing - nothing joined - rather than doubling as "you are on
                Local", which is what made a hop to this machine look like being signed out. */}
            {activeServer ? initial(activeServer.displayName) : "@"}
          </button>
        </DropdownMenuTrigger>
        {/* `collisionPadding` because this menu is anchored in the *bottom* corner and grows upward
            with every server joined: at Radix's default of 0, three servers put `Sign out`
            flush against the window edge. It also shortens
            `--radix-dropdown-menu-content-available-height`, so the shared content's scroll starts
            a row before the floor rather than at it. */}
        <DropdownMenuContent align="start" side="right" collisionPadding={8} className="w-64">
          {servers.length === 0 ? (
            // A label, not a disabled row: nothing here is unavailable - there is simply nothing
            // joined yet, and the one thing to press is right below the separator.
            <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
              {t("connection.serverMenu.noServers")}
            </DropdownMenuLabel>
          ) : (
            <>
              <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
                {t("connection.serverMenu.serversLabel")}
              </DropdownMenuLabel>
              {/* The shown server, not the active context: on Local the latter matches no row and
                  the group renders with nothing checked, which reads as "no account". `switchTo`
                  still compares against `active.contextId`, so clicking the checked row while on
                  Local is what takes you back to it. */}
              <DropdownMenuRadioGroup value={activeServer?.serverId ?? active.contextId} onValueChange={switchTo}>
                {servers.map((server) => {
                  const host = relayLabel(server.relayUrl);
                  /*
                   * Host and name identify a row - until they don't. You can hold two identities on
                   * one server under the same display name (a personal and a work identity on a
                   * company relay, both under your own name), and then both halves match and the
                   * menu offers two rows that read identically for two different memberships. The
                   * `userId` is what still differs, so it joins the row exactly when it has to:
                   * always shown would put a `u-3f9c...` under every server for a case most users
                   * never hit.
                   */
                  const ambiguous = servers.some((other) => (
                    other.serverId !== server.serverId
                    && other.displayName === server.displayName
                    && relayLabel(other.relayUrl) === host
                  ));
                  const who = ambiguous ? `${server.displayName} · ${server.userId}` : server.displayName;
                  return (
                    <DropdownMenuRadioItem
                      key={server.serverId}
                      value={server.serverId}
                      // Both halves, in the name as well as on screen: with two identities on one
                      // server the host does not identify a row, and with one identity per server
                      // the display name might still be the same person's name twice over.
                      aria-label={t("connection.serverMenu.switchAria", { host, who })}
                    >
                      <span className="min-w-0">
                        {/* Host first, because the row names a server. Who you are on it is the
                            qualifier - which is the other way round from #194, where the row named
                            an account and the host qualified it. */}
                        <span className="block truncate">{host}</span>
                        <span className="block truncate text-xs text-muted-foreground">{t("connection.serverMenu.rowWho", { who })}</span>
                      </span>
                    </DropdownMenuRadioItem>
                  );
                })}
              </DropdownMenuRadioGroup>
            </>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem aria-label={t("connection.serverMenu.joinAria")} onSelect={() => setJoining(true)}>
            <Plus aria-hidden />
            {t("connection.serverMenu.join")}
          </DropdownMenuItem>
          {activeServer ? (
            <>
              <DropdownMenuItem
                aria-label={t("connection.serverMenu.dashboardAria", { host: relayLabel(activeServer.relayUrl) })}
                // Reported rather than dropped: the browser hop is silently ignored in a packaged
                // window unless it goes through the host process (#47).
                onSelect={() => {
                  void Promise.resolve(platform.openExternal(activeServer.relayUrl)).catch(
                    (error: unknown) => {
                      // `translate`, not the hook's `t`: this fires long after render, and the
                      // message should read in whatever language is current when it fails.
                      reportWorkbenchProblem(
                        translate("connection.serverMenu.openFailed", { url: activeServer.relayUrl }),
                        error,
                      );
                    },
                  );
                }}
              >
                <ExternalLink aria-hidden />
                {t("connection.serverMenu.dashboard")}
              </DropdownMenuItem>
              <DropdownMenuItem
                aria-label={t("connection.serverMenu.signOutAria", { host: relayLabel(activeServer.relayUrl) })}
                onSelect={() => { void signOut(activeServer.serverId); }}
              >
                <LogOut aria-hidden />
                {t("connection.serverMenu.signOut")}
              </DropdownMenuItem>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      {/* Outside `DropdownMenu`, not inside the item that opens it: Radix unmounts the menu's
          content when it closes, and a dialog mounted in that subtree would be torn down in the
          same frame it appeared. */}
      {joining ? (
        <SignInDialog
          onClose={() => setJoining(false)}
          onSignedIn={joined}
          // Written down as soon as it exists, before the recovery code is acknowledged. See
          // SignInDialog for why that ordering is the difference between a joined server and a
          // locked-out one.
          onPersist={(server) => {
            addServer(server);
            ensureContextForServer(server);
          }}
        />
      ) : null}
    </>
  );
}

function relayLabel(relayUrl: string): string {
  try {
    return new URL(relayUrl).host;
  } catch {
    return relayUrl;
  }
}

function initial(displayName: string): string {
  return (displayName.trim()[0] ?? "@").toUpperCase();
}
