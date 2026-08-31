import { Trans } from "react-i18next";
import { useT } from "../../i18n/index.js";
import { Button } from "../ui/button.js";

/**
 * The cleartext relay warning, and the second click behind it.
 *
 * Shared by both screens that probe (`RelayStep`, `RelayCheckStep`) rather than written twice,
 * because the wording *is* the feature: a user has to be able to price "unencrypted connection"
 * without knowing what TLS is, and two copies of that sentence would drift.
 */
export function InsecureRelayNotice({
  host,
  checking,
  onContinue,
}: {
  host: string;
  checking: boolean;
  onContinue: () => void;
}) {
  const t = useT();
  return (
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
          values={{ host }}
          components={{
            host: <span className="break-all font-mono" />,
            scheme: <span className="font-mono" />,
          }}
        />
      </p>
      <div>
        <Button type="button" variant="destructive" disabled={checking} onClick={onContinue}>
          {checking ? t("signin.relayStep.checking") : t("signin.relayStep.continueAnyway")}
        </Button>
      </div>
    </div>
  );
}
