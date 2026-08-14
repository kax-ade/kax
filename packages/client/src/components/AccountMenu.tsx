import { ExternalLink, LogOut } from "lucide-react";
import { usePlatform } from "../platform/context.js";
import { reportWorkbenchProblem } from "../workbench/problems.js";
import { useController, useSessionState } from "../react/context.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.js";

export function AccountMenu() {
  const platform = usePlatform();
  const controller = useController();
  const relayAccounts = useSessionState((s) => s.relayAccounts);
  const removeRelayAccount = useSessionState((s) => s.removeRelayAccount);

  async function signOut(relayUrl: string) {
    await controller.disconnectContext(relayUrl);
    removeRelayAccount(relayUrl);
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label="accounts"
          className="flex h-9 w-9 items-center justify-center rounded-full border border-border bg-background font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          @
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="right" className="w-64">
        {relayAccounts.length === 0 ? (
          <DropdownMenuItem disabled>No relay accounts</DropdownMenuItem>
        ) : null}
        {relayAccounts.map((account, index) => {
          const host = relayLabel(account.relayUrl);
          return (
            <div key={account.relayUrl}>
              {index > 0 ? <DropdownMenuSeparator /> : null}
              <DropdownMenuLabel>
                <span className="block truncate">{account.displayName}</span>
                <span className="block truncate text-xs font-normal text-muted-foreground">{host}</span>
              </DropdownMenuLabel>
              <DropdownMenuItem
                aria-label={`open web dashboard ${host}`}
                // Reported rather than dropped: the browser hop is silently ignored in a packaged
                // window unless it goes through the host process (#47).
                onSelect={() => {
                  void Promise.resolve(platform.openExternal(account.relayUrl)).catch(
                    (error: unknown) => {
                      reportWorkbenchProblem(`Could not open ${account.relayUrl}`, error);
                    },
                  );
                }}
              >
                <ExternalLink aria-hidden />
                Open web dashboard
              </DropdownMenuItem>
              <DropdownMenuItem
                aria-label={`sign out ${host}`}
                onSelect={() => { void signOut(account.relayUrl); }}
              >
                <LogOut aria-hidden />
                Sign out
              </DropdownMenuItem>
            </div>
          );
        })}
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
