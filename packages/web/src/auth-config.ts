import { useEffect, useState } from "react";
import { apiFetch } from "./api.js";

/**
 * Whether this deployment verifies email, from `GET /auth/config` (`AuthConfigResponse` in
 * `@cadre/protocol`).
 *
 * A public deployment with no mail server runs with verification off (owner decision, 2026-09-26),
 * and then the flows that need mail -- address reclaim (#880) -- do nothing, so the pages must not
 * offer them. `null` while the answer is loading.
 *
 * A relay that cannot answer (one from before the route, a proxy error) reads as `true`: that is
 * what these pages assumed before the route existed, and hiding reclaim from a verifying relay
 * would take away the only way back for someone whose address was squatted.
 */
export async function fetchEmailVerification(): Promise<boolean> {
  try {
    const response = await apiFetch("/auth/config");
    if (!response.ok) return true;
    const body: unknown = await response.json();
    if (body && typeof body === "object" && "emailVerificationRequired" in body && typeof body.emailVerificationRequired === "boolean") {
      return body.emailVerificationRequired;
    }
  } catch {
    // Unreachable or not JSON: the legacy assumption, as above.
  }
  return true;
}

export function useEmailVerification(): boolean | null {
  const [verifying, setVerifying] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    void fetchEmailVerification().then((value) => {
      if (live) setVerifying(value);
    });
    return () => {
      live = false;
    };
  }, []);
  return verifying;
}
