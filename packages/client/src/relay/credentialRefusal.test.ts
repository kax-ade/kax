import { beforeEach, describe, expect, it, vi } from "vitest";
import { RelayCredentialRefusedError } from "@cadre/transport/client";
import { reportWorkbenchProblem, resetWorkbenchProblems, workbenchProblems } from "../workbench/problems.js";
import {
  ACCOUNT_REVOKED, ACCOUNT_SUSPENDED, clearRegistryProblems, describeCredentialRefusal, reportRegistryFailure,
} from "./credentialRefusal.js";
import { MACHINE_LIST_UNAVAILABLE } from "./registry.js";

const ACCOUNT = { relayUrl: "https://relay.example", userId: "u-dee", displayName: "Dee" };

describe("describeCredentialRefusal", () => {
  it("says a revoked device was revoked, and names the account and its relay", () => {
    const told = describeCredentialRefusal(new RelayCredentialRefusedError("device-revoked", ACCOUNT.relayUrl), ACCOUNT);

    expect(told?.what).toBe(ACCOUNT_REVOKED);
    expect(told?.detail).toContain("Dee on relay.example");
    expect(told?.detail).toContain("Sign in again");
    // The sentence this replaces, and the one thing it must never read as again.
    expect(told?.detail).not.toMatch(/auth failed|401/);
  });

  it("names the account by its id when it has no display name", () => {
    const told = describeCredentialRefusal(
      new RelayCredentialRefusedError("device-revoked", ACCOUNT.relayUrl),
      { ...ACCOUNT, displayName: "  " },
    );
    expect(told?.detail).toContain("u-dee on relay.example");
  });

  it("tells a suspended account apart from a revoked device", () => {
    const told = describeCredentialRefusal(new RelayCredentialRefusedError("account-suspended", ACCOUNT.relayUrl), ACCOUNT);
    expect(told?.what).toBe(ACCOUNT_SUSPENDED);
    expect(told?.detail).toContain("suspended by the relay's operator");
  });

  it("leaves every other failure to the caller", () => {
    expect(describeCredentialRefusal(new Error("relay auth failed: 401"), ACCOUNT)).toBeUndefined();
    expect(describeCredentialRefusal("offline", ACCOUNT)).toBeUndefined();
  });
});

/*
 * The glue AppShell's registry effect calls. Before #203 §F every failed start was reported as "The
 * machine list could not be loaded" with a Retry, and re-armed a timer that asked the relay again
 * every minute for as long as the window stayed open - for a device the relay will never accept.
 */
describe("reportRegistryFailure", () => {
  beforeEach(() => resetWorkbenchProblems());

  it("reports a revoked device as revoked, replaces the generic notice, and does not retry", () => {
    const retry = vi.fn();
    reportWorkbenchProblem(MACHINE_LIST_UNAVAILABLE, new Error("earlier blip"), { retry });

    const next = reportRegistryFailure(new RelayCredentialRefusedError("device-revoked", ACCOUNT.relayUrl), ACCOUNT, retry);

    expect(next).toBe("final");
    const shown = workbenchProblems();
    expect(shown.map((p) => p.what)).toEqual([ACCOUNT_REVOKED]);
    expect(shown[0]?.detail).toContain("Dee on relay.example");
    expect(shown[0]?.retry).toBeUndefined();
    expect(shown[0]?.sticky).toBe(true);
  });

  it("reports anything else exactly as before, with its Retry", () => {
    const retry = vi.fn();
    const next = reportRegistryFailure(new Error("relay machine list failed: 500"), ACCOUNT, retry);

    expect(next).toBe("retry");
    expect(workbenchProblems().map((p) => [p.what, p.detail, p.retry])).toEqual([
      [MACHINE_LIST_UNAVAILABLE, "relay machine list failed: 500", retry],
    ]);
  });

  it("attaches a 'Sign in again' action for a revoked device and omits it for a suspended account (#203 §F)", () => {
    const onSignInAgain = vi.fn();
    const next = reportRegistryFailure(
      new RelayCredentialRefusedError("device-revoked", ACCOUNT.relayUrl),
      ACCOUNT,
      vi.fn(),
      onSignInAgain,
    );
    expect(next).toBe("final");
    const revokedProblem = workbenchProblems()[0];
    expect(revokedProblem?.action?.label).toBe("Sign in again");
    revokedProblem?.action?.onAction();
    expect(onSignInAgain).toHaveBeenCalledTimes(1);

    resetWorkbenchProblems();
    reportRegistryFailure(
      new RelayCredentialRefusedError("account-suspended", ACCOUNT.relayUrl),
      ACCOUNT,
      vi.fn(),
      onSignInAgain,
    );
    expect(workbenchProblems()[0]?.what).toBe(ACCOUNT_SUSPENDED);
    expect(workbenchProblems()[0]?.action).toBeUndefined();
  });

  it("clears every notice a failed start left once one succeeds", () => {
    reportRegistryFailure(new RelayCredentialRefusedError("device-revoked", ACCOUNT.relayUrl), ACCOUNT, vi.fn());
    reportWorkbenchProblem(MACHINE_LIST_UNAVAILABLE, new Error("x"));
    clearRegistryProblems();
    expect(workbenchProblems()).toEqual([]);
  });
});
