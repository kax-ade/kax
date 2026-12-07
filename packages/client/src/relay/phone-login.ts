import {
  DeviceAuthInspectResponse,
  DeviceAuthPollResponse,
  DeviceAuthStartResponse,
  type DeviceAuthInspectResponse as DeviceAuthInspect,
  type DeviceKind,
} from "@cadre/protocol";
import { generateSigningKeyPair } from "@cadre/crypto";
import { withKeyBindingProof } from "@cadre/transport/client";
import type { Credentials } from "../components/signin/CredentialsStep.js";
import { deviceKeyFingerprint } from "../crypto/device-sas.js";
import { withRequestTimeout } from "./timeout.js";

/**
 * Phone-approved sign-in (#140 / #137): both the requesting client's start/poll machine and the
 * already-signed-in phone's inspect/approve/deny calls.
 *
 * Unlike `browserLogin` (which opens the OS browser for Clerk and collapses every poll failure into
 * a single thrown error), this flow distinguishes:
 *
 * - `authorization_pending` ("not approved yet") vs HTTP `429` ("rate-limited; backing off");
 * - `expired` (terminal; caller must ask the user before starting a fresh code);
 * - `denied` (terminal with reason; never auto-restarts).
 */

export type SigningKeyPair = ReturnType<typeof generateSigningKeyPair>;

export interface PhoneLoginSession {
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationUrl: string;
  readonly intervalMs: number;
  readonly expiresAtMs: number;
  readonly keys: SigningKeyPair;
  /** Six-digit `XXX-XXX` fingerprint of `keys.publicKey`, matched on the approving phone. */
  readonly keyFingerprint: string;
}

export type PhoneLoginPollStatus =
  | { kind: "pending" }
  | { kind: "rate-limited"; retryAfterSec: number };

export type PhoneLoginOutcome =
  | { kind: "approved"; credentials: Credentials }
  | { kind: "denied" }
  | { kind: "expired" }
  | { kind: "error"; message: string };

export type ApprovalActionError =
  | { kind: "invalid-or-expired" }
  | { kind: "rate-limited"; retryAfterSec?: number }
  | { kind: "unauthorized" }
  | { kind: "failed"; message: string };

export type InspectResult =
  | { ok: true; request: DeviceAuthInspect }
  | { ok: false; error: ApprovalActionError };

export type DecideResult =
  | { ok: true }
  | { ok: false; error: ApprovalActionError };

export type ParsedApprovalInput =
  | { ok: true; userCode: string; relayOrigin?: string }
  | { ok: false; reason: "empty" | "invalid" }
  | { ok: false; reason: "wrong-relay"; foundHost: string; expectedHost: string };

const MAX_SESSION_MS = 10 * 60 * 1000;
const MIN_INTERVAL_MS = 1_000;
const MAX_INTERVAL_MS = 30_000;
const MAX_RETRY_AFTER_SEC = 120;

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const aborted = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", aborted);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", aborted);
      resolve();
    }, ms);
    signal.addEventListener("abort", aborted, { once: true });
    if (signal.aborted) aborted();
  });
}

function parseRetryAfterSeconds(header: string | null | undefined, fallbackSec: number): number {
  if (!header) return fallbackSec;
  const trimmed = header.trim();
  const numeric = Number(trimmed);
  if (Number.isFinite(numeric) && numeric > 0) {
    return Math.min(MAX_RETRY_AFTER_SEC, Math.max(1, Math.ceil(numeric)));
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    const diffSec = Math.ceil((parsedDate - Date.now()) / 1000);
    if (diffSec > 0) return Math.min(MAX_RETRY_AFTER_SEC, diffSec);
  }
  return fallbackSec;
}

/** Format an 8-character user code as `XXXX-XXXX` for display. */
export function formatUserCode(code: string): string {
  const cleaned = code.trim().toUpperCase().replace(/[\s-]+/g, "");
  if (cleaned.length === 8) return `${cleaned.slice(0, 4)}-${cleaned.slice(4)}`;
  return cleaned;
}

/**
 * Parse a user code typed manually (`ABCD-1234` / `abcd1234`) or a scanned/pasted verification URL
 * (`https://relay.example.com/device?user_code=ABCD1234`).
 */
export function parsePhoneApprovalInput(
  raw: string,
  expectedRelayUrl?: string,
): ParsedApprovalInput {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: "empty" };

  let candidateCode = trimmed;
  let relayOrigin: string | undefined;

  if (/^https?:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return { ok: false, reason: "invalid" };
    }
    if (parsed.pathname !== "/device") return { ok: false, reason: "invalid" };
    const param = parsed.searchParams.get("user_code");
    if (!param) return { ok: false, reason: "invalid" };
    relayOrigin = parsed.origin;
    candidateCode = param;

    if (expectedRelayUrl) {
      try {
        const expected = new URL(expectedRelayUrl);
        if (parsed.origin !== expected.origin) {
          return {
            ok: false,
            reason: "wrong-relay",
            foundHost: parsed.host,
            expectedHost: expected.host,
          };
        }
      } catch {
        // Ignore unparseable expectedRelayUrl and let the fetch fail normally.
      }
    }
  }

  const normalized = candidateCode.trim().toUpperCase().replace(/[\s-]+/g, "");
  if (!/^[A-Z0-9]{4,32}$/.test(normalized)) {
    return { ok: false, reason: "invalid" };
  }
  return { ok: true, userCode: normalized, relayOrigin };
}

/** Start a device-authorization request for phone-approved sign-in. */
export async function startPhoneLogin(options: {
  relayUrl: string;
  deviceKind: DeviceKind;
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
  keyPairImpl?: () => SigningKeyPair;
  fingerprintImpl?: (publicKey: string) => string;
}): Promise<PhoneLoginSession> {
  const { relayUrl, signal } = options;
  const timed = withRequestTimeout(options.fetchImpl ?? fetch);
  const doFetch: typeof fetch = (input, init) => timed(input, { ...init, signal });
  const keys = (options.keyPairImpl ?? generateSigningKeyPair)();

  const response = await withKeyBindingProof(
    relayUrl,
    keys,
    "device-start",
    doFetch,
    (proof) =>
      doFetch(`${relayUrl}/auth/device/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        redirect: "error",
        body: JSON.stringify({
          deviceKind: options.deviceKind,
          devicePublicKey: keys.publicKey,
          proof,
        }),
      }),
  );
  if (!response.ok) {
    throw new Error(`Could not start phone sign-in (HTTP ${response.status})`);
  }
  const started = DeviceAuthStartResponse.parse(await response.json());
  const verification = new URL(started.verificationUrl);
  if (
    verification.origin !== new URL(relayUrl).origin ||
    verification.pathname !== "/device" ||
    verification.searchParams.get("user_code") !== started.userCode
  ) {
    throw new Error("Relay returned an invalid verification URL");
  }
  const expiresAtMs = Math.min(Date.parse(started.expiresAt), Date.now() + MAX_SESSION_MS);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) {
    throw new Error("Sign-in code already expired");
  }
  signal.throwIfAborted();

  return {
    deviceCode: started.deviceCode,
    userCode: started.userCode,
    verificationUrl: verification.href,
    intervalMs: Math.min(MAX_INTERVAL_MS, Math.max(MIN_INTERVAL_MS, started.interval * 1000)),
    expiresAtMs,
    keys,
    keyFingerprint: (options.fingerprintImpl ?? deviceKeyFingerprint)(keys.publicKey),
  };
}

/**
 * Poll `/auth/device/poll` until approved, denied, expired, or aborted.
 *
 * Rate-limited (`429`) answers emit `{ kind: "rate-limited", retryAfterSec }` via `onStatus` and
 * back off cleanly rather than pretending the request is merely pending or terminating the session.
 */
export async function pollPhoneLogin(
  session: PhoneLoginSession,
  options: {
    relayUrl: string;
    signal: AbortSignal;
    onStatus?: (status: PhoneLoginPollStatus) => void;
    fetchImpl?: typeof fetch;
    sleepImpl?: (ms: number, signal: AbortSignal) => Promise<void>;
    nowImpl?: () => number;
  },
): Promise<PhoneLoginOutcome> {
  const { relayUrl, signal, onStatus } = options;
  const timed = withRequestTimeout(options.fetchImpl ?? fetch);
  const doFetch: typeof fetch = (input, init) => timed(input, { ...init, signal });
  const sleep = options.sleepImpl ?? delay;
  const now = options.nowImpl ?? Date.now;

  let waitMs = session.intervalMs;
  while (now() < session.expiresAtMs) {
    const remaining = session.expiresAtMs - now();
    if (remaining <= 0) break;
    await sleep(Math.min(waitMs, remaining), signal);
    if (signal.aborted) throw signal.reason;
    if (now() >= session.expiresAtMs) break;

    let response: Response;
    try {
      response = await doFetch(`${relayUrl}/auth/device/poll`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        redirect: "error",
        body: JSON.stringify({ deviceCode: session.deviceCode }),
      });
    } catch (err) {
      if (signal.aborted) throw err;
      return {
        kind: "error",
        message: err instanceof Error ? err.message : String(err),
      };
    }

    if (response.status === 429) {
      const fallbackSec = Math.max(Math.ceil(session.intervalMs / 1000) * 2, 10);
      const retryAfterSec = parseRetryAfterSeconds(response.headers?.get?.("retry-after"), fallbackSec);
      onStatus?.({ kind: "rate-limited", retryAfterSec });
      waitMs = Math.max(session.intervalMs, retryAfterSec * 1000);
      continue;
    }

    if (!response.ok) {
      return { kind: "error", message: `Sign-in check failed (HTTP ${response.status})` };
    }

    const answer = DeviceAuthPollResponse.parse(await response.json());
    if (signal.aborted) throw signal.reason;

    if (answer.status === "ok") {
      return {
        kind: "approved",
        credentials: {
          token: answer.token,
          refreshToken: answer.refreshToken,
          userId: answer.userId,
          displayName: answer.userId,
          keys: session.keys,
        },
      };
    }
    if (answer.status === "denied") {
      return { kind: "denied" };
    }
    if (answer.status === "expired") {
      return { kind: "expired" };
    }

    // `authorization_pending`: resume normal interval and report waiting state.
    waitMs = session.intervalMs;
    onStatus?.({ kind: "pending" });
  }

  return { kind: "expired" };
}

function classifyApprovalError(response: Response): ApprovalActionError {
  if (response.status === 400) return { kind: "invalid-or-expired" };
  if (response.status === 401) return { kind: "unauthorized" };
  if (response.status === 429) {
    const retryAfter = parseRetryAfterSeconds(response.headers?.get?.("retry-after"), 15);
    return { kind: "rate-limited", retryAfterSec: retryAfter };
  }
  return { kind: "failed", message: `Request failed (HTTP ${response.status})` };
}

/** Fetch context about a pending sign-in request before asking the user to approve or deny it. */
export async function inspectDeviceSignIn(options: {
  relayUrl: string;
  token: string;
  userCode: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<InspectResult> {
  const timed = withRequestTimeout(options.fetchImpl ?? fetch);
  try {
    const response = await timed(`${options.relayUrl}/auth/device/inspect`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${options.token}`,
      },
      redirect: "error",
      signal: options.signal,
      body: JSON.stringify({ userCode: options.userCode }),
    });
    if (!response.ok) {
      return { ok: false, error: classifyApprovalError(response) };
    }
    const request = DeviceAuthInspectResponse.parse(await response.json());
    return { ok: true, request };
  } catch (err) {
    if (options.signal?.aborted) throw err;
    return {
      ok: false,
      error: { kind: "failed", message: err instanceof Error ? err.message : String(err) },
    };
  }
}

/** Approve or deny a pending device sign-in request from an already-signed-in client. */
export async function decideDeviceSignIn(options: {
  relayUrl: string;
  token: string;
  userCode: string;
  decision: "approve" | "deny";
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}): Promise<DecideResult> {
  const timed = withRequestTimeout(options.fetchImpl ?? fetch);
  const path = options.decision === "approve" ? "/auth/device/approve" : "/auth/device/deny";
  try {
    const response = await timed(`${options.relayUrl}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${options.token}`,
      },
      redirect: "error",
      signal: options.signal,
      body: JSON.stringify({ userCode: options.userCode }),
    });
    if (!response.ok) {
      return { ok: false, error: classifyApprovalError(response) };
    }
    return { ok: true };
  } catch (err) {
    if (options.signal?.aborted) throw err;
    return {
      ok: false,
      error: { kind: "failed", message: err instanceof Error ? err.message : String(err) },
    };
  }
}
