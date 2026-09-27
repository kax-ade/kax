/**
 * The relay's terminal refusals of a key it could otherwise have authenticated (#203 §F).
 *
 * Its own module because both halves of the wire need it: `relay-client.ts` produces it from a
 * failed `/auth/verify`, and `relay-ws-socket.ts` has to recognise it when a *reconnect's* token
 * mint is refused, and the second already sits beneath the first in the import graph.
 */
/**
 * Why the relay refused a key it could otherwise have authenticated (#203 §F).
 *
 * `device-revoked`: this device was signed out of the account from somewhere else, so its key no
 * longer mints a token. `account-suspended`: the relay's operator suspended the account (#747).
 * Both are answered 403 with a fixed `error` string by `/auth/verify`, and both are **terminal**:
 * retrying the same key cannot succeed, and the remedy is a person's (sign in again, or ask the
 * operator), which is why they are a type rather than a status buried in a message.
 */
export type RelayCredentialRefusal = "device-revoked" | "account-suspended";

export class RelayCredentialRefusedError extends Error {
  readonly reason: RelayCredentialRefusal;
  readonly relayUrl: string;

  constructor(reason: RelayCredentialRefusal, relayUrl: string) {
    super(
      reason === "device-revoked"
        ? `this device was revoked on ${hostOf(relayUrl)}`
        : `this account is suspended on ${hostOf(relayUrl)}`,
    );
    this.name = "RelayCredentialRefusedError";
    this.reason = reason;
    this.relayUrl = relayUrl;
  }
}


function hostOf(relayUrl: string): string {
  try {
    return new URL(relayUrl).host;
  } catch {
    return relayUrl;
  }
}
