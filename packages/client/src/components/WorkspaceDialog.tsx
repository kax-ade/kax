import type { OrgWorkspaceNode } from "@cadre/protocol";
import { useState } from "react";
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
        <DialogHeader className="border-b border-border px-5 py-4">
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
  const [inviteCode, setInviteCode] = useState("");
  const [problem, setProblem] = useState("");
  const [busy, setBusy] = useState(false);

  /**
   * Runs one create/join/enrol and closes the dialog after it - unless the work says `"stay"`.
   *
   * The one caller that says so is the auth-key paste whose restart could not be taken. Enrolling
   * writes a binding and `cadred` reads those at boot, so a machine added while something was running
   * on the daemon is on the relay and still offline until it restarts. That sentence has to be read,
   * and the banner carrying it belongs to this hook instance: closing on success would unmount it and
   * leave the user with a machine that is inexplicably not there.
   */
  async function run(work: () => Promise<void | "stay">): Promise<void> {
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
      if (await work() !== "stay") onDone();
    } catch (err) {
      setProblem(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  const clash = duplicateOf(name, roster);

  return (
    <div className="overflow-y-auto p-5">
      <div className="mb-4 flex gap-1 rounded-md bg-muted p-1" role="tablist" aria-label={t("project.workspaceDialog.tabsAria")}>
        <TabButton selected={tab === "create"} onClick={() => setTab("create")}>
          {t("project.workspaceDialog.createTab")}
        </TabButton>
        <TabButton selected={tab === "join"} onClick={() => setTab("join")}>
          {t("project.workspaceDialog.joinTab")}
        </TabButton>
      </div>

      {tab === "create" ? (
        <form
          className="grid gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            // Checked here as well as on the button: a form whose submit button is disabled can
            // still reach this handler, and the guard has to hold on every path into `create`.
            if (clash) return;
            void run(async () => {
              const workspace = await controller.createWorkspace(name.trim());
              // Still pinned, though nothing shows a pin any more: this is what the rail lists
              // while the server is not connected, so a workspace created and never pinned would
              // vanish from the rail the moment the connection dropped.
              pinWorkspace({ serverId: server.serverId, workspaceId: workspace.workspaceId });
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
          {clash ? (
            // Said while typing rather than after Create is pressed: the point is to stop the
            // duplicate being made, and a message that arrives afterwards has not done that.
            <p className="text-sm text-destructive" role="alert">
              {t("project.workspaceDialog.duplicateName", { name: clash.name })}
            </p>
          ) : null}
          {problem ? <p className="text-sm text-destructive">{problem}</p> : null}
          <Button type="submit" disabled={busy || !name.trim() || clash !== undefined}>
            {t("project.workspaceDialog.createCta")}
          </Button>
        </form>
      ) : (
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
             * Two kinds of secret, one box - and whether the second call is even tried turns on
             * whether anything *said* which kind this is.
             *
             * A `cadre://join` link says so in its parameter, and `parsed.kind` carries that claim
             * here. There is nothing to guess and so nothing to fall back to: trying the other call
             * anyway would hand a workspace **bearer key** to the invite-redeem endpoint on the way to
             * reporting a failure the first call had already explained.
             *
             * A bare paste claims nothing, so `classifyWorkspaceSecret` guesses - and a guess is all
             * it is. This file's standing rule is that relay-minted secrets are opaque and a client
             * validating their shape starts refusing ones the relay accepts, which is why the wrong
             * guess costs a round trip rather than a refusal: whichever call was not tried is tried
             * next, and only both failing is reported. The message kept is the one from the *likelier*
             * shape, because that is the one whose failure is informative - "this code is expired"
             * beats "not a valid auth key" for something that was a code.
             */
            const secret = parsed.code;
            const joinWorkspace = () => controller.joinWorkspace(secret).then(() => undefined);
            const enrolWithKey = async (): Promise<void | "stay"> => {
              const outcome = await enrolment.enrol(secret);
              // The CLI's own sentence, carried back on the call rather than read out of the hook's
              // state - which this tick has not seen yet. It names the owner-or-admin gate, which is
              // the difference between "ask an admin for a key" and "that key is wrong".
              if (outcome === null) throw new Error("This app cannot add a machine on this platform.");
              if ("problem" in outcome) throw new Error(outcome.problem);
              // The restart the enrolment needs and could not take. See `run`.
              return outcome.restartDeferred ? "stay" : undefined;
            };
            if (parsed.kind !== undefined) {
              void run(parsed.kind === "authKey" ? enrolWithKey : joinWorkspace);
              return;
            }
            const [first, second] = classifyWorkspaceSecret(secret) === "authKey"
              ? [enrolWithKey, joinWorkspace]
              : [joinWorkspace, enrolWithKey];
            void run(async () => {
              try {
                await first();
              } catch (firstError) {
                try {
                  await second();
                } catch {
                  // The first failure, deliberately: it is the one about the shape the paste actually
                  // had, and reporting the fallback's would explain a call the user never asked for.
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
              onChange={(event) => setInviteCode(event.target.value)}
            />
            <p className="text-xs text-muted-foreground">
              {t("project.workspaceDialog.inviteHint")}
            </p>
          </div>
          {problem ? <p className="text-sm text-destructive">{problem}</p> : null}
          {/* The key was redeemed; the daemon has not picked the binding up. Same two sentences the
              sidebar banner carries, said here because this is where the paste happened and the
              dialog deliberately did not close on it. */}
          {enrolment.restartPending ? (
            <div role="status" className="rounded border border-border bg-muted/40 px-2 py-2 text-xs text-muted-foreground">
              <p>{enrolment.canRestart ? t("session.chatList.restartPending") : t("session.chatList.restartElsewhere")}</p>
              <div className="mt-1.5 flex gap-2">
                {enrolment.canRestart ? (
                  <Button type="button" variant="outline" size="sm" onClick={enrolment.restartNow}>
                    {t("session.chatList.restartNow")}
                  </Button>
                ) : null}
                <Button type="button" variant="ghost" size="sm" onClick={onDone}>
                  {t("session.chatList.restartDismiss")}
                </Button>
              </div>
            </div>
          ) : null}
          <Button type="submit" disabled={busy || !inviteCode.trim()}>
            {t("project.workspaceDialog.joinCta")}
          </Button>
        </form>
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
    .replace(/[​-‍⁠﻿]/g, "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function TabButton({
  selected,
  onClick,
  children,
}: {
  selected: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={selected}
      onClick={onClick}
      className={`flex-1 rounded px-3 py-1.5 text-sm font-medium transition-colors ${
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
