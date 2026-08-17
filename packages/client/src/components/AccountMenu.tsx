import { ExternalLink, LogOut } from "lucide-react";
import { usePlatform } from "../platform/context.js";
import { reportWorkbenchProblem } from "../workbench/problems.js";
import { useController, useSessionState } from "../react/context.js";
import { selectActiveRelayAccount, selectScopeForAccount } from "../store/context.js";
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
 * The rail's bottom-left corner: who you are, and every other account you could be (#194).
 *
 * The account model is flat. A user holds several accounts, each one bound to a single server, and
 * joining a new server means creating a new account there - so a server can hold more than one of
 * your accounts, and the menu has to keep two of them on the same host tellable apart. That is why
 * the rows are radio items keyed by `accountId` and labelled with the display name *and* the host:
 * the host alone is ambiguous, and it is exactly the case the old relay-keyed store could not
 * represent at all.
 *
 * Switching is a radio group rather than a list of buttons because that is what it is - one of N,
 * with the current one announced as checked instead of merely coloured. Sign-out and the dashboard
 * link sit below a separator and act on the *active* account only; offering them per row made the
 * menu N x 3 items, and the destructive one sat one keystroke from a row you meant to select.
 */
export function AccountMenu() {
  const platform = usePlatform();
  const controller = useController();
  const relayAccounts = useSessionState((s) => s.relayAccounts);
  const pinnedWorkspaces = useSessionState((s) => s.pinnedWorkspaces);
  const active = useSessionState((s) => s.active);
  const contexts = useSessionState((s) => s.contexts);
  const removeRelayAccount = useSessionState((s) => s.removeRelayAccount);
  // The same selector every other relay control uses, `contexts` included: "the active account" has
  // to mean the account behind the active *context*, or the corner would claim an identity while the
  // rest of the shell was showing the local daemon.
  const activeAccount = selectActiveRelayAccount({ relayAccounts, active, contexts });

  async function signOut(accountId: string) {
    await controller.disconnectContext(accountId);
    removeRelayAccount(accountId);
  }

  function switchTo(accountId: string): void {
    // Radix fires `onValueChange` for the checked row too, and switching costs a full teardown and
    // redial (`controller.switchContext`), so re-selecting where you already are must be free.
    if (accountId === active.contextId) return;
    const scope = selectScopeForAccount({ relayAccounts, pinnedWorkspaces }, accountId);
    if (scope) void controller.switchContext(scope);
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          // Unchanged even though the button now means "switch account": it is the accessible name
          // three unit tests and an e2e reach the corner by, and "accounts" still describes what
          // the menu is about.
          aria-label="accounts"
          title={activeAccount
            ? `${activeAccount.displayName} · ${relayLabel(activeAccount.relayUrl)}`
            : "Accounts"}
          className="flex h-9 w-9 items-center justify-center rounded-full bg-background font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {/* The active account's initial, so the corner names who you are without being opened.
              `@` is the local context's answer: signed in somewhere, but not *as* anyone here. */}
          {activeAccount ? initial(activeAccount.displayName) : "@"}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="right" className="w-64">
        {relayAccounts.length === 0 ? (
          <DropdownMenuItem disabled>No relay accounts</DropdownMenuItem>
        ) : (
          <>
            <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
              Accounts
            </DropdownMenuLabel>
            <DropdownMenuRadioGroup value={active.contextId} onValueChange={switchTo}>
              {relayAccounts.map((account) => {
                const host = relayLabel(account.relayUrl);
                /*
                 * Name and host identify a row - until they don't. Two accounts on one server can
                 * carry the same display name (a personal and a work account on a company relay,
                 * both under the holder's own name), and then both halves match and the menu offers
                 * two rows that read identically for two different identities. The `userId` is what
                 * still differs, so it joins the row exactly when it has to: always shown would put
                 * a `u-3f9c…` under every account for a case most users never hit.
                 */
                const ambiguous = relayAccounts.some((other) => (
                  other.accountId !== account.accountId
                  && other.displayName === account.displayName
                  && relayLabel(other.relayUrl) === host
                ));
                const detail = ambiguous ? `${host} · ${account.userId}` : host;
                return (
                  <DropdownMenuRadioItem
                    key={account.accountId}
                    value={account.accountId}
                    // Both halves, in the name as well as on screen: with two accounts on one
                    // server the host does not identify a row, and with one account per server the
                    // display name might still be the same person's name twice over.
                    aria-label={`switch to ${account.displayName} (${detail})`}
                  >
                    <span className="min-w-0">
                      <span className="block truncate">{account.displayName}</span>
                      <span className="block truncate text-xs text-muted-foreground">{detail}</span>
                    </span>
                  </DropdownMenuRadioItem>
                );
              })}
            </DropdownMenuRadioGroup>
          </>
        )}
        {activeAccount ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              aria-label={`open web dashboard ${relayLabel(activeAccount.relayUrl)}`}
              // Reported rather than dropped: the browser hop is silently ignored in a packaged
              // window unless it goes through the host process (#47).
              onSelect={() => {
                void Promise.resolve(platform.openExternal(activeAccount.relayUrl)).catch(
                  (error: unknown) => {
                    reportWorkbenchProblem(`Could not open ${activeAccount.relayUrl}`, error);
                  },
                );
              }}
            >
              <ExternalLink aria-hidden />
              Open web dashboard
            </DropdownMenuItem>
            <DropdownMenuItem
              aria-label={`sign out ${relayLabel(activeAccount.relayUrl)}`}
              onSelect={() => { void signOut(activeAccount.accountId); }}
            >
              <LogOut aria-hidden />
              Sign out
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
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
