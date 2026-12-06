/**
 * What to tell a person whose stored account the relay has refused for good (#203 §F).
 *
 * The relay answers a revoked device's own key with 403 `device revoked`, and a suspended account's
 * with 403 `account suspended`; `@cadre/transport` turns both into a {@link RelayCredentialRefusedError}.
 * Before that, both reached the screen as `relay auth failed: 401` under "The machine list could not
 * be loaded", beside a "Relay network disconnected" bar: the wrong sentence over the wrong diagnosis,
 * for a condition whose remedy is a person's and not a retry's.
 *
 * **It names the account.** Since #203 a machine can hold several accounts, on one relay or across
 * several, so "this account" alone does not say which of them to sign back in to.
 *
 * Titles are plain English constants like the neighbouring {@link MACHINE_LIST_UNAVAILABLE}: the
 * workbench problem surface keys on them and is not translated yet.
 */
import { RelayCredentialRefusedError } from "@cadre/transport/client";
import { clearWorkbenchProblem, reportWorkbenchProblem } from "../workbench/problems.js";
import { MACHINE_LIST_UNAVAILABLE } from "./registry.js";

/** Problem title for a device whose access to the account was revoked elsewhere. Keyed on. */
export const ACCOUNT_REVOKED = "This account was revoked on this device";
/** Problem title for an account the relay's operator suspended. Keyed on. */
export const ACCOUNT_SUSPENDED = "This account is suspended";

export interface RefusedAccount {
  relayUrl: string;
  userId: string;
  displayName?: string;
}

/**
 * The title and sentence for a refusal, or `undefined` when `error` is anything else - which the
 * caller then reports as it always did.
 */
export function describeCredentialRefusal(
  error: unknown,
  account: RefusedAccount,
): { what: string; detail: string } | undefined {
  if (!(error instanceof RelayCredentialRefusedError)) return undefined;
  const who = account.displayName?.trim() || account.userId;
  const where = hostOf(account.relayUrl);
  if (error.reason === "device-revoked") {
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

/**
 * Put a failed machine-list start in front of the user, and say whether it is worth retrying.
 *
 * A refusal replaces the generic "could not be loaded" notice rather than sitting beside it, is held
 * until dismissed, and offers no Retry - pressing it would only ask the relay the same question - so
 * the caller must not arm its backoff timer either. Everything else is reported exactly as before.
 */
export function reportRegistryFailure(
  error: unknown,
  account: RefusedAccount,
  retry: () => void,
  onSignInAgain?: () => void,
): "retry" | "final" {
  const refusal = describeCredentialRefusal(error, account);
  if (refusal) {
    clearWorkbenchProblem(MACHINE_LIST_UNAVAILABLE);
    const canSignInAgain =
      error instanceof RelayCredentialRefusedError &&
      error.reason === "device-revoked" &&
      onSignInAgain !== undefined;
    reportWorkbenchProblem(refusal.what, refusal.detail, {
      sticky: true,
      action: canSignInAgain ? { label: "Sign in again", onAction: onSignInAgain } : undefined,
    });
    return "final";
  }
  reportWorkbenchProblem(MACHINE_LIST_UNAVAILABLE, error, { retry });
  return "retry";
}

/** A start that succeeded clears every notice a failed one may have left. */
export function clearRegistryProblems(): void {
  clearWorkbenchProblem(MACHINE_LIST_UNAVAILABLE);
  clearWorkbenchProblem(ACCOUNT_REVOKED);
  clearWorkbenchProblem(ACCOUNT_SUSPENDED);
}
