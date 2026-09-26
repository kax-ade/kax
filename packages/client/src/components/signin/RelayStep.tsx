import { useState } from "react";
import { useRelayProbe } from "./useRelayProbe.js";
import { InsecureRelayNotice } from "./InsecureRelayNotice.js";
import { useT } from "../../i18n/index.js";
import { Button } from "../ui/button.js";
import { Input } from "../ui/input.js";
import { Label } from "../ui/label.js";

/**
 * The custom-relay screen: one address, typed or pasted.
 *
 * It used to be step one for everybody, and a chooser: two radios, the official relay
 * preselected, and a `Continue` that probed whichever was picked. Nearly every user wanted the
 * preselected one, so the screen's only job was to be pressed past — and in a build with no
 * official relay (every self-hosted fork) the fieldset had a single radio in it, which is not a
 * choice. So the official relay moved to the front of the dialog and this became the detour that
 * `SignInDialog`'s footer link leads to.
 *
 * "Server" is the user's word for a relay you have joined; everything below still speaks of
 * relays, because that is the wire address and `probeRelay` is what decides whether the thing at
 * the other end is one. An invite link names the server and nothing else (there is no
 * server-level invite in the protocol — see relay/invite.ts), so it is reduced to an origin and
 * probed exactly as a typed address is.
 *
 * The probe lives in {@link useRelayProbe}. This component's job is the box, and turning each
 * refusal into a sentence that says what to do about it — "something went wrong" is the
 * behaviour being replaced.
 */
export function RelayStep({
  onResolved,
  fetchImpl,
  initialUrl,
}: {
  onResolved: (relayUrl: string) => void;
  fetchImpl?: typeof fetch;
  initialUrl?: string;
}) {
  const t = useT();
  const [url, setUrl] = useState(initialUrl ?? "");
  const { checking, problem, insecure, check, continueInsecure, retract } = useRelayProbe({
    onResolved,
    fetchImpl,
  });

  return (
    <form
      className="grid gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        void check(url);
      }}
    >
      <div className="grid gap-2">
        <Label htmlFor="signin-relay-url">{t("signin.relayStep.customLabel")}</Label>
        <Input
          id="signin-relay-url"
          aria-label={t("signin.relayStep.urlAria")}
          placeholder={t("signin.relayStep.urlPlaceholder")}
          autoFocus
          value={url}
          // Retracts on a real change of the address only. Focusing the box the warning came
          // from must not snatch "Continue anyway" away from the hand reaching for it, which is
          // why there is no `onFocus` here at all any more: with the radios gone, focus can no
          // longer mean "I changed which relay I meant".
          onChange={(event) => {
            setUrl(event.target.value);
            retract();
          }}
        />
      </div>

      {problem ? (
        <p className="text-sm text-destructive" role="alert">
          {problem}
        </p>
      ) : null}

      {insecure ? (
        <InsecureRelayNotice
          host={insecure.host}
          checking={checking}
          onContinue={() => void continueInsecure()}
        />
      ) : null}

      <Button type="submit" disabled={checking || url.trim() === ""}>
        {checking
          ? t("signin.relayStep.checking")
          : insecure
            ? t("signin.relayStep.differentAddress")
            : t("signin.relayStep.submitCta")}
      </Button>
      {/* The busy label, announced: the focused button goes disabled, so its new words are not
          read. Not while the insecure warning is up - that notice is `role="alert"`, assertive and
          atomic, so its own button's change is read there and this would say it twice. */}
      {/* Always mounted, and silent while the warning is up: a region that appears already holding
          its text is usually not read, which is the route out of the warning via a new address. */}
      <span className="sr-only" role="status" aria-live="polite">
        {checking && insecure === null ? t("signin.relayStep.checking") : ""}
      </span>
    </form>
  );
}
