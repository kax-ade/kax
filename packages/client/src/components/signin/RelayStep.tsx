import { useState } from "react";
import { parseServerInvite } from "../../relay/invite.js";
import { probeRelay, type RelayProbe } from "../../relay/version.js";
import { BUILD_VERSION } from "../../platform/buildVersion.js";
import { OFFICIAL_RELAY_URL, hasOfficialRelay } from "../../platform/officialRelay.js";
import { Button } from "../ui/button.js";
import { Input } from "../ui/input.js";
import { Label } from "../ui/label.js";

/**
 * Step one of joining a server: which one.
 *
 * "Server" is the user's word for a relay you have joined, so this screen offers the public one or
 * an invite link, and everything below it still speaks of relays - that is the wire address, and
 * `probeRelay` is what decides whether the thing at the other end is one.
 *
 * An invite link names the server and nothing else (there is no server-level invite in the
 * protocol - see relay/invite.ts), so it is reduced to an origin here and then probed exactly as a
 * typed address is.
 *
 * The probe is not a connectivity check. It is the step immediately before a password is
 * typed, so the origin it blesses is the origin that receives the password — see relay/version.ts
 * for what it refuses and why. This component's job is to turn each refusal into a sentence
 * that says what to do about it, because "something went wrong" is the behaviour being replaced.
 */
export function RelayStep({
  onResolved,
  fetchImpl,
  initialUrl,
  officialRelayUrl,
}: {
  onResolved: (relayUrl: string) => void;
  fetchImpl?: typeof fetch;
  initialUrl?: string;
  /**
   * Overrides the build-time constant.
   *
   * Only scenarios and tests pass it, and it exists because without it the *primary* path of
   * this screen is unphotographable: a development build has no official relay, so the
   * two-option state — the one nearly every real user sees — would never appear in a
   * screenshot or a test.
   */
  officialRelayUrl?: string;
}) {
  const officialUrl = officialRelayUrl ?? OFFICIAL_RELAY_URL;
  const official = officialRelayUrl !== undefined ? officialUrl.trim() !== "" : hasOfficialRelay();
  const [choice, setChoice] = useState<"official" | "custom">(official && !initialUrl ? "official" : "custom");
  const [url, setUrl] = useState(initialUrl ?? "");
  const [checking, setChecking] = useState(false);
  const [problem, setProblem] = useState("");

  const target = choice === "official" ? officialUrl : url;

  async function check(): Promise<void> {
    setChecking(true);
    setProblem("");
    try {
      // The invite link is unwrapped before the probe, not after: `probeRelay` refuses a query or a
      // fragment outright (a base url with either is not a base url), so `cadre://join?relay=...`
      // would be rejected as malformed rather than followed to the server it names.
      const invite = parseServerInvite(target);
      if ("problem" in invite) {
        setProblem(invite.problem);
        return;
      }
      const result = await probeRelay(invite.relayUrl, { fetchImpl, clientVersion: BUILD_VERSION });
      if (result.kind === "ok") {
        onResolved(result.url);
        return;
      }
      // The parsed origin, not the raw box: an invite link's `host` is `join`, and naming that in
      // a failure sentence would point the reader at a host that does not exist.
      setProblem(explain(result, invite.relayUrl));
    } finally {
      setChecking(false);
    }
  }

  return (
    <form
      className="grid gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        void check();
      }}
    >
      <fieldset className="grid gap-3">
        <legend className="sr-only">Which server</legend>
        {official ? (
          <label className="flex items-start gap-3 rounded-md border border-border p-3 text-sm">
            <input
              type="radio"
              name="relay-choice"
              aria-label="join the public server"
              className="mt-1"
              checked={choice === "official"}
              onChange={() => setChoice("official")}
            />
            <span>
              <span className="font-medium">Join the public server</span>
              <span className="mt-0.5 block break-all font-mono text-xs text-muted-foreground">
                {officialUrl}
              </span>
            </span>
          </label>
        ) : null}

        <label className="flex items-start gap-3 rounded-md border border-border p-3 text-sm">
          <input
            type="radio"
            name="relay-choice"
            aria-label="enter an invite link or address"
            className="mt-1"
            checked={choice === "custom"}
            onChange={() => setChoice("custom")}
          />
          <span className="grid flex-1 gap-2">
            <span className="font-medium">Paste an invite link or address</span>
            <Input
              id="signin-relay-url"
              aria-label="invite link or address"
              placeholder="cadre://join?relay=... or relay.example.com"
              value={url}
              onFocus={() => setChoice("custom")}
              onChange={(event) => setUrl(event.target.value)}
            />
          </span>
        </label>
      </fieldset>

      {problem ? (
        <p className="text-sm text-destructive" role="alert">
          {problem}
        </p>
      ) : null}

      <Button type="submit" disabled={checking || target.trim() === ""}>
        {checking ? "Checking..." : "Continue"}
      </Button>
    </form>
  );
}

/**
 * One sentence per outcome, each naming the thing the user can change.
 *
 * The distinctions exist because the remedies differ: a typo, someone else's server, and an
 * out-of-date app are three different problems and only one of them is worth retrying.
 */
function explain(result: Exclude<RelayProbe, { kind: "ok" }>, target: string): string {
  const host = hostOf(target);
  switch (result.kind) {
    case "malformed":
      return result.detail;
    case "insecure":
      return `${host} would be contacted over an unencrypted connection. Use https://.`;
    case "unreachable":
      return `Couldn't reach ${host}. Check the address and your network connection.`;
    case "not-cadre":
      return `${host} answered, but it isn't a CADRE relay.`;
    case "incompatible":
      return `${host} needs a newer version of CADRE. This is ${BUILD_VERSION}; it needs at least ${result.minClientVersion}.`;
  }
}

function hostOf(raw: string): string {
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`).host || raw;
  } catch {
    return raw;
  }
}
