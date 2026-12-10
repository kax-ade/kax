import { Circle } from "lucide-react";
import { useController, useSessionState } from "../../react/context.js";
import { selectActiveEndpoint } from "../../store/context.js";
import { cn } from "../../lib/utils.js";
import { Button } from "../ui/button.js";
import { Tooltip } from "../ui/tooltip.js";

const DOT: Record<string, string> = {
  connected: "text-ok",
  connecting: "text-warn",
  reconnecting: "text-warn",
  error: "text-destructive",
  disconnected: "text-muted-foreground",
};

/**
 * The connection state in words.
 *
 * The dot alone could not carry it, in two different ways: it was `aria-hidden` with no text
 * anywhere, so a screen reader was told nothing at all, and `connecting` and `reconnecting` share
 * `text-warn`, so they were indistinguishable *sighted* too - which matters because they mean
 * different things about whether this client has ever been talking to that daemon.
 */
const CONNECTION_TEXT: Record<string, string> = {
  connected: "Connected",
  connecting: "Connecting",
  reconnecting: "Reconnecting",
  error: "Connection failed",
  disconnected: "Disconnected",
};

/**
 * Connect, disconnect, and what the connection currently is - the half of the retired
 * `ConnectionBar` that existed nowhere else.
 *
 * The bar spent a permanent row on this and was read once a session, so it moved here rather than
 * being deleted: the status text, the transport chip and relay-only were already duplicated in app
 * Settings > Connection, but the two buttons and the `not joined` warning were not.
 *
 * `RelayOnlySwitch` deliberately does **not** appear here. It is a client-wide privacy setting, not a
 * property of one workspace, and it already has a home in app Settings > Connection; a second copy
 * would be a second thing to keep in agreement with the first.
 */
export function ConnectionSection() {
  const controller = useController();
  const connection = useSessionState((s) => s.connection);
  const error = useSessionState((s) => s.connectionError);
  // The endpoint of the *active* context, not `daemonUrl`: this is what is read when a connection is
  // wrong, and in a relay workspace `daemonUrl` names a local daemon that has nothing to do with it
  // (DESIGN.md 7.2). Selected one field at a time on purpose - a selector returning the whole
  // `ActiveEndpoint` object would be a fresh reference on every store update, re-rendering for every
  // session event.
  const url = useSessionState((s) => selectActiveEndpoint(s).url);
  const notJoined = useSessionState((s) => selectActiveEndpoint(s).notJoined);
  const transportMode = useSessionState((s) => s.transportMode);
  const transportLabel = transportMode?.mode === "p2p" ? "P2P" : transportMode?.mode === "relay" ? "Relay" : "Direct";

  return (
    <div className="grid gap-4">
      <div className="grid gap-2">
        {/* `role="status"`: the connection changes on its own, and it decides whether anything else in
            the app can do anything at all. The dot stays decorative - the word beside it is the cue,
            so the state does not depend on telling two shades of amber apart.

            The name says *what this region reports*, not what the connection runs over (#58), and it
            is static rather than context-derived: a live region whose name changes on every context
            switch re-identifies the thing the reader is listening to. The transport is announced once,
            by the chip below. `state`, not `status`, so a reader does not say "status, status". */}
        <span role="status" aria-label="connection state" className="inline-flex items-center gap-1.5">
          <Circle className={cn("h-2.5 w-2.5 fill-current", DOT[connection] ?? "text-muted-foreground")} aria-hidden />
          <span className={cn("text-sm", DOT[connection] ?? "text-muted-foreground")}>
            {CONNECTION_TEXT[connection] ?? connection}
          </span>
        </span>
        <span className="font-mono text-xs text-muted-foreground">{url}</span>
        {/* Leaving a server leaves the relay context behind (`removeServer`), so the endpoint above
            would otherwise stand alone beside a connection that can never come up, and read as the
            relay being at fault.

            Only while that connection is down. This says *why the endpoint cannot be reached*, and a
            live one has been reached; "Connected ... not joined" would contradict itself. */}
        {notJoined && connection !== "connected" ? (
          <Tooltip
            label="You are not on a server for this endpoint. Join one from the corner of the rail."
            anchorClassName="w-fit"
          >
            <span className="text-xs text-warn">
              not joined
            </span>
          </Tooltip>
        ) : null}
        {connection === "connected" && transportMode ? (
          <span
            aria-label="transport"
            className="inline-flex w-fit items-center gap-1 rounded bg-accent px-1.5 py-0.5 text-xs text-muted-foreground"
          >
            <span>{transportLabel}</span>
            {transportMode.relayOnly === true ? <span className="text-2xs">relay-only</span> : null}
          </span>
        ) : null}
      </div>
      <div className="flex items-center gap-2">
        {connection === "connected" ? (
          <Button variant="outline" size="sm" onClick={() => void controller.disconnect()}>
            Disconnect
          </Button>
        ) : (
          // `connectActive`, not `connect`: the latter is the *local* dial, so this used to answer
          // "connect" with a socket to `daemonUrl` no matter which workspace was on screen - dropping
          // a relay context pool and reporting the local daemon sessions under it (DESIGN.md 7.2).
          // The button means "connect the thing I am looking at".
          <Button size="sm" onClick={() => void controller.connectActive()}>
            Connect
          </Button>
        )}
      </div>
      {/* Under the row, not in it: an error carries a URL or a daemon's words, which the Connect
          button beside it left no room for. An alert, so it is heard and breaks whole. */}
      {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
    </div>
  );
}
