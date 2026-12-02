import { useEffect, useRef, useState } from "react";
import { TriangleAlert } from "lucide-react";
import { hasTauriBridge } from "../../store/credentials.js";
import type { JoinedServer } from "../../store/context.js";
import { Button } from "../ui/button.js";

/**
 * "Export recovery key" — write this account's root to a file the user keeps.
 *
 * # What this is, and why it is not the recovery code
 *
 * The recovery **code** is a wrap of the account root held by the relay, and the kit that saves it
 * says in as many words that it holds "not the USK, not the recovery secret key" (rotation design
 * 2026-08-19, §4). This is the other half, and #649 names it "the cheapest large win": the key
 * itself, a file the user drops in a password manager. It is what recovers an account when the relay
 * cannot help, and it is the formal replacement #649 requires before the plaintext `accounts.bak-*`
 * copies on disk may be pruned.
 *
 * # Why the warning is a step of its own, before the dialog
 *
 * The code kit and this file are not the same weight of secret. A code can be rotated and the wrap
 * replaced; this key *is* the account, is not revoked by any rotation, and grants anyone holding it
 * the ability to sign in as the user on a new device and read their archives. So the sentence is
 * read and acknowledged *before* a file exists anywhere — the same ordering `RegenerateRecoveryCode`
 * uses for its leak caveat and for the same reason: after the dialog is the wrong moment to be told
 * what you are holding.
 *
 * # Where the key goes
 *
 * Nowhere near this page. The command opens a native save dialog in the host process and the `cadre`
 * sidecar reads the key out of `~/.cadre` and writes it to the path the user picked — so the webview
 * names an account and learns only whether the user finished. Under a browser there is no host
 * process and therefore no such command, which is why this control is Tauri-only rather than
 * degraded into a download: a download route would mean the key entering the page to leave it.
 */
export interface ExportRecoveryKeyProps {
  server: JoinedServer;
  /** Injected so the component tests can observe the call without a Tauri host. */
  exportImpl?: (input: { relayUrl: string; userId: string; suggestedName: string }) => Promise<boolean>;
  /** Injected so the file name's date is pinned in tests and scenarios rather than being today. */
  now?: Date;
  /**
   * Whether a host process exists to run the export. Defaults to the Tauri bridge's presence;
   * injected so a browser-mode render and a desktop render are both testable in one environment.
   */
  available?: boolean;
}

/** The Tauri command `cadre_export_recovery_key`. `false` means the user dismissed the dialog. */
async function invokeExport(input: {
  relayUrl: string;
  userId: string;
  suggestedName: string;
}): Promise<boolean> {
  // Imported on use, as `saveRecoveryKit` does, so a browser build never loads the bridge module.
  const { invoke } = await import("@tauri-apps/api/core");
  return await invoke<boolean>("cadre_export_recovery_key", input);
}

export function ExportRecoveryKey({
  server,
  exportImpl = invokeExport,
  now,
  available = hasTauriBridge(),
}: ExportRecoveryKeyProps) {
  const [stage, setStage] = useState<"idle" | "consent">("idle");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [status, setStatus] = useState("");

  // The guard the sibling controls hold, for the same reason: this is a round trip to a host
  // process, and one that lands after the row has gone must not set state on an unmounted tree.
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);

  async function run(): Promise<void> {
    setBusy(true);
    setProblem("");
    setStatus("");
    try {
      const saved = await exportImpl({
        relayUrl: server.relayUrl,
        userId: server.userId,
        suggestedName: `cadre-recovery-key-${hostOf(server.relayUrl)}-${(now ?? new Date())
          .toISOString()
          .slice(0, 10)}.txt`,
      });
      if (!live.current) return;
      // A dismissed dialog is not an error and not a success: the key is still on the machine, and
      // the button is still there.
      if (saved) setStatus("Saved. Keep it in a password manager, then delete the file itself.");
      setStage("idle");
    } catch (err) {
      if (!live.current) return;
      setProblem(err instanceof Error ? err.message : String(err));
    } finally {
      if (live.current) setBusy(false);
    }
  }

  // A page with no host process cannot write a file the user chose, and the fallback a browser would
  // need (hand the key to the page so it can be downloaded) is the one thing this must not do.
  if (!available) {
    return (
      <p className="text-xs text-muted-foreground">
        Exporting the recovery key needs the desktop app. In the terminal, run{" "}
        <code>cadre account export-recovery-key --out &lt;file&gt;</code>.
      </p>
    );
  }

  if (stage === "consent") {
    return (
      <div className="grid gap-3 rounded-md border border-destructive/40 bg-destructive/10 p-3">
        <p className="flex gap-2 text-muted-foreground">
          <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden />
          <span>
            <span className="font-medium text-foreground">The exported file IS your account.</span>{" "}
            Anyone who has it can sign in as you on a new device, approve new devices, and read your
            archived sessions. It never expires: generating a new recovery code does not revoke it.
            Save it in a password manager rather than leaving it in a downloads folder.
          </span>
        </p>
        {problem ? <p role="alert" className="text-xs text-destructive">{problem}</p> : null}
        <div className="flex flex-wrap justify-end gap-2">
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => { setStage("idle"); setProblem(""); }}
          >
            Cancel
          </Button>
          {/* aria-label as well as the visible text, so the accessible name does not change to
              "Exporting..." mid-request -- the same rule the regenerate button follows. */}
          <Button disabled={busy} aria-label="Choose where to save it" onClick={() => void run()}>
            {busy ? "Exporting..." : "Choose where to save it"}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="grid gap-2">
      <Button
        variant="outline"
        className="justify-self-start"
        aria-label="Export recovery key"
        onClick={() => { setStage("consent"); setStatus(""); setProblem(""); }}
      >
        Export recovery key
      </Button>
      {status ? <p className="text-xs text-muted-foreground">{status}</p> : null}
      {problem ? <p role="alert" className="text-xs text-destructive">{problem}</p> : null}
    </div>
  );
}

/** The host alone, for a filename — `RegenerateRecoveryCode`'s helper, for the same purpose. */
function hostOf(relayUrl: string): string {
  try {
    return new URL(relayUrl).host.replace(/:/g, "-");
  } catch {
    return "relay";
  }
}
