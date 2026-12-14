export type ParsedApprovalInput =
  | { ok: true; userCode: string; relayOrigin?: string }
  | { ok: false; reason: "empty" | "invalid" }
  | { ok: false; reason: "wrong-relay"; foundHost: string; expectedHost: string };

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
