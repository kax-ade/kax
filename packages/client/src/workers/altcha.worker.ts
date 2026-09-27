/**
 * The altcha search, off the UI thread.
 *
 * A million `crypto.subtle.digest` calls is a second or more of work, and on the main thread
 * that is a second of a frozen dialog — the form would stop accepting keystrokes while the
 * user is still filling it in. The search itself is in @cadre/crypto/altcha and is a pure
 * function; this file is only the postMessage envelope around it, which is why the solver has
 * unit tests and this does not.
 *
 * A module worker, bundled by vite. `worker-src 'self' blob:` is already in the CSP
 * (src-tauri/tauri.conf.json) because VS Code's worker factory needs it, so this needs no
 * policy change — see e2e/csp.spec.ts.
 */

import { solveChallenge, type AltchaChallenge, type SolveResult } from "@cadre/crypto/altcha";

export interface SolveRequest {
  challenge: AltchaChallenge;
}

export type SolveMessage = { type: "progress"; fraction: number } | { type: "done"; result: SolveResult };

self.onmessage = (event: MessageEvent<SolveRequest>) => {
  const { challenge } = event.data;
  void solveChallenge(challenge, {
    // Throttled inside the solver (one report per batch), so this does not flood the channel.
    onProgress: (fraction) => {
      const message: SolveMessage = { type: "progress", fraction };
      self.postMessage(message);
    },
  }).then((result) => {
    const message: SolveMessage = { type: "done", result };
    self.postMessage(message);
  });
};
