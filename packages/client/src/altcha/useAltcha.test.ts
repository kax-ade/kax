import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { expiryOf, useAltcha, type AltchaDeps } from "./useAltcha.js";
import type { AltchaChallenge } from "@cadre/crypto/altcha";

const NOW = 1_700_000_000_000;

function challengeExpiring(atSeconds: number): AltchaChallenge {
  return {
    algorithm: "SHA-256",
    challenge: "aa",
    maxnumber: 10,
    salt: `deadbeef?expires=${atSeconds}&`,
    signature: "bb",
  };
}

function deps(overrides: Partial<AltchaDeps> = {}): AltchaDeps {
  return {
    fetchChallenge: vi.fn(async () => challengeExpiring(NOW / 1000 + 600)),
    solve: vi.fn(async () => ({ ok: true as const, payload: "PROOF", number: 3 })),
    ...overrides,
  };
}

describe("expiryOf", () => {
  it("reads the expiry the salt carries, delimiter and all", () => {
    expect(expiryOf(challengeExpiring(1_700_000_600))).toBe(1_700_000_600_000);
  });

  it("returns null for a salt with no expiry rather than guessing", () => {
    expect(expiryOf({ ...challengeExpiring(1), salt: "deadbeef&" })).toBeNull();
  });
});

describe("useAltcha", () => {
  it("ends ready with the payload register should send", async () => {
    const { result } = renderHook(() => useAltcha("https://relay.example.com", deps(), () => NOW));
    await waitFor(() => expect(result.current.state.status).toBe("ready"));
    expect(result.current.state).toEqual({ status: "ready", payload: "PROOF" });
  });

  it("reports 'disabled' when the relay wants no proof", async () => {
    // The opt-out deployment. The form must submit with no `altcha` member, not block.
    const d = deps({ fetchChallenge: vi.fn(async () => null) });
    const { result } = renderHook(() => useAltcha("https://relay.example.com", d, () => NOW));
    await waitFor(() => expect(result.current.state.status).toBe("disabled"));
  });

  it("goes stale rather than ready when the challenge already expired", async () => {
    // A machine slow enough that the solve outlived the challenge. Submitting here would be
    // refused by the relay, and the user would be told their details were wrong.
    const d = deps({ fetchChallenge: vi.fn(async () => challengeExpiring(NOW / 1000 - 1)) });
    const { result } = renderHook(() => useAltcha("https://relay.example.com", d, () => NOW));
    await waitFor(() => expect(result.current.state.status).toBe("stale"));
  });

  it("goes stale when the challenge expires while the form is being filled in", async () => {
    vi.useFakeTimers();
    try {
      const d = deps({ fetchChallenge: vi.fn(async () => challengeExpiring(NOW / 1000 + 600)) });
      const { result } = renderHook(() => useAltcha("https://relay.example.com", d, () => NOW));
      await vi.waitFor(() => expect(result.current.state.status).toBe("ready"));

      await act(async () => {
        vi.advanceTimersByTime(600_000);
      });
      expect(result.current.state.status).toBe("stale");
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes a fresh challenge on refresh", async () => {
    const d = deps();
    const { result } = renderHook(() => useAltcha("https://relay.example.com", d, () => NOW));
    await waitFor(() => expect(result.current.state.status).toBe("ready"));

    act(() => result.current.refresh());
    await waitFor(() => expect(d.fetchChallenge).toHaveBeenCalledTimes(2));
  });

  it("surfaces a fetch failure instead of hanging on 'loading'", async () => {
    const d = deps({
      fetchChallenge: vi.fn(async () => {
        throw new Error("relay unreachable");
      }),
    });
    const { result } = renderHook(() => useAltcha("https://relay.example.com", d, () => NOW));
    await waitFor(() => expect(result.current.state.status).toBe("failed"));
  });

  it("abandons the solve when the dialog closes", async () => {
    // Otherwise a closed dialog leaves a worker hashing for the rest of the session.
    const abortSeen = vi.fn();
    const d = deps({
      solve: vi.fn(async (_challenge, _onProgress, signal) => {
        signal.addEventListener("abort", abortSeen);
        return new Promise<never>(() => {});
      }),
    });
    const { unmount } = renderHook(() => useAltcha("https://relay.example.com", d, () => NOW));
    await waitFor(() => expect(d.solve).toHaveBeenCalled());
    unmount();
    expect(abortSeen).toHaveBeenCalled();
  });
});
