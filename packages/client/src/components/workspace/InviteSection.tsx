import { useEffect, useRef, useState } from "react";
import type { RedeemableRole, WorkspaceInviteResponse } from "@cadre/protocol";
import { useController, useSessionState } from "../../react/context.js";
import { selectActiveRelayUrl } from "../../store/context.js";
import { workspaceInviteLink } from "../../relay/invite.js";
import { Button } from "../ui/button.js";
// Only for the outage tooltip: the rest of this surface is not translated yet, and that shared
// sentence has to read the same here as it does on every other control an outage disables.
import { useT } from "../../i18n/index.js";
import { RELAY_OFFLINE_TOOLTIP, useRelayOffline } from "../relayOffline.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.js";
import { CopyField } from "./CopyField.js";
import { describeWorkspaceWriteError } from "./errors.js";
import { expiresInWords } from "./expiry.js";
import type { ActiveWorkspace } from "../../store/context.js";

/** The roles an invite may carry: `RedeemableRole`, in descending authority. */
const ROLES: RedeemableRole[] = ["admin", "member", "viewer"];

/**
 * Where a workspace invite comes from - the page that closes the gap this whole change is about.
 *
 * The relay has minted these since Phase 3R (`POST /workspaces/:id/invites`, single-use, 15 minutes)
 * and nothing in the GUI called it, so a workspace could be joined by invite and never invited to.
 *
 * ## Both the code and the link, deliberately
 *
 * The **code** is what fits in a chat message and what the Join box has always taken. The **link**
 * is `cadre://join?code=&relay=`, which carries the one thing the code cannot - *which server it is
 * good on* - and is therefore what lets `parseWorkspaceInvite` refuse a redemption on the wrong
 * relay rather than reporting the resulting failure as a bad code. Offering only the link would
 * break every reader whose chat client does not linkify a custom scheme; offering only the code
 * throws the server away. So: both, each with its own copy button.
 *
 * The code is shown **once**, when it is created, and is not stored: it is single-use, so a page
 * that listed old codes would be listing dead ones. Creating another is a button press.
 */
export function InviteSection({
  workspace,
  canManage,
}: {
  workspace: ActiveWorkspace;
  canManage: boolean;
}) {
  const controller = useController();
  const relayUrl = useSessionState(selectActiveRelayUrl);
  const [role, setRole] = useState<RedeemableRole>("member");
  const [invite, setInvite] = useState<WorkspaceInviteResponse>();
  const [busy, setBusy] = useState(false);
  const t = useT();
  // Minting an invite is a relay call (`relay/invite.ts`), so an outage refuses it.
  const relayOffline = useRelayOffline();
  const [error, setError] = useState<string>();
  const generation = useRef(0);

  useEffect(() => {
    generation.current += 1;
    setInvite(undefined);
    setError(undefined);
    setBusy(false);
  }, [workspace.workspaceId]);

  async function create(): Promise<void> {
    if (!workspace.workspaceId) return;
    const mine = ++generation.current;
    setBusy(true);
    setError(undefined);
    try {
      const next = await controller.createWorkspaceInvite(workspace.workspaceId, role);
      if (generation.current === mine) setInvite(next);
    } catch (err) {
      if (generation.current === mine) setError(describeWorkspaceWriteError(err));
    } finally {
      if (generation.current === mine) setBusy(false);
    }
  }

  if (!workspace.workspaceId) {
    return <p className="text-sm text-muted-foreground">Pick a workspace to invite someone to it.</p>;
  }

  return (
    <div className="grid gap-4">
      <div className="grid gap-1">
        <h3 className="text-sm font-medium">Invite someone to {workspace.name}</h3>
        {/*
          "Paste", never "open" or "click": no `cadre:` URL scheme is registered with the OS (#138),
          so opening the link does not reach CADRE, and a teammate told to open it is stuck with
          nothing to act on. Pasting it into the rail's + -> Join box is the path that works, and the
          one sentence here that says where that box is saves them hunting for it.
        */}
        <p className="text-xs text-muted-foreground">
          Send them the link or the code. Once they have signed in to this server, they paste it
          into <span className="font-medium">+ &rarr; Join</span> on the left rail and land in this
          workspace.
        </p>
      </div>

      <div className="grid gap-2">
        <label className="text-xs font-medium" htmlFor="workspace-invite-role">
          Role
        </label>
        <Select value={role} disabled={!canManage || relayOffline} onValueChange={(next) => setRole(next as RedeemableRole)}>
          <SelectTrigger
            id="workspace-invite-role"
            className="w-40 disabled:opacity-60"
            aria-label="invite role"
            title={relayOffline ? t(RELAY_OFFLINE_TOOLTIP) : undefined}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {ROLES.map((candidate) => (
              <SelectItem key={candidate} value={candidate}>
                {candidate}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {/* `owner` is absent rather than disabled: it is not a role an invite may carry at all (the
            relay answers 400), and a greyed-out entry would read as "ask someone with more
            authority" instead of "this is not a thing". See `RedeemableRole`. */}
        <p className="text-xs text-muted-foreground">
          A workspace has one owner, so an invite cannot grant it.
        </p>
      </div>

      <div>
        <Button
          type="button"
          aria-label="create invite"
          disabled={busy || !canManage || relayOffline}
          /*
            The role refusal outranks the outage: it is the one that will still be true when the
            relay comes back, so it is the more useful thing to have read.
          */
          title={
            !canManage
              ? "Only the workspace owner and admins can invite people."
              : relayOffline ? t(RELAY_OFFLINE_TOOLTIP) : undefined
          }
          onClick={() => void create()}
        >
          {invite ? "Create another invite" : "Create invite"}
        </Button>
      </div>

      {canManage ? null : (
        <p className="text-xs text-muted-foreground">
          Only the workspace owner and admins can invite people. Ask one of them for a link.
        </p>
      )}
      {error ? (
        <p role="alert" aria-label="invite error" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}

      {invite ? (
        <div aria-label="invite" className="grid gap-3 rounded-md bg-background p-3">
          <CopyField label="invite code" value={invite.code} />
          {/*
            Without a relay url there is no link to build - a context whose server was left keeps
            the context but not always the address. The code alone still works on the server the
            recipient is already on, so the code is shown and the link is simply absent.
          */}
          {relayUrl ? <CopyField label="invite link" value={workspaceInviteLink(relayUrl, invite.code)} /> : null}
          <p className="text-xs text-muted-foreground" title={invite.expiresAt}>
            {invite.role} &middot; single use &middot; {expiresInWords(invite.expiresAt, Date.now())}
          </p>
        </div>
      ) : null}
    </div>
  );
}
