import { useEffect, useRef, useState } from "react";
import { TriangleAlert } from "lucide-react";
import { rotateRecoveryCode } from "../../relay/recovery-rotation.js";
import { formatRecoveryKit, saveRecoveryKit } from "../../platform/recovery-kit.js";
import type { JoinedServer } from "../../store/context.js";
import { ShowRecoveryCode } from "../signin/RecoveryStep.js";
import { Button } from "../ui/button.js";

/**
 * Regenerate one server's recovery code: consent, then the write, then the code.
 *
 * # Why consent comes first
 *
 * Nothing is sent until the named button is pressed, so the caveat below is read while the old code
 * still works. Warning *beside* the new code would arrive after the old one is already dead -- too
 * late to decline, and competing for attention with a code the user is trying to write down. The
 * shape is `RelayOnlySwitch`'s, whose own comment argues the same way about the same trade.
 *
 * No typed confirmation. This destroys no data and is repeatable: press it twice and the second code
 * is the live one. Friction proportional to the consequence, and the consequence here is small.
 *
 * # The warning that is easy to get wrong
 *
 * The tempting summary is "this invalidates your old code", which is true and insufficient. Rotation
 * re-wraps the *same* USK, so anyone who already opened the old wrap keeps that secret and keeps
 * reading every archive sealed to it, for as long as those archives exist. A user who reaches for
 * this after a leak and is told only the reassuring half will believe they have contained something
 * they have not. So the caveat is stated as prominently as the reassurance, and it names the
 * situation the button *is* for: a code you have lost, not a code that has been seen.
 */
export interface RegenerateRecoveryCodeProps {
  server: JoinedServer;
  /** The account's recovery public key, so the USK can be checked before it is sealed. */
  expectedRecoveryPublicKey?: string;
  fetchImpl?: typeof fetch;
  /** Injected so tests can assert the file contents without a save dialog or a jsdom download. */
  saveImpl?: typeof saveRecoveryKit;
  /**
   * Injected because the real one cannot run under jsdom: argon2id's hash and jsdom's `TextEncoder`
   * hand tweetnacl `Uint8Array`s from a foreign realm, and its `instanceof` check rejects them. The
   * crypto is covered for real in `relay/recovery-rotation.test.ts`, which runs under node; what the
   * component tests own is the state machine around it -- that nothing is sent before consent, and
   * that no code is displayed for a write that failed.
   */
  rotateImpl?: typeof rotateRecoveryCode;
  /** Injected so the kit's date is pinned in tests and scenarios rather than being today. */
  now?: Date;
}

export function RegenerateRecoveryCode({
  server,
  expectedRecoveryPublicKey,
  fetchImpl,
  saveImpl = saveRecoveryKit,
  rotateImpl = rotateRecoveryCode,
  now,
}: RegenerateRecoveryCodeProps) {
  const [stage, setStage] = useState<"idle" | "consent" | "done">("idle");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [saveStatus, setSaveStatus] = useState("");

  // The guard `RecoverWithCode` holds, for the same reason: rotation is a round trip, and a response
  // that lands after this row has gone must not set state on an unmounted tree -- nor display a code
  // into something nobody is looking at, which is a code the user never saved for a wrap that is now
  // live. React 18 no longer warns about the former, which makes the latter easier to miss.
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);

  async function regenerate(): Promise<void> {
    setBusy(true);
    setProblem("");
    try {
      const outcome = await rotateImpl(
        {
          relayUrl: server.relayUrl,
          identity: server,
          usk: server.usk ?? server.recoverySecretKey,
          expectedRecoveryPublicKey,
        },
        fetchImpl,
      );
      if (!live.current) return;
      if (outcome.status === "no-usk") {
        // Not reachable from the UI -- AccountSettings shows no button in that state -- but a state
        // machine that can only be trusted because of its caller is a state machine that breaks when
        // the caller is refactored. Answered here rather than asserted.
        setProblem("This device holds no recovery key, so there is nothing to re-wrap.");
        return;
      }
      if (outcome.status === "usk-mismatch") {
        // AccountSettings shows no button in this state, so this is the same belt-and-braces as
        // `no-usk` above: the state machine answers for itself rather than trusting its caller.
        setProblem(
          "The recovery key on this device is not the one this account uses, so it was not replaced. " +
            "Your old code still works.",
        );
        return;
      }
      if (outcome.status === "not-provisioned") {
        setProblem("This account has no recovery key to replace. Your old code, if any, still works.");
        return;
      }
      setCode(outcome.code);
      setStage("done");
    } catch (err) {
      // The old code still works after any failure here, and saying so is the difference between a
      // user who retries and one who thinks they are locked out.
      const detail = err instanceof Error ? err.message : String(err);
      setProblem(`${detail} Your old code still works.`);
    } finally {
      if (live.current) setBusy(false);
    }
  }

  async function save(): Promise<void> {
    const savedAt = now ?? new Date();
    const contents = formatRecoveryKit({
      code,
      relayUrl: server.relayUrl,
      displayName: server.displayName,
      savedAt,
    });
    const host = hostOf(server.relayUrl);
    const stamp = savedAt.toISOString().slice(0, 10);
    try {
      const result = await saveImpl(contents, `cadre-recovery-code-${host}-${stamp}.txt`);
      if (!live.current) return;
      setSaveStatus(result === "saved" ? "saved" : result === "cancelled" ? "" : "saving to a file is not available here");
    } catch (err) {
      if (!live.current) return;
      setSaveStatus(err instanceof Error ? err.message : "could not save the file");
    }
  }

  if (stage === "done") {
    return (
      <div className="grid gap-2">
        <ShowRecoveryCode
          recoveryCode={code}
          onAcknowledged={() => {
            setStage("idle");
            setCode("");
            setSaveStatus("");
          }}
          onSave={() => void save()}
          saveStatus={saveStatus}
        />
      </div>
    );
  }

  if (stage === "consent") {
    return (
      <div className="grid gap-3 rounded-md border border-border bg-card p-3 text-sm">
        <p className="text-foreground">This device will seal your existing recovery key under a new code.</p>
        <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
          <li>Your old code stops working immediately.</li>
          <li>Your other devices and guardians are unaffected — the key itself does not change.</li>
          <li>The new code is shown once.</li>
        </ul>
        <p className="flex gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-2 text-muted-foreground">
          <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-destructive" aria-hidden />
          <span>
            <span className="font-medium text-foreground">This does not help if your old code leaked.</span>{" "}
            Because the underlying key is unchanged, anyone who already opened it keeps access to your
            archives. Use this when you have lost the code, not when it has been exposed.
          </span>
        </p>
        {problem ? <p role="alert" className="text-xs text-destructive">{problem}</p> : null}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="outline" disabled={busy} onClick={() => { setStage("idle"); setProblem(""); }}>
            Cancel
          </Button>
          {/* aria-label, despite the visible text, so the accessible name does not change to
              "Generating..." mid-request -- which would break both a screenshot scenario driving it
              and anyone querying it. Spelled exactly as the idle label so the two never disagree. */}
          <Button disabled={busy} aria-label="Generate a new code" onClick={() => void regenerate()}>
            {busy ? "Generating..." : "Generate a new code"}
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
        aria-label="Regenerate recovery code"
        onClick={() => setStage("consent")}
      >
        Regenerate recovery code
      </Button>
      {problem ? <p role="alert" className="text-xs text-destructive">{problem}</p> : null}
    </div>
  );
}

/** The host alone, for a filename. A malformed URL is shown as-is rather than throwing over a label. */
function hostOf(relayUrl: string): string {
  try {
    return new URL(relayUrl).host.replace(/:/g, "-");
  } catch {
    return "relay";
  }
}
