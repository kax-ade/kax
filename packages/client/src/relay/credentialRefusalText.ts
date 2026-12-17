/** Problem title for a device whose access to the account was revoked elsewhere. Keyed on. */
export const ACCOUNT_REVOKED = "This account was revoked on this device";
/** Problem title for an account the relay's operator suspended. Keyed on. */
export const ACCOUNT_SUSPENDED = "This account is suspended";

export interface RefusedAccount {
  relayUrl: string;
  userId: string;
  displayName?: string;
}

export function credentialRefusalText(reason: "device-revoked" | "account-suspended", account: RefusedAccount) {
  const who = account.displayName?.trim() || account.userId;
  const where = hostOf(account.relayUrl);
  if (reason === "device-revoked") {
    return {
      what: ACCOUNT_REVOKED,
      detail:
        `${who} on ${where} was signed out of this device from somewhere else, so this app can no ` +
        "longer act for it. Sign in again to use this account here.",
    };
  }
  return {
    what: ACCOUNT_SUSPENDED,
    detail: `${who} on ${where} has been suspended by the relay's operator. Ask them to restore it.`,
  };
}

function hostOf(relayUrl: string): string {
  try {
    return new URL(relayUrl).host;
  } catch {
    return relayUrl;
  }
}
