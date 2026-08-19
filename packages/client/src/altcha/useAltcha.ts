/**
 * The proof-of-work lifecycle for the register form.
 *
 * # Why this is a hook and not three lines in the component
 *
 * The naive version — fetch a challenge, solve it, put the payload in a variable — has a hole
 * that only shows up in front of a real person. A challenge expires ten minutes after it is
 * issued, and the user is filling in a form the whole time. So the proof can go stale
 * *between* being solved and being submitted, and it can go stale *while* it is being solved
 * by someone on a slow machine who also went to find their password manager.
 *
 * Those states have to exist somewhere. Putting them here keeps the form a form.
 *
 * # The states
 *
 * - `disabled` — the relay asked for no proof (`ALTCHA_HMAC_KEY` unset). Register with none.
 * - `loading` — fetching a challenge.
 * - `solving` — searching, with a fraction to show.
 * - `ready` — solved, unexpired, and `payload` is what register should send.
 * - `stale` — solved, and past the expiry its own salt carries. Recoverable: fetch another.
 *   Note this is only what the *hook* can see. A proof the relay refuses as replayed is a
 *   register response, which never reaches here; `CredentialsStep` calls `refresh` on it.
 * - `failed` — the challenge could not be fetched or could not be solved at all.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { t } from "../i18n/index.js";
import { fetchAltchaChallenge } from "../relay/accounts.js";
import { solveChallenge, type AltchaChallenge, type SolveResult } from "./solve.js";

export type AltchaState =
  | { status: "disabled" }
  | { status: "loading" }
  | { status: "solving"; progress: number }
  | { status: "ready"; payload: string }
  | { status: "stale" }
  | { status: "failed"; detail: string };

/** Injected so tests need neither a worker nor a network. */
export interface AltchaDeps {
  fetchChallenge: (relayUrl: string, fetchImpl?: typeof fetch) => Promise<AltchaChallenge | null>;
  solve: (challenge: AltchaChallenge, onProgress: (fraction: number) => void, signal: AbortSignal) => Promise<SolveResult>;
}

/**
 * The production solver: the worker if this environment has one, the inline loop otherwise.
 *
 * The fallback is not a nicety — vitest and the scenario harness both run without `Worker`,
 * and a hook that could only work in a packaged app would be a hook with no tests.
 */
export function workerSolve(
  challenge: AltchaChallenge,
  onProgress: (fraction: number) => void,
  signal: AbortSignal,
): Promise<SolveResult> {
  if (typeof Worker === "undefined") {
    return solveChallenge(challenge, { onProgress, signal });
  }
  return new Promise<SolveResult>((resolve) => {
    // `.ts`, not `.js`, and this is the one import specifier in the codebase that must be.
    // Vite resolves `new URL(..., import.meta.url)` worker entries against the *source* tree at
    // build time, so the `.js` spelling every other import here uses fails the production build
    // with "could not resolve entry module" -- and passes every unit test, because jsdom has no
    // `Worker` and never reaches this line.
    const worker = new Worker(new URL("../workers/altcha.worker.ts", import.meta.url), { type: "module" });
    const finish = (result: SolveResult) => {
      worker.terminate();
      resolve(result);
    };
    // A closed dialog must not leave a worker hashing for the rest of the session.
    signal.addEventListener("abort", () => finish({ ok: false, reason: "aborted" }), { once: true });
    worker.onmessage = (event: MessageEvent<{ type: string; fraction?: number; result?: SolveResult }>) => {
      if (event.data.type === "progress") onProgress(event.data.fraction ?? 0);
      if (event.data.type === "done" && event.data.result) finish(event.data.result);
    };
    worker.onerror = () => finish({ ok: false, reason: "not-found" });
    worker.postMessage({ challenge });
  });
}

const defaultDeps: AltchaDeps = {
  fetchChallenge: (relayUrl, fetchImpl) => fetchAltchaChallenge(relayUrl, fetchImpl),
  solve: workerSolve,
};

/** Reads the `expires` the salt carries, so the client can tell staleness from rejection. */
export function expiryOf(challenge: AltchaChallenge): number | null {
  const query = challenge.salt.split("?")[1];
  if (!query) return null;
  const raw = new URLSearchParams(query.replace(/&$/, "")).get("expires");
  if (raw === null || !/^\d+$/.test(raw)) return null;
  return Number(raw) * 1000;
}

export function useAltcha(
  relayUrl: string | null,
  deps: AltchaDeps = defaultDeps,
  now: () => number = Date.now,
): { state: AltchaState; refresh: () => void } {
  const [state, setState] = useState<AltchaState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const expiryTimer = useRef<ReturnType<typeof setTimeout>>();

  // `deps` and `now` are seams, not reactive inputs, and they are held in refs so that a
  // caller passing an object literal cannot restart the solve on every render. Left in the
  // dependency array they produce an infinite loop -- fetch, setState, re-render, new object,
  // fetch -- which is how this was found: the test suite ran the machine out of heap.
  const depsRef = useRef(deps);
  depsRef.current = deps;
  const nowRef = useRef(now);
  nowRef.current = now;

  const refresh = useCallback(() => setAttempt((n) => n + 1), []);

  useEffect(() => {
    if (!relayUrl) return;
    const controller = new AbortController();
    let live = true;
    setState({ status: "loading" });

    void (async () => {
      let challenge: AltchaChallenge | null;
      try {
        challenge = await depsRef.current.fetchChallenge(relayUrl);
      } catch (err) {
        if (live) setState({ status: "failed", detail: err instanceof Error ? err.message : String(err) });
        return;
      }
      if (!live) return;
      // Null is the opt-out deployment, and it is a normal answer rather than a failure.
      if (challenge === null) {
        setState({ status: "disabled" });
        return;
      }

      setState({ status: "solving", progress: 0 });
      // Wrapped, because a rejection here has nowhere else to go: this runs in a detached
      // async function, so an escaping error becomes an unhandled rejection and the state
      // stays "solving" for good -- a register button disabled forever, with a progress bar
      // that never moves. Worker construction failing and SubtleCrypto refusing are both real
      // ways to reach it.
      let result: SolveResult;
      try {
        result = await depsRef.current.solve(
          challenge,
          (fraction) => {
            if (live) setState({ status: "solving", progress: fraction });
          },
          controller.signal,
        );
      } catch (err) {
        if (live) setState({ status: "failed", detail: err instanceof Error ? err.message : String(err) });
        return;
      }
      if (!live || controller.signal.aborted) return;

      if (!result.ok) {
        if (result.reason === "aborted") return;
        // Resolved here rather than at module scope: this runs when the solve gives up, so it
        // speaks whatever language is current then rather than whichever one was loaded first.
        setState({ status: "failed", detail: t("signin.altcha.solveFailed") });
        return;
      }

      // Solved — but a proof is only good until its salt expires, and the user has a form to
      // finish. Arm a timer so the dialog can say "stale" and offer another rather than
      // submitting something the relay will refuse.
      const expiresAt = expiryOf(challenge);
      if (expiresAt !== null) {
        const remaining = expiresAt - nowRef.current();
        if (remaining <= 0) {
          setState({ status: "stale" });
          return;
        }
        expiryTimer.current = setTimeout(() => {
          if (live) setState({ status: "stale" });
        }, remaining);
      }
      setState({ status: "ready", payload: result.payload });
    })();

    return () => {
      live = false;
      controller.abort();
      if (expiryTimer.current) clearTimeout(expiryTimer.current);
    };
  }, [relayUrl, attempt]);

  return { state, refresh };
}
