import type { OrgWorkspaceNode, PublicWorkspaceSummary, WorkspaceInvitationInfo } from "@cadre/protocol";
import type { WorkspaceTrustMode } from "@cadre/protocol";
import { useEffect, useState } from "react";
import { useController, useSessionState } from "../react/context.js";
import { useT } from "../i18n/index.js";
import { selectRailServer, type JoinedServer } from "../store/context.js";
import { classifyWorkspaceSecret, parseWorkspaceInvite } from "../relay/invite.js";
import { useEnrolThisMachine } from "../daemon/useEnrolThisMachine.js";
import { Button } from "./ui/button.js";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { Input } from "./ui/input.js";
import { Label } from "./ui/label.js";
import { SignInDialog } from "./SignInDialog.js";
import { FOCUS_RING } from "./ui/focus.js";
import { Loader2 } from "lucide-react";

/**
 * The rail's `+`: create a workspace on the server you are on, or join one with an invite code.
 *
 * It used to be two panes - every server and its workspaces on the left, create/join on the right -
 * and the left pane is gone. Server selection is the corner's job now, and the rail above already
 * lists the active server's workspaces, so the pane was a third place answering "which server am I
 * on" and the only one of the three that could disagree with the other two.
 *
 * The Pin toggles went with it. Pins are no longer what the rail lists (it lists what the server
 * says you have); they are the fallback it falls back to while a server is not connected, which is
 * bookkeeping rather than something to ask a user to curate.
 *
 * With no server this is a dead end, so it says so in one line and offers the way out - the same
 * join flow the corner opens, arrived at from the button someone pressed expecting a workspace.
 */
export function WorkspaceDialog({ onClose }: { onClose: () => void }) {
  const t = useT();
  const servers = useSessionState((s) => s.servers);
  const active = useSessionState((s) => s.active);
  const contexts = useSessionState((s) => s.contexts);
  const addServer = useSessionState((s) => s.addServer);
  const ensureContextForServer = useSessionState((s) => s.ensureContextForServer);
  const lastServerId = useSessionState((s) => s.lastServerId);
  const controller = useController();
  const [joiningServer, setJoiningServer] = useState(false);

  // The server the rail is showing, by the same selector the rail and the corner use - so `+` acts
  // on the server whose workspaces are on screen. It used to be `selectActiveServer`, which made
  // this dialog report "no server" whenever the window was on Local, beside a stack that was
  // listing one.
  const target = selectRailServer({ servers, active, contexts, lastServerId });

  function joinedServer(server: JoinedServer): void {
    addServer(server);
    ensureContextForServer(server);
    setJoiningServer(false);
    void controller.switchContext({ contextId: server.serverId });
  }

  if (joiningServer) {
    return (
      <SignInDialog
        onClose={() => setJoiningServer(false)}
        onSignedIn={joinedServer}
        // Written down as soon as it exists, before the recovery code is acknowledged. See
        // SignInDialog for why that ordering is the difference between a joined server and a
        // locked-out one.
        onPersist={(server) => {
          addServer(server);
          ensureContextForServer(server);
        }}
      />
    );
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      {/* No `aria-label`: Radix points `aria-labelledby` at the `DialogTitle`, which wins over one,
          so the old `aria-label="workspaces"` here named nothing and merely disagreed with the
          heading a screen reader actually announced. */}
      <DialogContent className="max-h-[90vh] gap-0 overflow-hidden p-0 sm:max-w-md">
        <DialogHeader className="border-b border-divider px-5 py-4">
          <DialogTitle>{t("project.workspaceDialog.title")}</DialogTitle>
          {target ? (
            // Which server this lands on, said once, where the action is: the corner names it too,
            // but the corner is not on screen while a modal is.
            <p className="text-xs text-muted-foreground">{t("project.workspaceDialog.onHost", { host: hostOf(target.relayUrl) })}</p>
          ) : null}
        </DialogHeader>

        {target ? (
          <CreateJoinTabs server={target} onDone={onClose} />
        ) : (
          <div className="grid justify-items-center gap-3 p-8 text-center">
            <p className="max-w-xs text-sm text-muted-foreground">
              {t("project.workspaceDialog.noServer")}
            </p>
            <Button type="button" onClick={() => setJoiningServer(true)}>
              {t("project.workspaceDialog.joinServerCta")}
            </Button>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function CreateJoinTabs({
  server,
  onDone,
}: {
  server: JoinedServer;
  onDone: () => void;
}) {
  const t = useT();
  const controller = useController();
  /*
    The other thing the Join box can be given (#51). A member cannot mint an invite *or* an auth key,
    so what an admin actually hands them is a workspace auth key - and redeeming one with the member's
    own user token both enrols their machine and joins them to the workspace, which is the relay's
    designed onboarding path. Accepting it here is what makes "join a workspace and click your own
    machine" a single paste for someone who manages nothing.
  */
  const enrolment = useEnrolThisMachine({ label: "This machine" });
  const pinWorkspace = useSessionState((s) => s.pinWorkspace);
  // The roster the server says you have, which is also what the rail lists. `undefined` while the
  // server is not connected - see `duplicateOf` for what that costs.
  const roster = useSessionState((s) => s.contexts.get(s.active.contextId)?.org?.workspaces);
  const [tab, setTab] = useState<"create" | "join">("create");
  const [name, setName] = useState("");
  const [trustMode, setTrustMode] = useState<WorkspaceTrustMode>("trusted");
  const [inviteCode, setInviteCode] = useState("");
  const [trustedConsent, setTrustedConsent] = useState(false);
  const [needsTrustedConsent, setNeedsTrustedConsent] = useState(false);
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);
  const [invitations, setInvitations] = useState<WorkspaceInvitationInfo[]>([]);
  const [publicWorkspaces, setPublicWorkspaces] = useState<PublicWorkspaceSummary[]>([]);
  const [requestedIds, setRequestedIds] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    setInvitations([]);
    setPublicWorkspaces([]);
    setRequestedIds(new Set());
    if (tab !== "join") return;
    let cancelled = false;
    void (async () => {
      try {
        const list = await controller.listMyInvitations?.(server.serverId);
        if (!cancelled && list) setInvitations(list);
      } catch {
        // Older relays or disconnected contexts may not serve /invitations; keep code join usable.
      }
      try {
        const pub = await controller.listPublicWorkspaces?.(server.serverId);
        if (!cancelled && pub) setPublicWorkspaces(pub);
      } catch {
        // Public workspaces are opt-in and may be unavailable; ignore cleanly.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [tab, server.serverId, controller]);

  const memberWorkspaceIds = new Set((roster ?? []).map((w) => w.workspaceId));
  const joinablePublicWorkspaces = publicWorkspaces.filter((w) => !memberWorkspaceIds.has(w.workspaceId));

  /**
   * Runs one create/join/enrol and closes the dialog after it.
   *
   * It used to be able to *not* close, for the auth-key paste whose restart could not be taken: the
   * machine was on the relay and still offline, and the banner saying so had to survive long enough
   * to be read. The daemon reconciles `bindings/` while it runs, so a successful paste has nothing
   * left to explain and the dialog closes on every success again.
   */
  async function run(work: () => Promise<void>): Promise<void> {
    setBusy(true);
    setProblem("");
    try {
      /*
       * Switch first, and **await** it.
       *
       * `controller.createWorkspace` and `joinWorkspace` act on the *active* context, not on
       * anything this dialog passes them. The target *is* the active server now, so this is no
       * longer about landing on the right one - it is about the context being dialled: `+` is
       * reachable on a server whose connection is down (that is what the rail's pin fallback is
       * for), and a create issued into a dead pool fails with a transport error rather than
       * connecting. The store makes a repeat switch cheap, so doing it unconditionally here is
       * simpler than tracking whether the earlier one landed.
       */
      await controller.switchContext({ contextId: server.serverId });
      await work();
      onDone();
    } catch (err) {
      setProblem(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const clash = duplicateOf(name, roster);

  return (
    <div className="overflow-y-auto p-5">
      <div
        className="mb-4 flex gap-1 rounded-md bg-muted p-1"
        role="tablist"
        aria-label={t("project.workspaceDialog.tabsAria")}
        onKeyDown={(event) => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight" && event.key !== "Home" && event.key !== "End") {
            return;
          }
          const tabs = Array.from(
            event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]:not([disabled])'),
          );
          if (tabs.length === 0) return;
          const current = tabs.indexOf(event.target as HTMLButtonElement);
          const next =
            event.key === "Home"
              ? 0
              : event.key === "End"
                ? tabs.length - 1
                : event.key === "ArrowRight"
                  ? (current + 1 + tabs.length) % tabs.length
                  : (current - 1 + tabs.length) % tabs.length;
          event.preventDefault();
          tabs[next]?.focus();
          tabs[next]?.click();
        }}
      >
        <TabButton
          id="workspace-tab-create"
          controls="workspace-tabpanel-create"
          selected={tab === "create"}
          onClick={() => setTab("create")}
        >
          {t("project.workspaceDialog.createTab")}
        </TabButton>
        <TabButton
          id="workspace-tab-join"
          controls="workspace-tabpanel-join"
          selected={tab === "join"}
          onClick={() => setTab("join")}
        >
          {t("project.workspaceDialog.joinTab")}
        </TabButton>
      </div>

      {tab === "create" ? (
        <form
          id="workspace-tabpanel-create"
          role="tabpanel"
          aria-labelledby="workspace-tab-create"
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            // Checked here as well as on the button: a form whose submit button is disabled can
            // still reach this handler, and the guard has to hold on every path into `create`.
            if (clash) return;
            void run(async () => {
              const workspace = await controller.createWorkspace(name.trim(), trustMode);
              // Still pinned, though nothing shows a pin any more: this is what the rail lists
              // while the server is not connected, so a workspace created and never pinned would
              // vanish from the rail the moment the connection dropped.
              pinWorkspace({ serverId: server.serverId, workspaceId: workspace.workspaceId, name: workspace.name });
            });
          }}
        >
          <div className="grid gap-2">
            <Label htmlFor="workspace-name">{t("project.workspaceDialog.nameLabel")}</Label>
            <Input
              id="workspace-name"
              aria-label={t("project.workspaceDialog.nameAria")}
              value={name}
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <fieldset className="grid gap-1.5" aria-label={t("project.workspaceDialog.trustAria")}>
            <legend className="mb-1 text-sm font-medium">{t("project.workspaceDialog.trustLabel")}</legend>
            <label className="flex items-start gap-2 text-sm">
              <input
                type="radio"
                name="workspace-trust"
                value="trusted"
                className="mt-1"
                checked={trustMode === "trusted"}
                onChange={() => setTrustMode("trusted")}
              />
              <span>
                {t("project.workspaceDialog.trustTrusted")}
                <span className="block text-xs text-muted-foreground">
                  {t("project.workspaceDialog.trustTrustedHint")}
                </span>
              </span>
            </label>
            <label className="flex items-start gap-2 text-sm">
              <input
                type="radio"
                name="workspace-trust"
                value="private"
                className="mt-1"
                checked={trustMode === "private"}
                onChange={() => setTrustMode("private")}
              />
              <span>
                {t("project.workspaceDialog.trustPrivate")}
                <span className="block text-xs text-muted-foreground">
                  {t("project.workspaceDialog.trustPrivateHint")}
                </span>
              </span>
            </label>
          </fieldset>
          {clash ? (
            // Said while typing rather than after Create is pressed: the point is to stop the
            // duplicate being made, and a message that arrives afterwards has not done that.
            <p className="text-xs text-destructive" role="alert">
              {t("project.workspaceDialog.duplicateName", { name: clash.name })}
            </p>
          ) : null}
          {problem ? <p role="alert" className="text-xs text-destructive">{problem}</p> : null}
          <Button type="submit" disabled={busy || !name.trim() || clash !== undefined} aria-busy={busy}>
            {busy ? <Loader2 className="animate-spin" aria-hidden /> : null}
            {t("project.workspaceDialog.createCta")}
          </Button>
        </form>
      ) : (
        <div
          id="workspace-tabpanel-join"
          role="tabpanel"
          aria-labelledby="workspace-tab-join"
          className="grid gap-4"
        >
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            /*
             * The box takes a code **or** the `cadre://join` link the invite page hands out, because
             * the app generates that link and had no way to accept it: pasting one submitted the
             * whole url as a code and the relay refused it with nothing that explained why.
             *
             * A link naming a *different* relay is refused rather than redeemed. The code would be
             * sent to the server this dialog is on, where it is not valid, and the resulting failure
             * would read as "bad code" when the real answer is "wrong server".
             */
            const parsed = parseWorkspaceInvite(inviteCode);
            if ("problem" in parsed) {
              setProblem(parsed.problem);
              return;
            }
            if (parsed.relayUrl && parsed.relayUrl !== server.relayUrl) {
              setProblem(`That invite is for ${parsed.relayUrl}. Join that server first.`);
              return;
            }
            /*
             * Two kinds of secret, one box - and whether a second call is tried at all turns on
             * whether *anything* identified this one, not on which kind it looks like.
             *
             * A `cadre://join` link says which it carries in its parameter, and `parsed.kind` brings
             * that claim here. Nothing to guess, so nothing to fall back to: trying the other call
             * anyway would hand a workspace **bearer key** to the invite-redeem endpoint on the way to
             * reporting a failure the first call had already explained.
             *
             * A bare paste claims nothing, so `classifyWorkspaceSecret` guesses. **A definite guess is
             * treated exactly like a link's claim**, and that is a deliberate narrowing of what this
             * used to do: the two formats do not overlap - an invite code is exactly 10 characters of
             * base32 and an auth key is 43 of base64url, by `invite.ts`'s own documentation - so a
             * string the guess calls an `authKey` *cannot* be an invite code, and vice versa. The
             * fallback could therefore only ever fire when the first call failed for an unrelated
             * reason (expired, network, wrong workspace), and its whole effect was to post the secret
             * to a second endpoint that could not use it, where it lands in that endpoint's request
             * logs. Same relay and same operator, so low severity - and it bought nothing, in either
             * direction.
             *
             * `"unknown"` still tries both, and that is the part not being narrowed. This file's
             * standing rule is that relay-minted secrets are opaque and a client validating their shape
             * starts refusing ones the relay accepts; nothing here *refuses* a shape. A paste that
             * matches neither format is still sent to both endpoints, and only both failing is
             * reported - so a format the relay adds tomorrow keeps working. The message kept is the one
             * from the likelier shape, because that is the one whose failure is informative.
             */
            const secret = parsed.code;
            const joinWorkspace = () => controller.joinWorkspace(secret).then(() => undefined);
            const enrolWithKey = async (): Promise<void> => {
              const outcome = await enrolment.enrol({ authKey: secret, trustRelay: trustedConsent });
              // The CLI's own sentence, carried back on the call rather than read out of the hook's
              // state - which this tick has not seen yet. It names the owner-or-admin gate, which is
              // the difference between "ask an admin for a key" and "that key is wrong".
              if (outcome === null) throw new Error("This app cannot add a machine on this platform.");
              if ("problem" in outcome) {
                if (outcome.problem.includes("--trust-relay") || outcome.problem.includes("trusted workspace requires consent")) {
                  setNeedsTrustedConsent(true);
                }
                throw new Error(outcome.problem);
              }
              setNeedsTrustedConsent(false);
            };
            const shape = parsed.kind ?? classifyWorkspaceSecret(secret);
            if (shape !== "unknown") {
              void run(shape === "authKey" ? enrolWithKey : joinWorkspace);
              return;
            }
            void run(async () => {
              try {
                await joinWorkspace();
              } catch (firstError) {
                try {
                  await enrolWithKey();
                } catch {
                  // The first failure, deliberately: it is the one about the call this paste was most
                  // likely meant for, and reporting the fallback's would explain a call the user never
                  // asked for.
                  throw firstError;
                }
              }
            });
          }}
        >
          <div className="grid gap-2">
            <Label htmlFor="workspace-invite">{t("project.workspaceDialog.inviteLabel")}</Label>
            <Input
              id="workspace-invite"
              aria-label={t("project.workspaceDialog.inviteAria")}
              value={inviteCode}
              onChange={(event) => {
                setInviteCode(event.target.value);
                setNeedsTrustedConsent(false);
                setTrustedConsent(false);
              }}
            />
            <p className="text-xs text-muted-foreground">
              {t("project.workspaceDialog.inviteHint")}
            </p>
          </div>
          {needsTrustedConsent ? (
            <label className="flex items-start gap-2 rounded-md border border-border bg-muted/30 p-2 text-xs">
              <input
                type="checkbox"
                className="mt-0.5"
                checked={trustedConsent}
                onChange={(event) => setTrustedConsent(event.target.checked)}
              />
              <span>{t("project.workspaceDialog.trustedConsentLabel")}</span>
            </label>
          ) : null}
          {problem ? <p role="alert" className="text-xs text-destructive">{problem}</p> : null}
          <Button
            type="submit"
            disabled={busy || !inviteCode.trim() || (needsTrustedConsent && !trustedConsent)}
            aria-busy={busy}
          >
            {busy ? <Loader2 className="animate-spin" aria-hidden /> : null}
            {t("project.workspaceDialog.joinCta")}
          </Button>
        </form>

        {invitations.length > 0 ? (
          <div className="grid gap-2 border-t border-divider pt-3" aria-label={t("project.workspaceDialog.pendingInvitationsHeading")}>
            <h3 className="text-xs font-medium text-muted-foreground">
              {t("project.workspaceDialog.pendingInvitationsHeading")}
            </h3>
            <ul className="grid gap-2">
              {invitations.map((inv) => (
                <li key={inv.id} className="flex items-center justify-between gap-2 rounded-md border border-divider p-2.5">
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium">{inv.workspaceName}</div>
                    <div className="truncate text-xs text-muted-foreground">
                      {t("project.workspaceDialog.invitationMeta", {
                        role: inv.role,
                        inviter: inv.invitedByDisplayName || inv.invitedByUserId,
                      })}
                    </div>
                  </div>
                  <div className="flex shrink-0 gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      disabled={busy}
                      onClick={() => {
                        void run(async () => {
                          await controller.acceptWorkspaceInvitation?.(inv.id);
                        });
                      }}
                    >
                      {t("project.workspaceDialog.acceptInvitation")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => {
                        setBusy(true);
                        setProblem("");
                        void (async () => {
                          try {
                            await controller.switchContext({ contextId: server.serverId });
                            await controller.declineWorkspaceInvitation?.(inv.id);
                            setInvitations((prev) => prev.filter((item) => item.id !== inv.id));
                          } catch (err) {
                            setProblem(err instanceof Error ? err.message : String(err));
                          } finally {
                            setBusy(false);
                          }
                        })();
                      }}
                    >
                      {t("project.workspaceDialog.declineInvitation")}
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {joinablePublicWorkspaces.length > 0 ? (
          <div className="grid gap-2 border-t border-divider pt-3" aria-label={t("project.workspaceDialog.publicWorkspacesHeading")}>
            <h3 className="text-xs font-medium text-muted-foreground">
              {t("project.workspaceDialog.publicWorkspacesHeading")}
            </h3>
            <ul className="grid gap-2">
              {joinablePublicWorkspaces.map((ws) => {
                const alreadyRequested = requestedIds.has(ws.workspaceId);
                return (
                  <li key={ws.workspaceId} className="flex items-center justify-between gap-2 rounded-md border border-divider p-2.5">
                    <div className="min-w-0">
                      <div className="truncate text-sm font-medium">{ws.name}</div>
                      {ws.description ? (
                        <div className="truncate text-xs text-muted-foreground">{ws.description}</div>
                      ) : null}
                      <div className="text-xs text-muted-foreground">
                        {ws.memberCount === 1
                          ? t("project.workspaceDialog.memberCountOne")
                          : t("project.workspaceDialog.memberCount", { count: ws.memberCount })}
                      </div>
                    </div>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={busy || alreadyRequested}
                      onClick={() => {
                        setBusy(true);
                        setProblem("");
                        void (async () => {
                          try {
                            await controller.switchContext({ contextId: server.serverId });
                            await controller.createWorkspaceJoinRequest?.(ws.workspaceId);
                            setRequestedIds((prev) => new Set(prev).add(ws.workspaceId));
                          } catch (err) {
                            setProblem(err instanceof Error ? err.message : String(err));
                          } finally {
                            setBusy(false);
                          }
                        })();
                      }}
                    >
                      {alreadyRequested
                        ? t("project.workspaceDialog.requested")
                        : t("project.workspaceDialog.requestToJoin")}
                    </Button>
                  </li>
                );
              })}
            </ul>
          </div>
        ) : null}
        </div>
      )}
    </div>
  );
}

/**
 * The workspace this name would duplicate, or `undefined` if the name is free.
 *
 * Matched on a *normalized* name - trimmed, inner runs of whitespace collapsed, lower-cased -
 * because the name is a label people read off a rail, and "Acme", "acme" and "Acme  " are the same
 * label to everyone but a string comparison. The workspace found is returned rather than a boolean
 * so the message can quote the existing spelling, which is the part that tells someone whether they
 * already made this or are about to collide with a colleague.
 *
 * **This is a client-side guard, not an invariant.** It can only see what this client knows:
 *
 * - While the server is not connected there is no roster (`undefined`), so nothing is refused. The
 *   pin fallback the rail uses carries ids, not names, so it cannot stand in here.
 * - Two people creating the same name at once both pass, because neither has the other's write yet.
 *
 * The relay is the only place that can actually make the name unique, and it does not enforce that
 * today. Until it does, this stops the case that actually happens - one person adding a workspace
 * they already have - and does not pretend to stop the rest.
 */
function duplicateOf(
  name: string,
  roster: readonly OrgWorkspaceNode[] | undefined,
): OrgWorkspaceNode | undefined {
  const wanted = normalizeName(name);
  if (wanted === "" || !roster) return undefined;
  return roster.find((workspace) => normalizeName(workspace.name) === wanted);
}

/*
 * What the rail would show, reduced to what a reader could tell apart.
 *
 * NFC first, because the same letter has more than one spelling: `Café` typed on a Mac arrives
 * decomposed (`Cafe` + a combining acute) and matches nothing a Windows keyboard produced, though
 * the two are the same five glyphs on the rail. Then the characters with no glyph at all - a
 * zero-width space pasted in from a web page splits `Acme` into something that renders identically
 * and compares differently, which is the cheapest way there is to walk past this guard. Both found
 * in review.
 *
 * Not a security boundary and not trying to be one: a determined homoglyph (Cyrillic `Аcme`)
 * still passes, and only the relay can make a name actually unique. This is about the confusion an
 * ordinary paste produces by accident.
 */
function normalizeName(name: string): string {
  return name
    .normalize("NFC")
    .replace(/[\u200b-\u200d\u2060\ufeff]/g, "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function TabButton({
  id,
  controls,
  selected,
  onClick,
  children,
}: {
  id: string;
  controls: string;
  selected: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      id={id}
      type="button"
      role="tab"
      aria-selected={selected}
      aria-controls={controls}
      tabIndex={selected ? 0 : -1}
      onClick={onClick}
      className={`flex-1 rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${FOCUS_RING} ${
        selected ? "bg-background text-foreground shadow-sm" : "text-muted-foreground hover:text-foreground"
      }`}
    >
      {children}
    </button>
  );
}

function hostOf(relayUrl: string): string {
  try {
    return new URL(relayUrl).host;
  } catch {
    return relayUrl;
  }
}
