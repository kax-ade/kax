/**
 * The local daemon's loopback capability token, as the webview obtains and presents it (#746).
 *
 * The daemon requires the token in `client.hello` by default. It lives in `daemon.lock`, which a
 * page cannot read, so the desktop host hands it over (`cadre_loopback_token`, which returns it only
 * for a `ws://` loopback URL on the port the lock records). Every dial of the local daemon asks for
 * it afresh, because the daemon mints a new one on every boot: a token cached across a restart is
 * a token the new daemon refuses.
 *
 * A browser tab has no host to ask, so it never has a token - and the daemon refuses a web page's
 * `Origin` at the upgrade anyway. The relay-served build reaches machines through the relay only.
 *
 * The host hands over the lock's boot nonce with the token. The transport sends the token only to a
 * listener that proved it holds it (#995 §1, `@cadre/transport`'s identity check), and the boot
 * nonce is what lets a daemon that predates that check still be recognised, by the nonce its
 * pre-auth `daemon.info` reports.
 */
import { PLUGIN_CONTRIBUTION_KINDS, PROTOCOL_VERSION, type ClientCommandMsg } from "@cadre/protocol";
import type { LoopbackCredentials } from "@cadre/transport/client";
import type { LocalDaemon } from "../platform/localDaemon.js";

export type { LoopbackCredentials };

/**
 * Whatever can answer "the token for this URL". `null`/`undefined` both mean "none". A bare string is
 * a token without a boot nonce: a daemon that answers the identity challenge is still accepted, and
 * one that predates it is refused.
 */
export type LoopbackTokenSource = (url: string) => Promise<LoopbackCredentials | string | null | undefined>;

/** The source a platform offers, or `undefined` for one with no local daemon (a browser tab). */
export function loopbackTokenSource(localDaemon: Pick<LocalDaemon, "loopbackToken"> | null | undefined): LoopbackTokenSource | undefined {
  if (!localDaemon) return undefined;
  return (url) => localDaemon.loopbackToken(url);
}

/**
 * Ask, and **never fail the dial over it**. A host that cannot answer (the Tauri-target bundle
 * served into a plain tab, as the e2e suites do) is a dial without a token - which a daemon that
 * wants one refuses, and which one started with `CADRE_REQUIRE_TOKEN=0` accepts. Either way the
 * connection's own outcome is what the UI reports, not a failure to read a file.
 *
 * The rejection is still said out loud. Swallowing it silently would make a **broken host command**
 * - a renamed or unregistered `cadre_loopback_token` - look exactly like "not this daemon", and the
 * user would get a daemon that ignores every command with nothing anywhere saying why.
 */
export async function resolveLoopbackToken(source: LoopbackTokenSource | undefined, url: string): Promise<LoopbackCredentials | undefined> {
  if (!source) return undefined;
  try {
    const answer = await source(url);
    if (typeof answer === "string") return answer.length > 0 ? { token: answer } : undefined;
    if (answer === null || answer === undefined || typeof answer.token !== "string" || answer.token.length === 0) return undefined;
    const bootNonce = typeof answer.bootNonce === "string" && answer.bootNonce.length > 0 ? answer.bootNonce : undefined;
    return bootNonce === undefined ? { token: answer.token } : { token: answer.token, bootNonce };
  } catch (err) {
    console.warn(
      `[cadre] the loopback token for ${url} could not be read (${err instanceof Error ? err.message : String(err)}); connecting without it`,
    );
    return undefined;
  }
}

/**
 * The `client.hello` for a direct dial of the local daemon, carrying the token when there is one
 * plus this client's protocol version and supported plugin contribution kinds (#1122).
 * The transport holds a token-carrying hello back until the listener has proved itself (#995 §1).
 */
export function localHello(identity: { userId: string; name: string }, credentials: LoopbackCredentials | string | undefined): ClientCommandMsg {
  const token = typeof credentials === "string" ? credentials : credentials?.token;
  return {
    type: "client.hello",
    userId: identity.userId,
    name: identity.name,
    protocolVersion: PROTOCOL_VERSION,
    supportedContributionKinds: [...PLUGIN_CONTRIBUTION_KINDS],
    ...(token === undefined ? {} : { token }),
  };
}
