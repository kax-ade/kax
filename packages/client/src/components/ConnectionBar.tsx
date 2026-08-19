import { Circle } from "lucide-react";
import { useController, useSessionState } from "../react/context.js";
import { selectActiveEndpoint } from "../store/context.js";
import { RelayControls } from "./RelayControls.js";
import { cn } from "../lib/utils.js";
import { Button } from "./ui/button.js";
import { useT } from "../i18n/index.js";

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
const CONNECTION_TEXT = {
  connected: "connection.connectionBar.connected",
  connecting: "connection.connectionBar.connecting",
  reconnecting: "connection.connectionBar.reconnecting",
  error: "connection.connectionBar.error",
  disconnected: "connection.connectionBar.disconnected",
} as const satisfies Record<string, string>;

/** Keeps the old `?? connection` fallback: an unrecognised state still prints itself. */
function isKnownConnection(state: string): state is keyof typeof CONNECTION_TEXT {
  return state in CONNECTION_TEXT;
}

export function ConnectionBar() {
  const t = useT();
  const controller = useController();
  const connection = useSessionState((s) => s.connection);
  const error = useSessionState((s) => s.connectionError);
  // The endpoint of the *active* context, not `daemonUrl`: this bar is the first thing read when a
  // connection is wrong, and in a relay workspace `daemonUrl` names a local daemon that has nothing
  // to do with it (§7.2). Selected one field at a time on purpose - a selector returning the whole
  // `ActiveEndpoint` object would be a fresh reference on every store update, re-rendering the bar
  // for every session event.
  const url = useSessionState((s) => selectActiveEndpoint(s).url);
  const notJoined = useSessionState((s) => selectActiveEndpoint(s).notJoined);
  // D5: RelayControls can only act on a joined server; with none it degenerates into a bare
  // join form that duplicates the rail's single entry point (D6). Hide it instead.
  const hasServer = useSessionState((s) => s.servers.length > 0);
  const transportMode = useSessionState((s) => s.transportMode);
  const transportLabel = transportMode?.mode === "p2p"
    ? t("connection.connectionBar.transportP2p")
    : transportMode?.mode === "relay"
      ? t("connection.connectionBar.transportRelay")
      : t("connection.connectionBar.transportDirect");

  return (
    <div className="flex items-center gap-2 bg-card px-3 py-2">
      <span className="font-display text-base font-semibold tracking-tight">Gear Cadre</span>
      {/* `role="status"`: the connection changes on its own, and it decides whether anything else in
          the app can do anything at all. The dot stays decorative - the word beside it is the cue,
          so the state does not depend on telling two shades of amber apart.

          The name says *what this region reports*, not what the connection runs over (#58). It was
          `daemon connection`, which a relay workspace announced over the relay endpoint beside it -
          the accessible name contradicting the visible text §7.2 had just corrected.

          Static, not context-derived, for two reasons. This is a live region: a name that changes
          under the reader on every context switch re-identifies the thing they are listening to,
          which is worse than a stable one. And a transport-naming name would be a *second* copy of
          "which endpoint is this", next to the `url` §7.2 pinned character-for-character to what
          `connectActive` dials - a fresh chance for the two to disagree, which is the class of bug
          that change existed to close. The transport is already announced once, by the chip below.

          `state`, not `status`: a name should not repeat its element's role, and a reader that
          speaks the role of a live region would say "connection status, status". `state` is this
          file's own word for it (see `CONNECTION_TEXT`) and the repo's elsewhere (`daemon state`). */}
      <span role="status" aria-label={t("connection.connectionBar.stateAria")} className="inline-flex items-center gap-1.5">
        <Circle className={cn("h-2.5 w-2.5 fill-current", DOT[connection] ?? "text-muted-foreground")} aria-hidden />
        <span className={cn("text-xs", DOT[connection] ?? "text-muted-foreground")}>
          {/* The raw state stays the fallback: an unknown one has no key, and printing it beats
              printing a key nobody wrote. */}
          {isKnownConnection(connection) ? t(CONNECTION_TEXT[connection]) : connection}
        </span>
      </span>
      <span className="font-mono text-xs text-muted-foreground">{url}</span>
      {/* Leaving a server leaves the relay context behind (`removeServer`), and this bar sits
          outside `AppShell`'s login gate - so the endpoint above would otherwise stand alone next to
          a connection that can never come up, and read as the relay being at fault.

          Only while that connection is down. This says *why the endpoint cannot be reached*, and a
          live one has been reached; "Connected ... not joined" would be a header contradicting
          itself, which is the failure this whole change is about. */}
      {notJoined && connection !== "connected" ? (
        <span className="text-xs text-warn" title={t("connection.connectionBar.notJoinedTitle")}>
          {t("connection.connectionBar.notJoined")}
        </span>
      ) : null}
      {connection === "connected" && transportMode ? (
        <span aria-label={t("connection.connectionBar.transportAria")} className="inline-flex items-center gap-1 rounded bg-accent px-1.5 py-0.5 text-xs text-muted-foreground">
          <span>{transportLabel}</span>
          {transportMode.relayOnly === true ? (
            <span className="text-[10px]">{t("connection.connectionBar.transportRelayOnly")}</span>
          ) : null}
        </span>
      ) : null}
      <div className="ml-auto flex items-center gap-2">
        {hasServer ? <RelayControls /> : null}
        {connection === "connected" ? (
          <Button variant="outline" size="sm" onClick={() => void controller.disconnect()}>
            {t("connection.connectionBar.disconnect")}
          </Button>
        ) : (
          // `connectActive`, not `connect`: the latter is the *local* dial, so this button used to
          // answer "connect" with a socket to `daemonUrl` no matter which workspace was on screen -
          // dropping a relay context's pool and reporting the local daemon's sessions under it
          // (§7.2). The button means "connect the thing I am looking at".
          <Button size="sm" onClick={() => void controller.connectActive()}>
            {t("connection.connectionBar.connect")}
          </Button>
        )}
        {error ? <span className="text-xs text-destructive">{error}</span> : null}
      </div>
    </div>
  );
}
