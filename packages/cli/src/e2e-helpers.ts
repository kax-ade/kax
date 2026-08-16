/**
 * Shared setup for the relay end-to-end tests. Not part of the package entry points
 * (see tsup.config.ts), so it is typechecked but never bundled.
 *
 * Machine invites were retired in favour of workspace auth keys, so enrolling a
 * machine now means: create a workspace, mint an auth key in it, then call
 * runEnrollMachine with that key.
 */
import { createRelayWsSocket, type RelaySocketFactory, type RelayWebSocketLike } from "@cadre/transport";

/**
 * A relay socket that records every byte it puts on the wire and every byte it takes off.
 *
 * This is how the E2E suites assert that the relay never sees plaintext. It used to be done with
 * socket.io's `onAny` on the *server*, which cannot see the raw ingress at all — and which only
 * ever saw one direction. Recording at the client's own WebSocket is strictly more of the wire, and
 * it is the wire the clients actually ship on.
 */
export function recordingSocketFactory(sink: string[]): RelaySocketFactory {
  return (relayUrl, getToken) =>
    createRelayWsSocket({
      relayUrl,
      getToken,
      webSocketFactory: (url) => {
        const ctor = (globalThis as { WebSocket?: new (target: string) => RelayWebSocketLike }).WebSocket;
        if (ctor === undefined) throw new Error("no global WebSocket in this runtime");
        const socket = new ctor(url);
        const send = socket.send.bind(socket);
        socket.send = (data: string): void => {
          sink.push(data);
          send(data);
        };
        // A second listener rather than a wrapper around `onmessage`: a WebSocket is an EventTarget
        // and `onmessage` is one of its listeners, so both are dispatched and the owner's handler
        // does not have to be found or preserved.
        const target = socket as unknown as { addEventListener?: (type: string, cb: (event: { data: unknown }) => void) => void };
        target.addEventListener?.("message", (event) => {
          if (typeof event.data === "string") sink.push(event.data);
        });
        return socket;
      },
    });
}
export async function mintMachineAuthKey(
  relayUrl: string,
  userToken: string,
  options: { workspaceName?: string; keyName?: string } = {},
): Promise<string> {
  const headers = { "content-type": "application/json", authorization: `Bearer ${userToken}` };
  const workspace = await fetch(`${relayUrl}/workspaces`, {
    method: "POST",
    headers,
    body: JSON.stringify({ name: options.workspaceName ?? "e2e" }),
  });
  if (!workspace.ok) throw new Error(`workspace create failed (${workspace.status}): ${await workspace.text()}`);
  const { workspaceId } = await workspace.json() as { workspaceId: string };

  const key = await fetch(`${relayUrl}/workspaces/${workspaceId}/auth-keys`, {
    method: "POST",
    headers,
    // maxUses 0 is unlimited, so one key covers repeated enrolments in a suite.
    body: JSON.stringify({ name: options.keyName ?? "e2e-box", role: "admin", maxUses: 0 }),
  });
  if (!key.ok) throw new Error(`auth-key create failed (${key.status}): ${await key.text()}`);
  const { authKey } = await key.json() as { authKey: string };
  return authKey;
}
