import { useRef, useState } from "react";
import { Trans } from "react-i18next";
import { parseServerInvite } from "../../relay/invite.js";
import { probeRelay, type RelayProbe } from "../../relay/version.js";
import { BUILD_VERSION } from "../../platform/buildVersion.js";
import { OFFICIAL_RELAY_URL, hasOfficialRelay } from "../../platform/officialRelay.js";
import { useT } from "../../i18n/index.js";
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
  const t = useT();
  const officialUrl = officialRelayUrl ?? OFFICIAL_RELAY_URL;
  const official = officialRelayUrl !== undefined ? officialUrl.trim() !== "" : hasOfficialRelay();
  const [choice, setChoice] = useState<"official" | "custom">(official && !initialUrl ? "official" : "custom");
  const [url, setUrl] = useState(initialUrl ?? "");
  const [checking, setChecking] = useState(false);
  const [problem, setProblem] = useState("");
  /**
   * A cleartext relay that answered, waiting on the user rather than refused outright.
   *
   * Held as the *landed* origin the probe reported, not the raw box, because that is the one
   * the second probe has to be aimed at and the one the warning has to name -- an `http://`
   * address that redirected somewhere else has already stopped being what was typed.
   */
  const [insecure, setInsecure] = useState<{ url: string; host: string } | null>(null);

  /*
   * Which probe is allowed to speak. Bumped by every probe *and* by every edit to the address.
   *
   * Consent has to be about the address on screen, and without this it is not. A probe of
   * `http://a.test` that lands after the box has been retyped to `b.test` would otherwise raise
   * its warning anyway, and "Continue anyway" would then join `a.test` -- an address the user
   * changed their mind about, behind a warning naming a host the form no longer shows. Bumping
   * on edit means an answer to a question nobody is asking any more is dropped rather than
   * displayed, which is the only safe direction for a control whose whole job is a decision.
   */
  const attempt = useRef(0);

  const target = choice === "official" ? officialUrl : url;

  /** Retract a standing warning and disown any probe still running. See `attempt`. */
  function retract(): void {
    attempt.current += 1;
    setInsecure(null);
  }

  async function check(): Promise<void> {
    const id = (attempt.current += 1);
    setChecking(true);
    setProblem("");
    setInsecure(null);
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
      if (attempt.current !== id) return;
      if (result.kind === "ok") {
        onResolved(result.url);
        return;
      }
      /*
       * Cleartext is the one refusal with a way past it, and it is a question rather than a
       * sentence: self-hosted relays on a LAN, a box behind a VPN, a staging deployment with
       * no certificate yet are all real, and refusing them outright only taught people to
       * give up. What it is *not* is a thing to wave through -- so the address moves to a
       * warning that says what is actually at risk, and continuing takes a second click.
       */
      if (result.kind === "insecure") {
        setInsecure({ url: result.url, host: hostOf(result.url) });
        return;
      }
      // The parsed origin, not the raw box: an invite link's `host` is `join`, and naming that in
      // a failure sentence would point the reader at a host that does not exist.
      setProblem(explain(t, result, invite.relayUrl));
    } finally {
      setChecking(false);
    }
  }

  /**
   * The second probe: same origin, with the user's answer attached.
   *
   * Re-probed rather than resolved straight from the warning, because the first probe stopped
   * at the cleartext check and never read the body -- so nothing yet knows whether the thing
   * on the other end is a CADRE relay at all. Everything else it refuses, it still refuses.
   */
  async function continueInsecure(): Promise<void> {
    const accepted = insecure;
    if (!accepted) return;
    const id = (attempt.current += 1);
    setChecking(true);
    setProblem("");
    try {
      const result = await probeRelay(accepted.url, {
        fetchImpl,
        clientVersion: BUILD_VERSION,
        allowInsecure: true,
      });
      // Retyping the address mid-probe withdraws the consent that started it, so this one
      // joins nothing -- same rule as `check`, and it matters more here because the call it
      // is holding back is the one that hands over an origin.
      if (attempt.current !== id) return;
      if (result.kind === "ok") {
        onResolved(result.url);
        return;
      }
      setInsecure(null);
      setProblem(explain(t, result, accepted.url));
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
        <legend className="sr-only">{t("signin.relayStep.legend")}</legend>
        {official ? (
          <label className="flex items-start gap-3 rounded-md border border-border p-3 text-sm">
            <input
              type="radio"
              name="relay-choice"
              aria-label={t("signin.relayStep.officialAria")}
              className="mt-1"
              checked={choice === "official"}
              onChange={() => {
                setChoice("official");
                retract();
              }}
            />
            <span>
              <span className="font-medium">{t("signin.relayStep.officialLabel")}</span>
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
            aria-label={t("signin.relayStep.customAria")}
            className="mt-1"
            checked={choice === "custom"}
            onChange={() => {
              setChoice("custom");
              retract();
            }}
          />
          <span className="grid flex-1 gap-2">
            <span className="font-medium">{t("signin.relayStep.customLabel")}</span>
            <Input
              id="signin-relay-url"
              aria-label={t("signin.relayStep.urlAria")}
              placeholder={t("signin.relayStep.urlPlaceholder")}
              value={url}
              // Guarded, unlike the radios: focusing the box the warning already came from must
              // not snatch "Continue anyway" away from the hand reaching for it. Only a real
              // change of which address `target` means retracts.
              onFocus={() => {
                if (choice === "custom") return;
                setChoice("custom");
                retract();
              }}
              onChange={(event) => {
                setUrl(event.target.value);
                retract();
              }}
            />
          </span>
        </label>
      </fieldset>

      {problem ? (
        <p className="text-sm text-destructive" role="alert">
          {problem}
        </p>
      ) : null}

      {insecure ? (
        <div
          className="grid gap-2 rounded-md border border-destructive/50 bg-destructive/10 p-3 text-sm"
          role="alert"
        >
          <p className="font-medium">{t("signin.relayStep.insecureTitle")}</p>
          <p className="text-muted-foreground">
            {/* `Trans`, not three `t()` calls around two mono spans: the warning has to stay one
                translatable unit, and where the host and the scheme fall inside it is the
                translator's decision rather than this file's. */}
            <Trans
              i18nKey="signin.relayStep.insecureBody"
              values={{ host: insecure.host }}
              components={{
                host: <span className="break-all font-mono" />,
                scheme: <span className="font-mono" />,
              }}
            />
          </p>
          <div>
            <Button type="button" variant="destructive" disabled={checking} onClick={() => void continueInsecure()}>
              {checking ? t("signin.relayStep.checking") : t("signin.relayStep.continueAnyway")}
            </Button>
          </div>
        </div>
      ) : null}

      <Button type="submit" disabled={checking || target.trim() === ""}>
        {checking
          ? t("signin.relayStep.checking")
          : insecure
            ? t("signin.relayStep.differentAddress")
            : t("signin.relayStep.submitCta")}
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
function explain(
  t: ReturnType<typeof useT>,
  result: Exclude<RelayProbe, { kind: "ok" }>,
  target: string,
): string {
  const host = hostOf(target);
  switch (result.kind) {
    case "malformed":
      return result.detail;
    // Reached only from `continueInsecure`, where the user has already said yes and the probe
    // refused anyway -- which under `allowInsecure` means the origin changed under it.
    case "insecure":
      return t("signin.relayStep.errorInsecure", { host });
    case "unreachable":
      return t("signin.relayStep.errorUnreachable", { host });
    case "not-cadre":
      return t("signin.relayStep.errorNotCadre", { host });
    case "incompatible":
      return t("signin.relayStep.errorIncompatible", {
        host,
        version: BUILD_VERSION,
        minimum: result.minClientVersion,
      });
  }
}

function hostOf(raw: string): string {
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`).host || raw;
  } catch {
    return raw;
  }
}
