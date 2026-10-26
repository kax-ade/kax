import { useState } from "react";
import { useT } from "../../i18n/index.js";
import { exportAccount } from "../../relay/accounts.js";
import { describeRelayError } from "../../relay/errors.js";
import { saveStudioExport } from "../../platform/studio-export.js";
import type { JoinedServer } from "../../store/context.js";
import { Button } from "../ui/button.js";

/**
 * Download everything this membership's relay stores about the account (#992 §5).
 *
 * The relay answers one JSON document (`GET /auth/account/export`); this saves it byte for byte. In
 * the desktop app that is a native save dialog through the host's `studio_export_*` commands, which
 * already write a `.json` the person chose and nothing else; in a browser it is an ordinary download,
 * which cannot report whether it was kept -- hence the two different confirmations.
 *
 * No password is asked for: the export changes nothing, and the deletion beside it is the action that
 * needs one.
 */
export interface DownloadMyDataProps {
  server: JoinedServer;
  /** This membership's own bearer token; with none, the control is not offered. */
  token: string | undefined;
  fetchImpl?: typeof fetch;
  /** The request, injected for tests. */
  exportImpl?: typeof exportAccount;
  /** Saving the file, injected for tests. */
  saveImpl?: typeof saveStudioExport;
}

type Result = { kind: "none" } | { kind: "info"; text: string } | { kind: "problem"; text: string };

export function DownloadMyData({
  server,
  token,
  fetchImpl,
  exportImpl = exportAccount,
  saveImpl = saveStudioExport,
}: DownloadMyDataProps) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result>({ kind: "none" });

  if (token === undefined) return null;

  async function download(): Promise<void> {
    if (token === undefined || busy) return;
    setBusy(true);
    setResult({ kind: "none" });
    try {
      const outcome = await exportImpl(server.relayUrl, token, fetchImpl);
      if (outcome.kind === "signed-out") {
        setResult({ kind: "problem", text: t("settings.exportData.signedOut") });
        return;
      }
      const saved = await saveImpl(outcome.filename, "application/json", outcome.bytes);
      if (!saved.saved) setResult({ kind: "info", text: t("settings.exportData.cancelled") });
      else if (saved.confirmed) setResult({ kind: "info", text: t("settings.exportData.saved") });
      else setResult({ kind: "info", text: t("settings.exportData.handedOff") });
    } catch (err) {
      setResult({ kind: "problem", text: describeRelayError(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid gap-1">
      <p className="text-xs text-muted-foreground">
        {t("settings.exportData.hint", { host: hostOf(server.relayUrl) })}
      </p>
      <div>
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          aria-label={t("settings.exportData.openAria")}
          onClick={() => void download()}
        >
          {busy ? t("settings.exportData.exporting") : t("settings.exportData.open")}
        </Button>
      </div>
      {result.kind === "info" && (
        <p className="text-xs" role="status">
          {result.text}
        </p>
      )}
      {result.kind === "problem" && (
        <p className="text-xs text-destructive" role="alert">
          {result.text}
        </p>
      )}
    </div>
  );
}

function hostOf(relayUrl: string): string {
  try {
    return new URL(relayUrl).host;
  } catch {
    return relayUrl;
  }
}
