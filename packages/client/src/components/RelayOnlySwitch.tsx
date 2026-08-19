import { useState } from "react";
import type { TransportInfo } from "@cadre/transport/client";
import { useController, useSessionState } from "../react/context.js";
import { t, useT } from "../i18n/index.js";
import { selectActiveServer, type ConnectionState } from "../store/context.js";
import { Button } from "./ui/button.js";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { Label } from "./ui/label.js";
import { Switch } from "./ui/switch.js";

/**
 * Relay-only: every byte goes through the relay's TURN server, so no peer ever learns this machine's
 * address.
 *
 * ## The defect this replaces
 *
 * Two surfaces (Settings and the Relay popover) rendered the same switch, and both did the same two
 * things: write `relayOnly` onto the persisted server, and call `ensureContextForServer`. Neither
 * did anything to the connection that was already up. The flag reaches WebRTC exactly once, when a
 * transport is **constructed** - `connectRelayFanout` / `connectRelay` pass `relayOnly` into
 * `MultiMachineTransport` / `RelayTransportClient`, which hold it in `this.options` and hand it to
 * every peer they build, where it becomes `iceTransportPolicy: "relay"`. A live peer connection is
 * never renegotiated for it, and re-establishing inside the same transport re-reads the same captured
 * option - so switching it on mid-session left host candidates flowing to peers exactly as before,
 * with nothing on screen saying so. `ensureContextForServer` did not even update the context, since
 * it returns early for a context that already exists.
 *
 * ## The rule, and why it is asymmetric
 *
 * The risk is asymmetric, so the behaviour is:
 *
 * - **Turning it on takes effect now.** A user who asks not to expose their address and is not
 *   protected is the failure that matters, and it is silent - there is no symptom to notice. So this
 *   reconnects. It never does that behind their back: the dialog says the connection will be replaced
 *   and what that costs, and nothing is written until they agree.
 * - **Turning it off waits for the next connection.** Staying *more* private for a while costs
 *   nothing, so there is no case for spending a reconnect - and none for asking. The line under the
 *   switch says the live connection is still relay-only, so the state is never a surprise either.
 *
 * Both directions say what they did. {@link relayOnlyStatus} is that sentence, derived from the
 * setting *and* the live transport rather than from the setting alone, which is what makes it able to
 * report a disagreement between them instead of asserting the setting is the truth.
 */

export interface RelayOnlyStatus {
  /** The sentence under the switch. Always present: silence is what made the old control dishonest. */
  message: string;
  /**
   * True when the setting says one thing and the live connection does another. Rendered in the warn
   * colour; drives nothing else.
   */
  divergent: boolean;
  /**
   * True for the one divergence that leaves the user **less** protected than they asked to be, and
   * that a reconnect would fix. The switch turns this into a button, because a warning with no
   * remedy is only a quieter version of the defect this control exists to close.
   */
  needsReconnect?: boolean;
}

/**
 * What to tell the user about this setting **right now**, given what they asked for and what the
 * connection is actually doing.
 *
 * Pure, and exported, because it is the part with all the cases in it: the disagreement between a
 * setting and a live transport is the whole subject, and it is not something a rendering test should
 * have to construct a WebRTC stack to reach.
 */
export function relayOnlyStatus(
  setting: boolean,
  connection: ConnectionState,
  transport: TransportInfo | undefined,
): RelayOnlyStatus {
  if (connection !== "connected") {
    return {
      message: setting
        ? t("connection.relayOnlySwitch.pendingOn")
        : t("connection.relayOnlySwitch.pendingOff"),
      divergent: false,
    };
  }
  const live = transport?.relayOnly === true;
  if (setting && live) {
    return { message: t("connection.relayOnlySwitch.inEffect"), divergent: false };
  }
  if (setting && !live) {
    /**
     * Asked for, and not in effect. Three ways to get here, and the remedy is the same for all of
     * them, which is why the switch renders a Reconnect action beside this sentence rather than
     * leaving the reader to work out what to do:
     *
     * - the setting was turned on while a dial was **in flight** (`connecting`), so that transport
     *   had already captured the old policy and this became true the moment it landed;
     * - the reconnect that was meant to apply it did not finish;
     * - the transport reports no policy at all.
     *
     * `needsReconnect` is what makes it actionable; the sentence alone was the old defect in a
     * quieter form.
     */
    return {
      message: t("connection.relayOnlySwitch.notInEffect"),
      divergent: true,
      needsReconnect: true,
    };
  }
  if (!setting && live) {
    // "allowed", not "resume": turning this off only permits direct candidates to be gathered.
    // Whether ICE actually picks one is up to the two networks, and a NAT that defeats every direct
    // pair will keep using TURN. Promising a direct connection would be a claim this cannot make.
    return {
      message: t("connection.relayOnlySwitch.stillRelayOnly"),
      divergent: true,
    };
  }
  return { message: t("connection.relayOnlySwitch.visible"), divergent: false };
}

/**
 * The relay-only switch, its status line, and the consent that enabling it needs. One component used
 * by every surface that offers the setting, so the two cannot drift back apart.
 */
export function RelayOnlySwitch({ id }: { id: string }) {
  const tr = useT();
  const controller = useController();
  const server = useSessionState(selectActiveServer);
  const connection = useSessionState((s) => s.connection);
  const transportMode = useSessionState((s) => s.transportMode);
  const setRelayOnly = useSessionState((s) => s.setRelayOnly);
  const openShells = useSessionState((s) => s.shells.size);
  // Only the failures that actually carry text. `SendFailure.draft` is optional - a refusal with no
  // draft is a notice, and losing it costs the reader nothing they cannot get back - so counting the
  // whole map would tell someone to "copy the text out" of messages that have none.
  const heldDrafts = useSessionState(
    (s) => [...s.sendFailures.values()].filter((failure) => failure.draft !== undefined).length,
  );
  const [asking, setAsking] = useState(false);

  if (!server) return null;

  const setting = server.relayOnly ?? false;
  const status = relayOnlyStatus(setting, connection, transportMode);
  const connected = connection === "connected";

  function apply(next: boolean) {
    if (!server) return;
    setRelayOnly(server.serverId, next);
  }

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-2">
        <Switch
          id={id}
          checked={setting}
          onCheckedChange={(checked) => {
            // Off, or nothing to interrupt: nothing to consent to. Enabling on a live connection is
            // the one case that costs something, and it is the one case that asks.
            if (!checked || !connected) {
              apply(checked);
              return;
            }
            setAsking(true);
          }}
          aria-label={tr("connection.relayOnlySwitch.toggleAria")}
        />
        <Label htmlFor={id} className="text-xs text-muted-foreground">
          {tr("connection.relayOnlySwitch.toggleLabel")}
        </Label>
      </div>
      <p
        role="status"
        aria-label={tr("connection.relayOnlySwitch.statusAria")}
        className={`text-[11px] ${status.divergent ? "text-warn" : "text-muted-foreground"}`}
      >
        {status.message}
        {status.needsReconnect ? (
          <button
            type="button"
            className="ml-1 underline underline-offset-2 hover:no-underline"
            onClick={() => setAsking(true)}
          >
            {tr("connection.relayOnlySwitch.reconnectCta")}
          </button>
        ) : null}
      </p>
      <ReconnectForPrivacyDialog
        open={asking}
        openShells={openShells}
        heldDrafts={heldDrafts}
        onCancel={() => setAsking(false)}
        onConfirm={() => {
          setAsking(false);
          apply(true);
          void controller.reconnect();
        }}
      />
    </div>
  );
}

/**
 * The consent, which exists because the alternative to asking is worse in both directions: applying
 * it silently drops a connection out from under someone mid-turn, and *not* applying it leaves them
 * believing they are hidden when they are not.
 *
 * What is lost is listed from the store rather than in general terms, so the dialog is specific when
 * there is something to be specific about and short when there is not. A reconnect does not touch the
 * sessions themselves - those run on the machine and this client re-attaches - so the losses are all
 * local to this window: `disconnectEngine` clears the shell panels, the undelivered drafts, the PTY
 * activity/size state and the pending spawn correlations.
 */
function ReconnectForPrivacyDialog({
  open,
  openShells,
  heldDrafts,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  openShells: number;
  heldDrafts: number;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const tr = useT();
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onCancel(); }}>
      <DialogContent showCloseButton={false} className="max-w-md">
        <DialogHeader>
          <DialogTitle>{tr("connection.reconnectForPrivacyDialog.title")}</DialogTitle>
        </DialogHeader>
        <div className="flex flex-col gap-2 text-sm text-muted-foreground">
          <p className="text-foreground">{tr("connection.reconnectForPrivacyDialog.lead")}</p>
          <p>{tr("connection.reconnectForPrivacyDialog.whatGoes")}</p>
          <ul className="list-disc space-y-1 pl-5">
            {/*
              Each bullet is **one** key with `{{count}}` inside it, not a counted noun assembled
              from fragments around the surrounding prose. The English these replace inflected in
              three places at once - "closes"/"close", "1 message"/"N messages", and a bare
              "is"/"are" interpolated into the JSX - and that last one is untranslatable on its
              own: a copula is not a word every language has, let alone in that position. The
              `_one`/`_other` suffixes are i18next's, so the singular and plural English stay
              exactly what they were.
            */}
            {openShells > 0 ? (
              <li>{tr("connection.reconnectForPrivacyDialog.shellsLost", { count: openShells })}</li>
            ) : null}
            {heldDrafts > 0 ? (
              <li>{tr("connection.reconnectForPrivacyDialog.draftsLost", { count: heldDrafts })}</li>
            ) : null}
            <li>{tr("connection.reconnectForPrivacyDialog.pendingCommand")}</li>
          </ul>
        </div>
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onCancel}>
            {tr("connection.reconnectForPrivacyDialog.cancel")}
          </Button>
          <Button onClick={onConfirm}>{tr("connection.reconnectForPrivacyDialog.confirm")}</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
